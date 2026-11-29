// Factory context for the Daytona tests (not a test file itself): an in-memory vault, a silent
// logger, and the provider built over a mock client.
import type { Logger, SandboxProvider, SandboxSpec, SecretsResolver } from '@ethosagent/types';
import { createDaytonaSandboxProvider, DAYTONA_API_KEY_REF } from '../index';
import { createMockDaytona, type MockDaytona } from './mock-daytona';

export const KEY = 'dtn_test_key_0123456789abcdef';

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

export const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLogger,
};

export function daytonaOver(
  opts: { config?: Record<string, string>; key?: string | null; mock?: MockDaytona } = {},
): { provider: SandboxProvider; mock: MockDaytona; secrets: ReturnType<typeof memorySecrets> } {
  const memory = opts.config?.hibernate === 'memory';
  const mock = opts.mock ?? createMockDaytona({ memory });
  const key = opts.key === undefined ? KEY : opts.key;
  const secrets = memorySecrets(key === null ? {} : { [DAYTONA_API_KEY_REF]: key });
  const provider = createDaytonaSandboxProvider(
    { config: opts.config ?? {}, secrets, logger: silentLogger },
    { client: mock.factory },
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
