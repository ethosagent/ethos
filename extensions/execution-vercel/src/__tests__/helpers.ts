// Factory context for the Vercel tests (not a test file itself): an in-memory vault, a silent
// logger, and the provider built over a mock client.
import type { Logger, SandboxProvider, SandboxSpec, SecretsResolver } from '@ethosagent/types';
import { createVercelSandboxProvider, VERCEL_TOKEN_REF } from '../index';
import { createMockVercel, type MockVercel } from './mock-vercel';

export const TOKEN = 'vercel_test_token_0123456789abcdef';
export const TEAM = 'team_test';
export const PROJECT = 'prj_test';

export function memorySecrets(initial: Record<string, string> = {}): SecretsResolver & {
  reads: string[];
} {
  const store = new Map(Object.entries(initial));
  const reads: string[] = [];
  return {
    reads,
    async get(ref) {
      reads.push(ref);
      return store.get(ref) ?? null;
    },
    async set(ref, value) {
      store.set(ref, value);
    },
    async delete(ref) {
      store.delete(ref);
    },
    async list(prefix) {
      return [...store.keys()].filter((k) => !prefix || k.startsWith(prefix));
    },
  };
}

export interface RecordedLog {
  level: string;
  message: string;
}

export function recordingLogger(): Logger & { lines: RecordedLog[] } {
  const lines: RecordedLog[] = [];
  const logger: Logger & { lines: RecordedLog[] } = {
    lines,
    debug: (message) => void lines.push({ level: 'debug', message }),
    info: (message) => void lines.push({ level: 'info', message }),
    warn: (message) => void lines.push({ level: 'warn', message }),
    error: (message) => void lines.push({ level: 'error', message }),
    child: () => logger,
  };
  return logger;
}

export const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLogger,
};

export const DEFAULT_CONFIG = { teamId: TEAM, projectId: PROJECT };

export function vercelOver(
  opts: {
    config?: Record<string, string>;
    token?: string | null;
    mock?: MockVercel;
    now?: () => number;
  } = {},
): { provider: SandboxProvider; mock: MockVercel; secrets: ReturnType<typeof memorySecrets> } {
  const mock = opts.mock ?? createMockVercel();
  const token = opts.token === undefined ? TOKEN : opts.token;
  const secrets = memorySecrets(token === null ? {} : { [VERCEL_TOKEN_REF]: token });
  const provider = createVercelSandboxProvider(
    { config: opts.config ?? DEFAULT_CONFIG, secrets, logger: silentLogger },
    { client: mock.factory, ...(opts.now ? { now: opts.now } : {}) },
  );
  return { provider, mock, secrets };
}

export const specOf = (over: Partial<SandboxSpec> = {}): SandboxSpec => ({
  workspaceKey: 'goal:g1',
  template: 'default',
  cpu: 2,
  memoryMb: 4096,
  egress: { mode: 'block', honoured: true },
  tags: { 'ethos.deployment': 'd1', 'ethos.workspace': 'w1' },
  backstopIdleMs: 600_000,
  ...over,
});
