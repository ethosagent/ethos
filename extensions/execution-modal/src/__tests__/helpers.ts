// Factory context for the Modal tests (not a test file itself): an in-memory vault, a silent
// logger, and the provider built over a mock client.
import type { Logger, SandboxProvider, SandboxSpec, SecretsResolver } from '@ethosagent/types';
import { createModalSandboxProvider, MODAL_TOKEN_ID_REF, MODAL_TOKEN_SECRET_REF } from '../index';
import { createMockModal, type MockModal } from './mock-modal';

export const TOKEN_ID = 'ak-test-0123456789';
export const TOKEN_SECRET = 'as-test-0123456789abcdef';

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
  msg: string;
}

export function recordingLogger(sink: RecordedLog[]): Logger {
  const at =
    (level: string) =>
    (msg: string): void => {
      sink.push({ level, msg });
    };
  const l: Logger = {
    debug: at('debug'),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
    child: () => l,
  };
  return l;
}

export const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLogger,
};

export const bothTokens = (): Record<string, string> => ({
  [MODAL_TOKEN_ID_REF]: TOKEN_ID,
  [MODAL_TOKEN_SECRET_REF]: TOKEN_SECRET,
});

export function modalOver(
  opts: {
    config?: Record<string, string>;
    tokens?: Record<string, string>;
    mock?: MockModal;
    now?: () => number;
    logger?: Logger;
  } = {},
): { provider: SandboxProvider; mock: MockModal; secrets: ReturnType<typeof memorySecrets> } {
  const mock = opts.mock ?? createMockModal();
  const secrets = memorySecrets(opts.tokens ?? bothTokens());
  const provider = createModalSandboxProvider(
    { config: opts.config ?? {}, secrets, logger: opts.logger ?? silentLogger },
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
