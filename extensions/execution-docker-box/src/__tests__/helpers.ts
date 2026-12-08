// A fake `docker` for the unit tests (not a test file itself): records every argv and answers
// from a handler, so no daemon is needed and every argv can be compared exactly.
import type { ExecChunk, Logger, SandboxSpec, SecretsResolver } from '@ethosagent/types';
import type { DockerRun, DockerRunOpts, DockerRunResult } from '../cli';
import { createDockerBoxProvider, type DockerBoxDeps } from '../index';

export const ID = 'a'.repeat(32);
export const NAME = `ethos-box-${ID}`;

export interface Call {
  args: string[];
  opts: DockerRunOpts;
}

export type Handler = (args: string[], opts: DockerRunOpts) => Partial<DockerRunResult> | undefined;

export function ok(stdout = ''): Partial<DockerRunResult> {
  return { exitCode: 0, stdout: Buffer.from(stdout) };
}

export function fail(stderr: string, exitCode = 1): Partial<DockerRunResult> {
  return { exitCode, stderr };
}

/** A runner answering `inspect` as a managed running box and everything else with success. */
export function fakeDocker(handler?: Handler): { run: DockerRun; calls: Call[] } {
  const calls: Call[] = [];
  const run: DockerRun = async (args, opts) => {
    calls.push({ args: [...args], opts });
    const custom = handler?.([...args], opts);
    if (custom) return { exitCode: 0, stdout: Buffer.alloc(0), stderr: '', ...custom };
    if (args[0] === 'inspect')
      return { exitCode: 0, stdout: Buffer.from('running|managed\n'), stderr: '' };
    if (args[0] === 'run')
      return { exitCode: 0, stdout: Buffer.from(`${'f'.repeat(64)}\n`), stderr: '' };
    return { exitCode: 0, stdout: Buffer.alloc(0), stderr: '' };
  };
  return { run, calls };
}

export const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLogger,
};

export const noSecrets: SecretsResolver = {
  get: async () => null,
  set: async () => undefined,
  delete: async () => undefined,
  list: async () => [],
};

export function specOf(over: Partial<SandboxSpec> = {}): SandboxSpec {
  return {
    workspaceKey: 'ws1',
    template: 'ubuntu:24.04',
    cpu: 2,
    memoryMb: 2048,
    egress: { mode: 'block', honoured: true },
    tags: { 'ethos.deployment': 'dep1', 'ethos.workspace': 'ws1', 'ethos.row': 'row1' },
    backstopIdleMs: 60_000,
    ...over,
  };
}

export function providerWith(
  handler?: Handler,
  extra: {
    requireDigest?: boolean;
    workspaceMount?: DockerBoxDeps['workspaceMount'];
    ownerOpenNetwork?: DockerBoxDeps['ownerOpenNetwork'];
  } = {},
): ReturnType<typeof fakeDocker> & { provider: ReturnType<typeof createDockerBoxProvider> } {
  const d = fakeDocker(handler);
  const provider = createDockerBoxProvider(
    { config: {}, secrets: noSecrets, logger: silentLogger },
    { run: d.run, newId: () => ID, ...extra },
  );
  return { ...d, provider };
}

export async function drain(chunks: AsyncIterable<ExecChunk>): Promise<ExecChunk[]> {
  const out: ExecChunk[] = [];
  for await (const c of chunks) out.push(c);
  return out;
}
