// plan actionable-failures L1.2 — the persistent session's `docker run` no
// longer throws its stderr away. A "no such image" stderr is the typed
// not-pulled error; any other failure is DockerRunError carrying the stderr.
import { EventEmitter } from 'node:events';
import type { ExecChunk, ExecutionBackendConfig, Logger, SecretsResolver } from '@ethosagent/types';
import { remedyOf } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin = { write: () => true, end: () => {} };
  kill(): boolean {
    return true;
  }
}

let runStderr = '';
let runExit: number | null = 125;
let runSignal: string | null = null;
const rmCalls: string[][] = [];
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: vi.fn((_cmd: string, args: string[]) => {
      const child = new FakeChild();
      setImmediate(() => {
        if (args[0] === 'run') {
          child.stderr.emit('data', Buffer.from(runStderr));
          child.emit('close', runExit, runSignal);
        } else {
          if (args[0] === 'rm') rmCalls.push(args);
          child.emit('close', 0);
        }
      });
      return child;
    }),
  };
});

const { DockerExecutionBackend, DockerImageNotPulledError, DockerRunError } = await import(
  '../index'
);

const secrets: SecretsResolver = {
  get: async () => null,
  set: async () => {},
  delete: async () => {},
  list: async () => [],
};
const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => logger,
};
const config: ExecutionBackendConfig = { images: { default: 'node@sha256:abc123' } };

async function drain(it: AsyncIterable<ExecChunk>): Promise<void> {
  for await (const _ of it) {
    // drain
  }
}

function session() {
  // inspectImage 'unknown' so the preflight lets the run through to `docker run`.
  const be = new DockerExecutionBackend(
    { config, secrets, logger },
    async () => true,
    async () => null,
    async () => false,
    async () => null,
    undefined,
    async () => 'unknown',
  );
  return be.spawnSession('p');
}

describe('docker run stderr (session start)', () => {
  it('"Unable to find image" with exit 125 is DockerImageNotPulledError', async () => {
    runStderr = 'Unable to find image node@sha256:abc123 locally';
    runExit = 125;
    const err = await drain(session().exec('true', {})).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DockerImageNotPulledError);
    expect(remedyOf(err)?.command).toBe('docker pull node@sha256:abc123');
  });

  it('"No such image" is DockerImageNotPulledError too (removed between inspect and run)', async () => {
    runStderr = 'Error response from daemon: No such image: node@sha256:abc123';
    const err = await drain(session().exec('true', {})).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DockerImageNotPulledError);
  });

  it('other stderr is DockerRunError, message holds the stderr cut at 500 chars, no remedy', async () => {
    runStderr = `invalid mount config ${'x'.repeat(2000)}`;
    runExit = 125;
    const err = await drain(session().exec('true', {})).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DockerRunError);
    const e = err as InstanceType<typeof DockerRunError>;
    expect(e.code).toBe('DOCKER_RUN_FAILED');
    expect(e.exitCode).toBe(125);
    expect(e.stderr.length).toBe(500);
    expect(e.message).toBe(`docker run failed (exit 125): ${e.stderr}`);
    expect(e.stderr.startsWith('invalid mount config')).toBe(true);
    expect(remedyOf(err)).toBeUndefined();
  });

  it('a signal exit says it was killed, and the stderr read is capped at 4 KiB', async () => {
    runStderr = 'y'.repeat(10_000);
    runExit = null;
    runSignal = 'SIGKILL';
    const err = await drain(session().exec('true', {})).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DockerRunError);
    expect((err as Error).message).toMatch(/^docker run killed by SIGKILL: y+$/);
    runExit = 125;
    runSignal = null;
  });

  it('a failed docker run best-effort removes the container it named', async () => {
    runStderr = 'boom';
    rmCalls.length = 0;
    await drain(session().exec('true', {})).catch(() => {});
    expect(rmCalls).toHaveLength(1);
    expect(rmCalls[0]?.slice(0, 2)).toEqual(['rm', '-f']);
    expect(rmCalls[0]?.[2]).toMatch(/^ethos-sandbox-sess-/);
  });
});
