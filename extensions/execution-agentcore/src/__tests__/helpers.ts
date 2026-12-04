// Factory context for the AgentCore tests (not a test file itself): an in-memory vault, a silent
// logger, and the provider built over a mock client.
import type { Logger, SandboxProvider, SandboxSpec, SecretsResolver } from '@ethosagent/types';
import {
  AGENTCORE_ACCESS_KEY_ID_REF,
  AGENTCORE_SECRET_ACCESS_KEY_REF,
  AGENTCORE_SESSION_TOKEN_REF,
  createAgentCoreSandboxProvider,
} from '../index';
import { createMockAgentCore, type MockAgentCore } from './mock-agentcore';

export const ACCESS_KEY_ID = 'AKIATESTKEY0123456789';
export const SECRET_ACCESS_KEY = 'test-secret-access-key-0123456789abcdef';

export const MOUNT =
  'efs|arn:aws:elasticfilesystem:us-east-1:111122223333:file-system/fs-0abc|arn:aws:elasticfilesystem:us-east-1:111122223333:access-point/fsap-0abc|/workspace';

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

export const goodSecrets = (extra: Record<string, string> = {}) =>
  memorySecrets({
    [AGENTCORE_ACCESS_KEY_ID_REF]: ACCESS_KEY_ID,
    [AGENTCORE_SECRET_ACCESS_KEY_REF]: SECRET_ACCESS_KEY,
    ...extra,
  });

export function agentcoreOver(
  opts: {
    config?: Record<string, string>;
    secrets?: ReturnType<typeof memorySecrets>;
    mock?: MockAgentCore;
  } = {},
): { provider: SandboxProvider; mock: MockAgentCore; secrets: ReturnType<typeof memorySecrets> } {
  const mount = (opts.config?.workspaceMount ?? '') !== '';
  const mock = opts.mock ?? createMockAgentCore({ mount });
  const secrets = opts.secrets ?? goodSecrets();
  const provider = createAgentCoreSandboxProvider(
    { config: { region: 'us-east-1', ...(opts.config ?? {}) }, secrets, logger: silentLogger },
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

export { AGENTCORE_SESSION_TOKEN_REF };
