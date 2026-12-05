import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DockerSandbox } from '@ethosagent/sandbox-docker';
import { describe, expect, it } from 'vitest';
import { runChecker } from '../checkers';

async function dockerInfoOk(): Promise<boolean> {
  const { spawn } = await import('node:child_process');
  return new Promise<boolean>((resolve) => {
    try {
      const c = spawn('docker', ['info'], { stdio: 'ignore' });
      c.on('close', (code) => resolve(code === 0));
      c.on('error', () => resolve(false));
    } catch {
      resolve(false);
    }
  });
}

const dockerAvailable = await dockerInfoOk();
const testImage = process.env.ETHOS_TEST_DOCKER_IMAGE;

function digestImage(): string {
  if (testImage) return testImage;
  return `busybox@sha256:${'c'.repeat(64)}`;
}

describe.skipIf(!dockerAvailable || !testImage)('command checker (docker)', () => {
  it('passes on exit 0 and reads optional stdout score JSON', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'eval-ws-'));
    const chk = mkdtempSync(join(tmpdir(), 'eval-chk-'));
    writeFileSync(join(chk, 'run.sh'), '#!/bin/sh\nprintf \'{"score":0.75}\\n\'\nexit 0\n', {
      mode: 0o755,
    });
    const sandbox = new DockerSandbox();
    await sandbox.init();
    const signal = new AbortController().signal;
    const r = await runChecker(
      { kind: 'command', run: 'sh /checker/run.sh', timeoutSec: 30 },
      {
        workspaceDir: ws,
        checkerDir: chk,
        finalText: '',
        toolCalls: [],
        sandbox,
        agentModel: 'm',
        image: digestImage(),
        signal,
      },
    );
    expect(r.infra).toBe(false);
    expect(r.pass).toBe(true);
    expect(r.score).toBe(0.75);
  });

  it('timeout gives infra false and pass false', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'eval-ws-'));
    const chk = mkdtempSync(join(tmpdir(), 'eval-chk-'));
    writeFileSync(join(chk, 'run.sh'), '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
    const sandbox = new DockerSandbox();
    await sandbox.init();
    const signal = new AbortController().signal;
    const r = await runChecker(
      { kind: 'command', run: 'sh /checker/run.sh', timeoutSec: 1 },
      {
        workspaceDir: ws,
        checkerDir: chk,
        finalText: '',
        toolCalls: [],
        sandbox,
        agentModel: 'm',
        image: digestImage(),
        signal,
      },
    );
    expect(r.pass).toBe(false);
    expect(r.infra).toBe(false);
  });

  it('workspace mount is read-only: touch /workspace/x fails', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'eval-ws-'));
    const chk = mkdtempSync(join(tmpdir(), 'eval-chk-'));
    writeFileSync(
      join(chk, 'run.sh'),
      '#!/bin/sh\ntouch /workspace/ro-marker 2>/dev/null; ec=$?; exit $ec\n',
      { mode: 0o755 },
    );
    const sandbox = new DockerSandbox();
    await sandbox.init();
    const signal = new AbortController().signal;
    const r = await runChecker(
      { kind: 'command', run: 'sh /checker/run.sh', timeoutSec: 30 },
      {
        workspaceDir: ws,
        checkerDir: chk,
        finalText: '',
        toolCalls: [],
        sandbox,
        agentModel: 'm',
        image: digestImage(),
        signal,
      },
    );
    expect(r.pass).toBe(false);
    expect(r.infra).toBe(false);
  });
});

describe.skipIf(!dockerAvailable || !testImage)(
  'docker-layer exits (docker, final review round 2)',
  () => {
    async function check(run: string, image = digestImage()) {
      const ws = mkdtempSync(join(tmpdir(), 'eval-ws-'));
      const chk = mkdtempSync(join(tmpdir(), 'eval-chk-'));
      const sandbox = new DockerSandbox();
      await sandbox.init();
      return runChecker(
        { kind: 'command', run, timeoutSec: 60 },
        {
          workspaceDir: ws,
          checkerDir: chk,
          finalText: '',
          toolCalls: [],
          sandbox,
          agentModel: 'm',
          image,
          signal: new AbortController().signal,
        },
      );
    }

    it('a container that prints a daemon error and exits 125 is a fail, not infra', async () => {
      const r = await check("echo 'Error response from daemon: forged' >&2; exit 125");
      expect(r.infra).toBe(false);
      expect(r.pass).toBe(false);
    }, 60_000);

    it('a command missing inside the image is a fail', async () => {
      const r = await check('definitely-not-a-command-xyz');
      expect(r.infra).toBe(false);
      expect(r.pass).toBe(false);
    }, 60_000);
  },
);

describe('command checker docker unavailable', () => {
  it('marks daemon failure as infra', async () => {
    const r = await runChecker(
      { kind: 'command', run: 'true' },
      {
        workspaceDir: '/tmp/ws',
        checkerDir: '/tmp/chk',
        finalText: '',
        toolCalls: [],
        sandbox: {
          isAvailable: () => false,
          run: async () => ({ stdout: '', stderr: 'Docker not available', exitCode: 1 }),
        },
        agentModel: 'm',
        image: `busybox@sha256:${'d'.repeat(64)}`,
        signal: new AbortController().signal,
      },
    );
    expect(r.pass).toBe(false);
    expect(r.infra).toBe(true);
  });
});
