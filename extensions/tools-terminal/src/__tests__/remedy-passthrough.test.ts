// plan actionable-failures L1.4 — a backend error that carries a structured
// `remedy` reaches the failed ToolResult verbatim; an error without one adds no
// `remedy` key. The tool reads it structurally (`remedyOf`), never importing a
// concrete backend.
import type { ExecChunk, ExecOpts, ExecutionBackend, ToolRemedy } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createTerminalTools } from '../index';

const remedy: ToolRemedy = {
  id: 'DOCKER_IMAGE_NOT_PULLED',
  summary: 'The sandbox image is not in the local Docker cache of the host running Ethos.',
  command: 'docker pull node@sha256:abc',
  where: 'host',
  safeToAutoApply: true,
};

function throwingBackend(err: Error): ExecutionBackend {
  const exec = (_cmd: string, _opts: ExecOpts): AsyncIterable<ExecChunk> => ({
    [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(err) }),
  });
  return {
    name: 'docker',
    isAvailable: () => Promise.resolve(true),
    exec,
    spawnSession: (personalityId: string) => ({
      personalityId,
      exec: (cmd, opts = {}) => exec(cmd, opts),
      dispose: () => Promise.resolve(),
    }),
    mountsFor: () => [],
    dispose: () => Promise.resolve(),
  };
}

const ctx = {
  sessionId: 's',
  sessionKey: 'cli:s',
  platform: 'cli',
  workingDir: '/tmp',
  currentTurn: 1,
  messageCount: 1,
  abortSignal: new AbortController().signal,
  emit: () => {},
  resultBudgetChars: 80_000,
};

async function run(err: Error) {
  const [terminal] = createTerminalTools({ backend: throwingBackend(err) });
  if (!terminal) throw new Error('no terminal tool');
  return terminal.execute({ command: 'echo hi' }, ctx);
}

describe('terminal remedy passthrough', () => {
  it('a backend error with a remedy surfaces it on the failed result', async () => {
    const result = await run(
      Object.assign(new Error('x'), { code: 'DOCKER_IMAGE_NOT_PULLED', remedy }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('execution_failed');
    expect(result.error).toBe('x');
    expect(result).toHaveProperty('remedy', remedy);
    expect((result as { remedy?: ToolRemedy }).remedy).toEqual(remedy);
  });

  it('a backend error without a remedy adds no remedy key', async () => {
    const result = await run(new Error('plain'));
    expect(result.ok).toBe(false);
    expect('remedy' in result).toBe(false);
  });

  it('a malformed remedy is dropped, not passed through', async () => {
    const result = await run(
      Object.assign(new Error('x'), { remedy: { ...remedy, where: 'sandbox' } }),
    );
    expect('remedy' in result).toBe(false);
  });

  it('an ssh transport failure (not_available) keeps its code and carries a remedy it has', async () => {
    const result = await run(
      Object.assign(new Error('ssh down'), { code: 'SSH_TRANSPORT_FAILED', remedy }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('not_available');
    expect((result as { remedy?: ToolRemedy }).remedy).toEqual(remedy);
  });
});

// plan actionable-failures K8 — the `isAvailable()` gate returns `not_available`; for a routed
// DOCKER backend it carries the same DOCKER_UNAVAILABLE remedy `DockerUnavailableError` does.
describe('terminal not_available gate remedy (K8)', () => {
  const unavailable = (name: string): ExecutionBackend => ({
    ...throwingBackend(new Error('unused')),
    name,
    isAvailable: () => Promise.resolve(false),
  });
  const runWith = async (backend: ExecutionBackend) => {
    const [terminal] = createTerminalTools({ backend });
    if (!terminal) throw new Error('no terminal tool');
    return terminal.execute({ command: 'echo hi' }, ctx);
  };

  it('a docker backend that is down carries the DOCKER_UNAVAILABLE remedy', async () => {
    const result = await runWith(unavailable('docker'));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('not_available');
    expect((result as { remedy?: ToolRemedy }).remedy?.id).toBe('DOCKER_UNAVAILABLE');
  });

  it('a non-docker backend that is down adds no remedy', async () => {
    const result = await runWith(unavailable('ssh'));
    expect(result.ok).toBe(false);
    expect('remedy' in result).toBe(false);
  });
});
