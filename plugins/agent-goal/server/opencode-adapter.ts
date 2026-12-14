import { z } from 'zod';
import { GoalFaultError, type GoalRecord } from '../shared/contracts';
import { createDerivedSignal } from './abort-utils';

const openCodeGoalPayloadSchema = z.object({
  id: z.string().min(1),
  objective: z.string().min(1),
  status: z.enum(['active', 'paused', 'complete']),
  rounds: z.number().int().nonnegative(),
  reason: z.string().optional(),
});

const openCodeRpcResponseSchema = z.object({
  output: openCodeGoalPayloadSchema.nullable(),
});

const openCodeSessionEnvelopeSchema = z.object({
  data: z.object({
    id: z.string().min(1),
  }),
});

const RESERVED_OPENCODE_COMMAND_WORDS = /^(pause|resume|clear)$/i;

export interface OpenCodeEndpoint {
  baseUrl: string;
  authHeader?: string;
}

export function hasConfiguredOpenCodeServer(
  providerEnv: Record<string, string | undefined>,
): boolean {
  const raw = (
    providerEnv.PASEO_OPENCODE_SERVER_URL ?? process.env.PASEO_OPENCODE_SERVER_URL
  )?.trim();
  return Boolean(raw);
}

export function resolveOpenCodeEndpoint(
  providerEnv: Record<string, string | undefined>,
): OpenCodeEndpoint {
  const rawUrl = (
    providerEnv.PASEO_OPENCODE_SERVER_URL ?? process.env.PASEO_OPENCODE_SERVER_URL
  )?.trim();
  if (!rawUrl) {
    throw new GoalFaultError('native_unsupported', 'PASEO_OPENCODE_SERVER_URL is not set.');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new GoalFaultError('native_unsupported', 'Invalid PASEO_OPENCODE_SERVER_URL.');
  }

  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new GoalFaultError('native_unsupported', 'Unsupported OpenCode server URL format.');
  }

  const password =
    providerEnv.PASEO_OPENCODE_SERVER_PASSWORD ?? process.env.PASEO_OPENCODE_SERVER_PASSWORD;
  const authHeader = password
    ? `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`
    : undefined;

  return {
    baseUrl: parsed.href.replace(/\/$/, ''),
    ...(authHeader ? { authHeader } : {}),
  };
}

async function callOpenCodeHttp(
  endpoint: OpenCodeEndpoint,
  route: string,
  signal: AbortSignal,
  jsonBody?: Record<string, unknown>,
): Promise<Response> {
  const headers = new Headers();
  if (endpoint.authHeader) {
    headers.set('Authorization', endpoint.authHeader);
  }
  if (jsonBody) {
    headers.set('Content-Type', 'application/json');
  }
  const derived = createDerivedSignal([signal], 4_500);
  try {
    return await fetch(`${endpoint.baseUrl}${route}`, {
      method: jsonBody ? 'POST' : 'GET',
      body: jsonBody ? JSON.stringify(jsonBody) : undefined,
      headers,
      redirect: 'error',
      signal: derived.signal,
    });
  } finally {
    derived.dispose();
  }
}

export async function inspectOpenCodeGoal(
  endpoint: OpenCodeEndpoint,
  sessionId: string,
  signal: AbortSignal,
): Promise<GoalRecord | null> {
  const sessionCheck = await callOpenCodeHttp(
    endpoint,
    `/api/session/${encodeURIComponent(sessionId)}`,
    signal,
  );
  if (sessionCheck.status === 404) {
    throw new GoalFaultError('agent_unavailable', 'OpenCode session was not found on server.');
  }
  if (!sessionCheck.ok) {
    throw new GoalFaultError('read_failed', `OpenCode session check HTTP ${sessionCheck.status}`);
  }
  const sessionBody = openCodeSessionEnvelopeSchema.safeParse(await sessionCheck.json());
  if (!sessionBody.success || sessionBody.data.data.id !== sessionId) {
    throw new GoalFaultError('session_changed');
  }

  const goalRes = await callOpenCodeHttp(endpoint, '/api/rpc/opencode.goal/get', signal, {
    input: { sessionID: sessionId },
  });
  if (goalRes.status === 404) {
    throw new GoalFaultError('native_unsupported', 'OpenCode server does not support goal RPC.');
  }
  if (!goalRes.ok) {
    throw new GoalFaultError('read_failed', `OpenCode goal read HTTP ${goalRes.status}`);
  }

  const parsed = openCodeRpcResponseSchema.parse(await goalRes.json());
  if (!parsed.output) return null;

  return {
    id: parsed.output.id,
    objective: parsed.output.objective,
    state: parsed.output.status,
    engine: 'opencode-native',
    nativeRounds: parsed.output.rounds,
    ...(parsed.output.reason ? { nativeReason: parsed.output.reason } : {}),
  };
}

export async function dispatchOpenCodeGoalCommand(params: {
  endpoint: OpenCodeEndpoint;
  sessionId: string;
  commandKind: 'set' | 'pause' | 'resume' | 'clear';
  objective?: string;
  signal: AbortSignal;
}): Promise<void> {
  const { endpoint, sessionId, commandKind, objective, signal } = params;
  let textArg: string = commandKind;

  if (commandKind === 'set') {
    const trimmed = (objective ?? '').trim();
    if (!trimmed || trimmed.length > 4000 || RESERVED_OPENCODE_COMMAND_WORDS.test(trimmed)) {
      throw new GoalFaultError('invalid_objective');
    }
    textArg = `"${trimmed}"`;
  }

  const res = await callOpenCodeHttp(
    endpoint,
    `/api/session/${encodeURIComponent(sessionId)}/command`,
    signal,
    {
      name: 'goal',
      text: textArg,
      files: [],
    },
  );
  if (!res.ok) {
    throw new GoalFaultError('delivery_unconfirmed');
  }
}
