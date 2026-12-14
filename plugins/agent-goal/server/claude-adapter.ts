import { open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { GoalFaultError, goalRecordSchema, type GoalRecord } from '../shared/contracts';
import { assertNotAborted } from './abort-utils';

export function claudePausedMetadataKey(sessionId: string): string {
  return `agent-goal.claude.paused.${sessionId}`;
}

export const claudePausedRecordSchema = goalRecordSchema.extend({
  state: z.literal('paused'),
});
export type ClaudePausedRecord = z.output<typeof claudePausedRecordSchema>;

const transcriptGoalAttachmentSchema = z.object({
  uuid: z.uuid(),
  attachment: z.object({
    type: z.literal('goal_status'),
    condition: z.string().min(1),
    met: z.boolean(),
    sentinel: z.literal(true).optional(),
    failed: z.literal(true).optional(),
    reason: z.string().optional(),
  }),
});

export interface ClaudeTranscriptGoalRead {
  goal: GoalRecord | null;
  clearedObjective?: string;
}

export async function inspectClaudeTranscriptGoal(params: {
  cwd: string;
  claudeConfigDir: string | undefined;
  sessionId: string;
  signal: AbortSignal;
  pausedRecord?: ClaudePausedRecord | null;
}): Promise<ClaudeTranscriptGoalRead> {
  const { cwd, claudeConfigDir, sessionId, signal, pausedRecord } = params;
  const handle = await locateTranscriptHandle(cwd, claudeConfigDir, sessionId);
  if (!handle) {
    return { goal: null };
  }

  let latestTerminal: { state: 'blocked' | 'complete'; nativeReason?: string } | null = null;
  let observedCondition: string | null = null;
  let sawStatusLine = false;
  let clearedObjective: string | undefined;

  try {
    for await (const rawLine of scanLinesFromTail(handle, signal)) {
      if (!rawLine.includes('"goal_status"')) continue;
      let decoded: Record<string, unknown>;
      try {
        decoded = JSON.parse(rawLine) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (
        decoded.type !== 'attachment' ||
        decoded.sessionId !== sessionId ||
        decoded.isSidechain !== false
      ) {
        continue;
      }
      const attachmentRaw = decoded.attachment as Record<string, unknown> | undefined;
      if (attachmentRaw?.type !== 'goal_status') continue;

      const parsed = transcriptGoalAttachmentSchema.safeParse(decoded);
      if (!parsed.success) {
        throw new GoalFaultError('native_unsupported', 'Unsupported Claude goal_status payload.');
      }

      const { uuid, attachment } = parsed.data;

      if (attachment.sentinel) {
        if (clearedObjective !== undefined) {
          const matchesSavedPause =
            pausedRecord &&
            !attachment.met &&
            uuid === pausedRecord.id &&
            attachment.condition === clearedObjective;
          return {
            goal: matchesSavedPause ? pausedRecord : null,
            clearedObjective,
          };
        }

        if (attachment.met) {
          // A sentinel with met=true marks `/goal clear` in Claude Code's transcript.
          if (!pausedRecord || pausedRecord.objective !== attachment.condition) {
            return { goal: null, clearedObjective: attachment.condition };
          }
          clearedObjective = attachment.condition;
          continue;
        }

        if (observedCondition !== null && observedCondition !== attachment.condition) {
          throw new GoalFaultError('read_failed', 'Mismatched Claude goal condition.');
        }

        return {
          goal: {
            id: uuid,
            objective: attachment.condition,
            state: latestTerminal?.state ?? 'active',
            engine: 'claude-native',
            ...(latestTerminal?.nativeReason ? { nativeReason: latestTerminal.nativeReason } : {}),
          },
        };
      }

      if (!sawStatusLine) {
        sawStatusLine = true;
        observedCondition = attachment.condition;
        if (attachment.failed) {
          latestTerminal = {
            state: 'blocked',
            ...(attachment.reason ? { nativeReason: attachment.reason } : {}),
          };
        } else if (attachment.met) {
          latestTerminal = { state: 'complete' };
        }
      }
    }

    if (clearedObjective !== undefined) {
      return { goal: null, clearedObjective };
    }
    if (sawStatusLine) {
      throw new GoalFaultError('read_failed', 'Incomplete Claude goal transcript records.');
    }
    return { goal: null };
  } finally {
    await handle.close();
  }
}

async function locateTranscriptHandle(
  cwd: string,
  claudeConfigDir: string | undefined,
  sessionId: string,
) {
  if (!z.uuid().safeParse(sessionId).success) {
    throw new GoalFaultError('native_unsupported', 'Claude session ID is not a transcript UUID.');
  }

  const configRoot = claudeConfigDir ? resolve(cwd, claudeConfigDir) : join(homedir(), '.claude');
  const projectsDir = join(configRoot, 'projects');
  const targetFile = `${sessionId}.jsonl`;

  const resolvedCwd = await realpath(cwd).catch(() => cwd);
  const normalizedPath = process.platform === 'darwin' ? resolvedCwd.normalize('NFC') : resolvedCwd;
  const projectSlug = normalizedPath.replace(/[^a-z0-9]/gi, '-');

  const directMatch = await open(join(projectsDir, projectSlug, targetFile), 'r').catch(
    swallowMissingPath,
  );
  if (directMatch) return directMatch;

  const entries = await readdir(projectsDir, { withFileTypes: true }).catch(swallowMissingPath);
  for (const entry of entries ?? []) {
    if (!entry.isDirectory() || entry.name === projectSlug) continue;
    const candidate = await open(join(projectsDir, entry.name, targetFile), 'r').catch(
      swallowMissingPath,
    );
    if (candidate) return candidate;
  }

  return null;
}

function swallowMissingPath(err: unknown): null {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return null;
  throw err;
}

async function* scanLinesFromTail(
  fileHandle: NonNullable<Awaited<ReturnType<typeof locateTranscriptHandle>>>,
  signal: AbortSignal,
): AsyncGenerator<string> {
  const CHUNK_BYTES = 64 * 1024;
  let offset = (await fileHandle.stat()).size;
  let carry = Buffer.alloc(0);
  let seenNewline = false;

  while (offset > 0) {
    assertNotAborted(signal);
    const readLen = Math.min(offset, CHUNK_BYTES);
    offset -= readLen;

    const buffer = Buffer.alloc(readLen);
    const { bytesRead } = await fileHandle.read(buffer, 0, readLen, offset);
    if (bytesRead !== readLen) {
      throw new GoalFaultError('read_failed', 'Short read while scanning Claude transcript.');
    }

    let cursor = readLen - 1;
    for (
      let nl = buffer.lastIndexOf(0x0a, cursor);
      nl !== -1;
      nl = buffer.lastIndexOf(0x0a, cursor)
    ) {
      if (seenNewline) {
        const slice = buffer.subarray(nl + 1, cursor + 1);
        yield (carry.length > 0 ? Buffer.concat([slice, carry]) : slice).toString('utf8');
      }
      seenNewline = true;
      carry = Buffer.alloc(0);
      cursor = nl - 1;
      if (cursor < 0) break;
    }

    const headSlice = buffer.subarray(0, cursor + 1);
    carry = carry.length > 0 ? Buffer.concat([headSlice, carry]) : Buffer.from(headSlice);
  }

  if (seenNewline && carry.length > 0) {
    yield carry.toString('utf8');
  }
}
