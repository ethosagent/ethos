// Factory context for the Fly Machines tests (not a test file itself).
import type { Logger, SandboxSpec, SecretsResolver } from '@ethosagent/types';

export const TOKEN = 'FlyV1 fm2_test_token_0123456789';

export function memorySecrets(initial: Record<string, string> = {}): SecretsResolver {
  const store = new Map(Object.entries(initial));
  return {
    async get(ref) {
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

export interface LogLine {
  level: string;
  msg: string;
}

export function recordingLogger(): Logger & { lines: LogLine[] } {
  const lines: LogLine[] = [];
  const log =
    (level: string) =>
    (msg: string): void => {
      lines.push({ level, msg });
    };
  const logger: Logger & { lines: LogLine[] } = {
    lines,
    debug: log('debug'),
    info: log('info'),
    warn: log('warn'),
    error: log('error'),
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

export const specOf = (over: Partial<SandboxSpec> = {}): SandboxSpec => ({
  workspaceKey: 'goal:g1',
  template: 'default',
  cpu: 1,
  memoryMb: 1024,
  egress: { mode: 'block', honoured: false, reason: 'provider has no egress control' },
  tags: { 'ethos.deployment': 'd1', 'ethos.workspace': 'w1' },
  backstopIdleMs: 600_000,
  ...over,
});
