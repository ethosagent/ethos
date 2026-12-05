// `ethos eval validate <suite> --docker` (plan 02, B3 / D4): the docker gate's
// CLI path. The sandbox and the checker runner are injected; the bank is a
// real temp repo (evals/splits.lock.json + evals/suites/engineer/...).

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type CheckerRunner, EVAL_CANARY_LINE, splitOf } from '@ethosagent/eval-harness';
import { EthosError } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runEvalValidate } from '../eval';

const IMAGE = `ethosagent/eval-node24@sha256:${'a'.repeat(64)}`;
const IDS = ['engineer/feature/alpha', 'engineer/feature/beta'];

function taskYaml(id: string): string {
  return `${EVAL_CANARY_LINE}
schemaVersion: 1
id: ${id}
personality: engineer
category: feature
difficulty: easy
input:
  prompt: do it
env:
  image: ${IMAGE}
  network: none
  memoryMb: 512
  cpu: 1
  timeoutSec: 60
checker:
  kind: command
  run: sh checker/run.sh
budget:
  maxCostUsd: 0.5
  maxToolCalls: 10
source:
  kind: authored
`;
}

const SUITE_YAML = `id: engineer
personality: engineer
version: "1"
network: none
categories:
  - feature
defaults:
  timeoutSec: 60
  image: ${IMAGE}
  budget:
    maxCostUsd: 0.5
    maxToolCalls: 10
`;

let repo: string;
let stdout: string[];
let stderr: string[];

async function put(rel: string, content: string): Promise<void> {
  await mkdir(dirname(join(repo, rel)), { recursive: true });
  await writeFile(join(repo, rel), content);
}

/** Writes `ids` as workspace-graded tasks and the lock for them. */
async function seedBank(ids: readonly string[]): Promise<void> {
  const lock: Record<string, string> = {};
  for (const id of ids) lock[id] = splitOf(id);
  await put('evals/splits.lock.json', `${JSON.stringify(lock, null, 2)}\n`);
  await put('evals/suites/engineer/suite.yaml', SUITE_YAML);
  for (const id of ids) {
    const slug = id.split('/')[2] ?? '';
    await put(`evals/suites/engineer/tasks/${slug}/task.yaml`, taskYaml(id));
    await put(`evals/suites/engineer/tasks/${slug}/fixture/README.md`, 'x');
    await put(`evals/suites/engineer/tasks/${slug}/solution/lib/a.js`, 'y');
    await put(`evals/suites/engineer/tasks/${slug}/checker/run.sh`, 'test -f lib/a.js');
  }
}

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'ethos-eval-validate-docker-'));
  await seedBank(IDS);
  stdout = [];
  stderr = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => {
    stdout.push(String(chunk));
    return true;
  }) as never);
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string) => {
    stderr.push(String(chunk));
    return true;
  }) as never);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(repo, { recursive: true, force: true });
});

const available = {
  isAvailable: () => true,
  run: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
};

/**
 * Fixture fails and solution passes, except `trivial` slugs whose fixture also
 * passes; `infra` (all tasks) or `infraIds` (those tasks) hit a host failure.
 */
function fakeRunner(
  opts: { trivial?: string[]; infra?: boolean; infraIds?: ReadonlySet<string> } = {},
): CheckerRunner {
  return {
    async run(task, mode) {
      if (opts.infra || opts.infraIds?.has(task.manifest.id)) {
        return { pass: false, infra: true, detail: 'daemon down' };
      }
      const trivial = (opts.trivial ?? []).some((s) => task.manifest.id.endsWith(s));
      return { pass: mode === 'solution' || trivial };
    },
  };
}

describe('ethos eval validate --docker', () => {
  it('refuses with an EthosError when Docker is not available', async () => {
    const run = runEvalValidate(['engineer', '--docker'], false, {
      cwd: repo,
      sandbox: { isAvailable: () => false, run: available.run },
    });
    await expect(run).rejects.toBeInstanceOf(EthosError);
    await expect(run).rejects.toMatchObject({
      cause: 'Docker is not available',
      action: 'start Docker or omit --docker',
    });
  });

  it('exits 0 when every task fails on its fixture and passes with its solution', async () => {
    const code = await runEvalValidate(['engineer', '--docker'], false, {
      cwd: repo,
      sandbox: available,
      checker: fakeRunner(),
    });
    expect(code).toBe(0);
  });

  it('exits 1 on a trivially passable task', async () => {
    const code = await runEvalValidate(['engineer', '--docker'], false, {
      cwd: repo,
      sandbox: available,
      checker: fakeRunner({ trivial: ['beta'] }),
    });
    expect(code).toBe(1);
    expect(stderr.join('')).toContain(
      'task engineer/feature/beta: checker trivially passable on untouched fixture',
    );
  });

  describe('infra rate (D20, ruling R13: INFRA_INVALID_RATE = 5%)', () => {
    const HUNDRED = Array.from(
      { length: 100 },
      (_, i) => `engineer/feature/t${String(i).padStart(3, '0')}`,
    );

    it('1 infra task of 100 graded (1%) counts as a failure: exit 1', async () => {
      await rm(join(repo, 'evals'), { recursive: true, force: true });
      await seedBank(HUNDRED);
      const code = await runEvalValidate(['engineer', '--docker'], true, {
        cwd: repo,
        sandbox: available,
        checker: fakeRunner({ infraIds: new Set(HUNDRED.slice(0, 1)) }),
      });
      expect(code).toBe(1);
      const doc = JSON.parse(stdout.join('').trim());
      expect(doc.errors).toEqual([
        'task engineer/feature/t000: infra — fixture: daemon down; solution: daemon down',
      ]);
    });

    it('10 infra tasks of 100 graded (10%) make the run invalid: exit 2', async () => {
      await rm(join(repo, 'evals'), { recursive: true, force: true });
      await seedBank(HUNDRED);
      const code = await runEvalValidate(['engineer', '--docker'], true, {
        cwd: repo,
        sandbox: available,
        checker: fakeRunner({ infraIds: new Set(HUNDRED.slice(0, 10)) }),
      });
      expect(code).toBe(2);
    });
  });

  it('exits 2 when every graded task hits infra (a broken host, not a broken bank)', async () => {
    const code = await runEvalValidate(['engineer', '--docker'], false, {
      cwd: repo,
      sandbox: available,
      checker: fakeRunner({ infra: true }),
    });
    expect(code).toBe(2);
    expect(stderr.join('')).toContain('task engineer/feature/alpha: infra');
  });

  it('--json prints one document with per-task gate results in task-id order', async () => {
    const code = await runEvalValidate(['engineer', '--docker'], true, {
      cwd: repo,
      sandbox: available,
      checker: fakeRunner({ trivial: ['beta'] }),
    });
    expect(code).toBe(1);
    const lines = stdout.join('').trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '')).toEqual({
      ok: false,
      mode: 'validate',
      docker: true,
      tasks: 2,
      suites: 1,
      errors: ['task engineer/feature/beta: checker trivially passable on untouched fixture'],
      gate: [
        { taskId: 'engineer/feature/alpha', fixture: 'fail', solution: 'pass', ok: true },
        { taskId: 'engineer/feature/beta', fixture: 'pass', solution: 'pass', ok: false },
      ],
    });
  });

  it('--json without --docker keeps the lint-only document', async () => {
    const code = await runEvalValidate(['engineer'], true, { cwd: repo });
    expect(code).toBe(0);
    expect(JSON.parse(stdout.join('').trim())).toEqual({
      ok: true,
      mode: 'validate',
      tasks: 2,
      suites: 1,
    });
  });
});
