// Factory context for the E2B tests (not a test file itself): an in-memory
// vault, a silent logger, and the provider built over a mock client.
import type { Logger, SandboxProvider, SandboxSpec, SecretsResolver } from '@ethosagent/types';
import { createE2BSandboxProvider, E2B_API_KEY_REF } from '../index';
import { createMockE2B, type MockE2B } from './mock-e2b';

export const KEY = 'e2b_test_key_0123456789abcdef';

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

export function e2bOver(
  opts: { config?: Record<string, string>; key?: string | null; mock?: MockE2B } = {},
): { provider: SandboxProvider; mock: MockE2B; secrets: ReturnType<typeof memorySecrets> } {
  const mock = opts.mock ?? createMockE2B();
  const key = opts.key === undefined ? KEY : opts.key;
  const secrets = memorySecrets(key === null ? {} : { [E2B_API_KEY_REF]: key });
  const provider = createE2BSandboxProvider(
    { config: opts.config ?? {}, secrets, logger: silentLogger },
    { client: mock.factory },
  );
  return { provider, mock, secrets };
}

export const specOf = (over: Partial<SandboxSpec> = {}): SandboxSpec => ({
  workspaceKey: 'goal:g1',
  template: 'base',
  cpu: 2,
  memoryMb: 4096,
  egress: { mode: 'block', honoured: true },
  tags: { 'ethos.deployment': 'd1', 'ethos.workspace': 'w1' },
  backstopIdleMs: 600_000,
  ...over,
});
