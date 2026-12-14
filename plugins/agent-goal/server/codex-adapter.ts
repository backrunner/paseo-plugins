import { access, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { spawnProcess, terminateProcess } from '@getpaseo/plugin/server';
import { z } from 'zod';
import { GoalFaultError, goalLifecycleStateSchema, type GoalRecord } from '../shared/contracts';
import { assertNotAborted, createDerivedSignal } from './abort-utils';
import { readTopLevelTomlString } from './toml-lite';

const codexRowSchema = z.object({
  id: z.string().min(1),
  objective: z.string().min(1),
  status: goalLifecycleStateSchema,
  seconds: z.number().int().nonnegative(),
  updatedAtMs: z.number().int().nonnegative(),
});

export interface CodexNativeReadResult {
  goal: GoalRecord | null;
  nativeSeconds: number | null;
  updatedAtMs: number | null;
}

export async function resolveCodexSqliteDir(
  providerEnv: Record<string, string | undefined>,
  agentCwd: string,
): Promise<string> {
  const baseHome =
    providerEnv.CODEX_HOME ||
    process.env.CODEX_HOME ||
    join(providerEnv.HOME || providerEnv.USERPROFILE || homedir(), '.codex');
  const codexHomeDir = resolve(baseHome);

  let configuredPath: string | undefined;
  try {
    const rawToml = await readFile(join(codexHomeDir, 'config.toml'), 'utf8');
    configuredPath = readTopLevelTomlString(rawToml, 'sqlite_home');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }

  const envOverride = providerEnv.CODEX_SQLITE_HOME ?? process.env.CODEX_SQLITE_HOME;
  const targetDir = configuredPath || envOverride;
  return targetDir ? resolve(agentCwd, targetDir) : codexHomeDir;
}

export async function readCodexSqliteGoal(
  sqliteDir: string,
  threadId: string,
): Promise<CodexNativeReadResult> {
  const candidates = ['goals_1.sqlite', 'state_5.sqlite'] as const;
  for (const dbFile of candidates) {
    const dbPath = join(sqliteDir, dbFile);
    try {
      await access(dbPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      throw err;
    }

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const tableCheck = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'thread_goals'")
        .get();
      if (!tableCheck) {
        if (dbFile === 'state_5.sqlite') {
          return { goal: null, nativeSeconds: null, updatedAtMs: null };
        }
        continue;
      }

      const rawRow = db
        .prepare(
          `SELECT goal_id AS id,
                  objective,
                  status,
                  time_used_seconds AS seconds,
                  updated_at_ms AS updatedAtMs
             FROM thread_goals
            WHERE thread_id = ?`,
        )
        .get(threadId);

      if (!rawRow) {
        return { goal: null, nativeSeconds: null, updatedAtMs: null };
      }

      const parsed = codexRowSchema.parse(rawRow);
      return {
        goal: {
          id: parsed.id,
          objective: parsed.objective,
          state: parsed.status,
          engine: 'codex-native',
          updatedAtMs: parsed.updatedAtMs,
        },
        nativeSeconds: parsed.seconds,
        updatedAtMs: parsed.updatedAtMs,
      };
    } finally {
      db.close();
    }
  }

  return { goal: null, nativeSeconds: null, updatedAtMs: null };
}

const providerLaunchCommandSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('default') }),
  z.object({ mode: z.literal('append'), args: z.array(z.string()).optional() }),
  z.object({
    mode: z.literal('replace'),
    argv: z.array(z.string()).min(1),
  }),
]);

const rpcEnvelopeSchema = z.object({
  id: z.number(),
  result: z.unknown().optional(),
});

const stoppedGoalReplySchema = z.object({
  goal: z.object({
    threadId: z.string(),
    objective: z.string(),
    status: z.enum(['paused', 'blocked']),
  }),
});

/**
 * Writes a paused or blocked handoff goal directly into an empty Codex thread using
 * `codex --enable goals app-server` over stdio JSON-RPC.
 */
export async function seedStoppedCodexThreadGoal(params: {
  cwd: string;
  env: Record<string, string | undefined>;
  commandConfig?: unknown;
  threadId: string;
  objective: string;
  status: 'paused' | 'blocked';
  signal: AbortSignal;
  verifyStillEmpty: () => Promise<void>;
}): Promise<void> {
  const { cwd, env, commandConfig, threadId, objective, status, signal, verifyStillEmpty } = params;

  const parsedCommand = providerLaunchCommandSchema.optional().safeParse(commandConfig);
  const launch = parsedCommand.success ? parsedCommand.data : undefined;

  let executable = 'codex';
  let prefixArgs: string[] = [];
  if (launch?.mode === 'replace' && launch.argv.length > 0) {
    executable = launch.argv[0];
    prefixArgs = launch.argv.slice(1);
  } else if (launch?.mode === 'append' && launch.args) {
    prefixArgs = launch.args;
  }

  const derived = createDerivedSignal([signal], 8_000);
  const combinedSignal = derived.signal;
  assertNotAborted(combinedSignal);

  const child = spawnProcess(executable, [...prefixArgs, '--enable', 'goals', 'app-server'], {
    cwd,
    env: { ...process.env, ...env },
    signal: combinedSignal,
    stdio: 'pipe',
  });

  const lineReader = createInterface({ input: child.stdout, crlfDelay: Infinity });
  child.on('error', () => lineReader.close());
  child.stdin.on('error', () => lineReader.close());
  child.stderr.resume();

  const iterator = lineReader[Symbol.asyncIterator]();
  let seq = 0;

  const callRpc = async (method: string, rpcParams: Record<string, unknown>) => {
    assertNotAborted(combinedSignal);
    const requestId = ++seq;
    child.stdin.write(`${JSON.stringify({ id: requestId, method, params: rpcParams })}\n`);
    while (true) {
      const next = await iterator.next();
      if (next.done) {
        assertNotAborted(signal);
        throw new GoalFaultError('handoff_unavailable');
      }
      let decoded: unknown;
      try {
        decoded = JSON.parse(next.value);
      } catch {
        continue;
      }
      const parsed = rpcEnvelopeSchema.safeParse(decoded);
      if (!parsed.success || parsed.data.id !== requestId) continue;
      if (parsed.data.result === undefined) {
        throw new GoalFaultError('handoff_unavailable');
      }
      return parsed.data.result;
    }
  };

  try {
    await callRpc('initialize', {
      clientInfo: { name: 'paseo_agent_goal', version: '0.1.0' },
    });
    child.stdin.write(`${JSON.stringify({ method: 'initialized' })}\n`);

    const existingCheck = z
      .object({ goal: z.object({}).nullable() })
      .safeParse(await callRpc('thread/goal/get', { threadId }));
    if (!existingCheck.success) {
      throw new GoalFaultError('handoff_unavailable');
    }
    if (existingCheck.data.goal !== null) {
      throw new GoalFaultError('goal_conflict');
    }

    await verifyStillEmpty();

    const written = stoppedGoalReplySchema.safeParse(
      await callRpc('thread/goal/set', { threadId, objective, status }),
    );
    if (
      !written.success ||
      written.data.goal.threadId !== threadId ||
      written.data.goal.objective !== objective ||
      written.data.goal.status !== status
    ) {
      throw new GoalFaultError('delivery_unconfirmed');
    }
  } finally {
    derived.dispose();
    lineReader.close();
    child.stdin.end();
    await terminateProcess(child).catch(() => {});
  }
}
