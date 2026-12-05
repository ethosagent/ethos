// plan actionable-failures L1.4 / K7 — process_start returns ok BEFORE the
// sandbox starts (spawnViaBackend drains the session in the background), so a
// typed docker failure cannot ride process_start's own result. It lands in the
// process's stderr.log and, with a remedy, on the registry entry that
// process_wait reports. Driven through the real spawnViaBackend path with a
// session whose exec throws on its first next().
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExecutionBackend, ToolRemedy } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createProcessTools } from '../index';

const remedy: ToolRemedy = {
  id: 'DOCKER_IMAGE_NOT_PULLED',
  summary: 'The sandbox image is not in the local Docker cache of the host running Ethos.',
  command: 'docker pull node@sha256:abc',
  where: 'host',
  safeToAutoApply: true,
};

function backendFailingOnFirstNext(err: Error): ExecutionBackend {
  const exec = () => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(err) }) });
  return {
    name: 'docker',
    isAvailable: () => Promise.resolve(true),
    exec,
    spawnSession: (personalityId: string) => ({
      personalityId,
      exec,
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
  workingDir: tmpdir(),
  currentTurn: 1,
  messageCount: 1,
  abortSignal: new AbortController().signal,
  emit: () => {},
  resultBudgetChars: 80_000,
};

let dataDir: string;
beforeEach(() => {
  dataDir = join(tmpdir(), `ethos-remedy-pt-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dataDir, { recursive: true });
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

async function startAndWait(err: Error) {
  const tools = createProcessTools(dataDir, { backend: backendFailingOnFirstNext(err) });
  const get = (n: string) => {
    const t = tools.find((x) => x.name === n);
    if (!t) throw new Error(`no ${n}`);
    return t;
  };
  const started = await get('process_start').execute({ command: 'sleep 1' }, ctx);
  expect(started.ok).toBe(true);
  if (!started.ok) throw new Error('start failed');
  const id = (JSON.parse(started.value) as { id: string }).id;
  const waited = await get('process_wait').execute({ id, timeout_s: 5 }, ctx);
  expect(waited.ok).toBe(true);
  if (!waited.ok) throw new Error('wait failed');
  const stderr = readFileSync(join(dataDir, 'processes', id, 'stderr.log'), 'utf-8');
  return { wait: JSON.parse(waited.value) as Record<string, unknown>, stderr };
}

describe('process_start routed failure (K7)', () => {
  it('writes the error and remedy line to stderr.log and reports the remedy from process_wait', async () => {
    const { wait, stderr } = await startAndWait(
      Object.assign(new Error('image gone'), { code: 'DOCKER_IMAGE_NOT_PULLED', remedy }),
    );
    expect(stderr).toContain('image gone');
    expect(stderr).toContain(
      'Remedy (host): The sandbox image is not in the local Docker cache of the host running Ethos. — docker pull node@sha256:abc',
    );
    expect(wait).toMatchObject({ exited: true, exit_code: -1, remedy });
  });

  it('an error without a remedy still reaches stderr.log and adds no remedy key', async () => {
    const { wait, stderr } = await startAndWait(new Error('plain'));
    expect(stderr).toContain('plain');
    expect(stderr).not.toContain('Remedy (');
    expect(wait).toMatchObject({ exited: true, exit_code: -1 });
    expect('remedy' in wait).toBe(false);
  });
});
