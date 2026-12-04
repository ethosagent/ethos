// `createValidityCheckerRunner` (plan 02, B3 / D4): the wiring seam `ethos eval
// validate --docker` reaches the runner-backed gate through. A fake sandbox
// covers the composition; the real bank runs only when Docker is up AND the
// bank's images are published (not the sha256:ffff… placeholder) — ruling R3.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSuite, validateSuite } from '@ethosagent/eval-harness';
import type { RunOptions } from '@ethosagent/sandbox-docker';
import { FsStorage } from '@ethosagent/storage-fs';
import { afterEach, describe, expect, it } from 'vitest';
import { createValidityCheckerRunner } from '../eval-validate';

const IMAGE = `ghcr.io/ethos/eval-node24@sha256:${'a'.repeat(64)}`;

let scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
  scratch = [];
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

function writeTree(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
}

describe('createValidityCheckerRunner', () => {
  it('grades a temp copy of the task through the injected sandbox and disposes its temp root', async () => {
    const taskDir = tempDir('eval-gate-task-');
    writeTree(taskDir, {
      'fixture/a.txt': 'a',
      'solution/b.txt': 'b',
      'checker/run.sh': 'test -f b.txt',
    });
    const tempRoot = join(tempDir('eval-gate-tmp-'), 'gate');
    const seen: Array<{ opts: RunOptions; files: boolean }> = [];
    const gate = await createValidityCheckerRunner({
      tempRoot,
      sandbox: {
        isAvailable: () => true,
        async run(_image, _cmd, opts = {}) {
          const ws = opts.mounts?.find((m) => m.containerPath === '/workspace')?.hostPath ?? '';
          seen.push({ opts, files: existsSync(join(ws, 'b.txt')) });
          const solved = existsSync(join(ws, 'b.txt'));
          return { stdout: '', stderr: '', exitCode: solved ? 0 : 1 };
        },
      },
    });
    expect(gate.sandbox.isAvailable()).toBe(true);
    const task = {
      manifest: {
        schemaVersion: 1 as const,
        id: 'engineer/bugfix/t',
        personality: 'engineer',
        category: 'bugfix',
        difficulty: 'easy' as const,
        input: { prompt: 'p' },
        env: { image: IMAGE, network: 'none' as const, memoryMb: 512, cpu: 1, timeoutSec: 60 },
        checker: { kind: 'command' as const, run: 'sh checker/run.sh' },
        budget: { maxCostUsd: 1, maxToolCalls: 5 },
        source: { kind: 'authored' as const },
      },
      dir: taskDir,
      split: 'train' as const,
      hasChecker: true,
      hasSolution: true,
      taskYaml: '',
    };

    expect((await gate.runner.run(task, 'fixture')).pass).toBe(false);
    expect((await gate.runner.run(task, 'solution')).pass).toBe(true);
    expect(seen.map((s) => s.files)).toEqual([false, true]);
    expect(seen[0]?.opts.mounts?.[0]?.hostPath.startsWith(tempRoot)).toBe(true);

    await gate.dispose();
    expect(existsSync(tempRoot)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Docker-gated: the real gate on small real bank tasks.
// ---------------------------------------------------------------------------

async function dockerInfoOk(): Promise<boolean> {
  return new Promise<boolean>((done) => {
    try {
      const child = spawn('docker', ['info'], { stdio: 'ignore' });
      child.on('close', (code) => done(code === 0));
      child.on('error', () => done(false));
    } catch {
      done(false);
    }
  });
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const SUITES = join(REPO_ROOT, 'evals', 'suites');
const PLACEHOLDER = /@sha256:f{64}/;
const bankImagePublished =
  existsSync(join(SUITES, 'engineer', 'suite.yaml')) &&
  !PLACEHOLDER.test(readFileSync(join(SUITES, 'engineer', 'suite.yaml'), 'utf-8'));
const dockerAvailable = bankImagePublished && (await dockerInfoOk());

describe.skipIf(!dockerAvailable)('validity gate on the real bank (docker-gated)', () => {
  it('fixture fails and solution passes for small engineer tasks', async () => {
    const storage = new FsStorage();
    const loaded = await loadSuite({ kind: 'dir', root: SUITES, storage }, 'engineer', {
      split: 'all',
    });
    const pick = new Set(['count-vowels', 'detect-empty-join', 'gen-bounds-sh-4']);
    const tasks = (loaded.suites[0]?.tasks ?? []).filter((t) =>
      pick.has(t.dir.slice(t.dir.lastIndexOf('/') + 1)),
    );
    expect(tasks.length).toBeGreaterThan(0);
    const gate = await createValidityCheckerRunner();
    try {
      const manifest = loaded.suites[0]?.manifest;
      if (manifest === undefined) throw new Error('engineer suite did not load');
      const result = await validateSuite(
        { suites: [{ manifest, tasks }], errors: [] },
        { builtin: false, docker: true, checker: gate.runner },
      );
      expect(result.errors).toEqual([]);
    } finally {
      await gate.dispose();
    }
  }, 300_000);
});
