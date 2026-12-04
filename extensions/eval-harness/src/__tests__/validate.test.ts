import { InMemoryStorage } from '@ethosagent/storage-fs';
import { describe, expect, it } from 'vitest';
import { INFRA_INVALID_RATE } from '../score';
import type { LoadedBank, LoadedTask } from '../suite/loader';
import type { EvalTask, SuiteManifest } from '../suite/schema';
import {
  type CheckerRunner,
  EVAL_CANARY_LINE,
  gateInfraSummary,
  type TaskGateResult,
  validateSuite,
} from '../suite/validate';

const DIGEST =
  'ghcr.io/ethos/eval@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';

function baseManifest(
  id: string,
  checker: EvalTask['checker'],
  overrides?: Partial<EvalTask>,
): EvalTask {
  const [personality, category] = id.split('/');
  return {
    schemaVersion: 1,
    id,
    personality: personality ?? 'engineer',
    category: category ?? 'bugfix',
    difficulty: 'easy',
    input: { prompt: 'work' },
    env: {
      image: DIGEST,
      network: 'none',
      memoryMb: 512,
      cpu: 1,
      timeoutSec: 60,
    },
    checker,
    budget: { maxCostUsd: 0.1, maxToolCalls: 5 },
    source: { kind: 'authored' },
    ...overrides,
  };
}

function suiteManifest(id = 'demo'): SuiteManifest {
  return {
    id,
    personality: 'engineer',
    version: '1',
    categories: ['bugfix'],
    network: 'none',
    defaults: {
      timeoutSec: 300,
      image: DIGEST,
      budget: { maxCostUsd: 0.5, maxToolCalls: 30 },
    },
  };
}

function loadedTask(
  id: string,
  checker: EvalTask['checker'],
  opts?: { rubricReason?: string; hasSolution?: boolean; source?: EvalTask['source'] },
): LoadedTask {
  const extra: Partial<EvalTask> = {};
  if (opts?.rubricReason !== undefined) extra.rubricReason = opts.rubricReason;
  if (opts?.source !== undefined) extra.source = opts.source;
  const manifest = baseManifest(id, checker, extra);
  return {
    manifest,
    dir: `tasks/${id.split('/')[2]}`,
    split: 'train',
    hasChecker: true,
    hasSolution: opts?.hasSolution ?? true,
    taskYaml: `${EVAL_CANARY_LINE}\nschemaVersion: 1\n`,
  };
}

function bank(tasks: LoadedTask[], manifest?: SuiteManifest): LoadedBank {
  return { suites: [{ manifest: manifest ?? suiteManifest(), tasks }], errors: [] };
}

describe('validateSuite', () => {
  it('fails when fewer than 80% of tasks have a non-rubric checker', async () => {
    const tasks = [
      loadedTask('engineer/bugfix/a', { kind: 'command', run: 'true' }),
      loadedTask('engineer/bugfix/b', { kind: 'command', run: 'true' }),
      loadedTask(
        'engineer/bugfix/c',
        { kind: 'rubric', run: '{}' },
        { rubricReason: 'judge prose' },
      ),
      loadedTask(
        'engineer/bugfix/d',
        { kind: 'rubric', run: '{}' },
        { rubricReason: 'judge prose' },
      ),
    ];
    const result = await validateSuite(bank(tasks), { builtin: true });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('80%'))).toBe(true);
  });

  it('requires executableFloorReason when executableFloor is below 0.8', async () => {
    const tasks = [
      loadedTask('engineer/bugfix/a', { kind: 'command', run: 'true' }),
      loadedTask('engineer/bugfix/b', { kind: 'rubric', run: '{}' }, { rubricReason: 'ok' }),
      loadedTask('engineer/bugfix/c', { kind: 'rubric', run: '{}' }, { rubricReason: 'ok' }),
    ];
    const manifest = { ...suiteManifest('coach'), executableFloor: 0.3 };
    const result = await validateSuite(bank(tasks, manifest), { builtin: true });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('executableFloorReason'))).toBe(true);
    expect(result.errors.some((e) => e.includes('80%'))).toBe(true);
  });

  it('respects suite executableFloor below the default', async () => {
    const tasks = [
      loadedTask('engineer/bugfix/a', { kind: 'command', run: 'true' }),
      loadedTask('engineer/bugfix/b', { kind: 'rubric', run: '{}' }, { rubricReason: 'ok' }),
      loadedTask('engineer/bugfix/c', { kind: 'rubric', run: '{}' }, { rubricReason: 'ok' }),
    ];
    const manifest = {
      ...suiteManifest('coach'),
      executableFloor: 0.3,
      executableFloorReason: 'rubric-heavy',
    };
    const result = await validateSuite(bank(tasks, manifest), { builtin: true });
    expect(result.ok).toBe(true);
  });

  it('fails rubric-only tasks without rubricReason', async () => {
    const tasks = [loadedTask('engineer/bugfix/r', { kind: 'rubric', run: '{}' })];
    const result = await validateSuite(bank(tasks), { builtin: false });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('rubricReason'))).toBe(true);
  });

  it('fails authored tasks without solution/', async () => {
    const tasks = [
      loadedTask('engineer/bugfix/ns', { kind: 'command', run: 'true' }, { hasSolution: false }),
    ];
    const result = await validateSuite(bank(tasks), { builtin: false });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('solution'))).toBe(true);
  });

  it('flags trivially passable when checker passes on fixture', async () => {
    const tasks = [loadedTask('engineer/bugfix/t', { kind: 'command', run: 'true' })];
    const checker: CheckerRunner = {
      run(_task, mode) {
        return Promise.resolve({ pass: mode === 'fixture' });
      },
    };
    const result = await validateSuite(bank(tasks), { builtin: false, docker: true, checker });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('trivially passable'))).toBe(true);
  });

  it('flags broken checker when solution does not pass', async () => {
    const tasks = [loadedTask('engineer/bugfix/b', { kind: 'command', run: 'true' })];
    const checker: CheckerRunner = {
      run(_task, mode) {
        return Promise.resolve({ pass: false });
      },
    };
    const result = await validateSuite(bank(tasks), { builtin: false, docker: true, checker });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('broken checker'))).toBe(true);
  });

  it('runs the gate with bounded concurrency and returns results in task-id order', async () => {
    const ids = [
      'engineer/bugfix/e',
      'engineer/bugfix/a',
      'engineer/bugfix/d',
      'engineer/bugfix/b',
    ];
    const tasks = ids.map((id) => loadedTask(id, { kind: 'command', run: 'true' }));
    let inFlight = 0;
    let peak = 0;
    const checker: CheckerRunner = {
      async run(task, mode) {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        // Later ids finish first, so finish order differs from id order.
        await new Promise((r) => setTimeout(r, task.manifest.id.endsWith('a') ? 15 : 1));
        inFlight -= 1;
        return { pass: mode === 'solution' || task.manifest.id.endsWith('d') };
      },
    };
    const result = await validateSuite(bank(tasks), {
      builtin: false,
      docker: true,
      checker,
      concurrency: 2,
    });
    expect(peak).toBeLessThanOrEqual(2);
    expect(result.gate?.map((g) => g.taskId)).toEqual([...ids].sort());
    expect(result.gate?.find((g) => g.taskId === 'engineer/bugfix/d')).toEqual({
      taskId: 'engineer/bugfix/d',
      fixture: 'pass',
      solution: 'pass',
      ok: false,
    });
    expect(result.errors).toEqual([
      'task engineer/bugfix/d: checker trivially passable on untouched fixture',
    ]);
  });

  it('treats a throwing checker runner as infra, not a gate verdict', async () => {
    const tasks = [loadedTask('engineer/bugfix/x', { kind: 'command', run: 'true' })];
    const checker: CheckerRunner = {
      run() {
        return Promise.reject(new Error('disk full'));
      },
    };
    const result = await validateSuite(bank(tasks), { builtin: false, docker: true, checker });
    expect(result.errors).toEqual([
      'task engineer/bugfix/x: infra — fixture: disk full; solution: disk full',
    ]);
  });

  it('does not fail a task whose modes were skipped', async () => {
    const tasks = [loadedTask('engineer/bugfix/r', { kind: 'command', run: 'true' })];
    const checker: CheckerRunner = {
      run() {
        return Promise.resolve({ pass: false, skipped: true });
      },
    };
    const result = await validateSuite(bank(tasks), { builtin: false, docker: true, checker });
    expect(result.ok).toBe(true);
    expect(result.gate?.[0]).toMatchObject({ fixture: 'skipped', solution: 'skipped', ok: true });
  });

  it('fails built-in suites when task.yaml lacks the canary line', async () => {
    const task = loadedTask('engineer/bugfix/c', { kind: 'command', run: 'true' });
    task.taskYaml = 'schemaVersion: 1\n';
    const result = await validateSuite(bank([task]), { builtin: true });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('canary'))).toBe(true);
  });

  it('fails when docker is true without a checker runner', async () => {
    const tasks = [loadedTask('engineer/bugfix/d', { kind: 'command', run: 'true' })];
    const result = await validateSuite(bank(tasks), { builtin: false, docker: true });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('checker runner'))).toBe(true);
  });

  it('fails when task.yaml still contains TODO-checker', async () => {
    const task = loadedTask('engineer/bugfix/drafty', { kind: 'command', run: 'true' });
    task.taskYaml = `${EVAL_CANARY_LINE}\nchecker:\n  run: echo TODO-checker\n`;
    const result = await validateSuite(bank([task]), { builtin: false });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('TODO-checker'))).toBe(true);
  });

  it('does not fail a normal task for TODO-checker lint', async () => {
    const tasks = [loadedTask('engineer/bugfix/clean', { kind: 'command', run: 'true' })];
    const result = await validateSuite(bank(tasks), { builtin: false });
    expect(result.errors.some((e) => e.includes('TODO-checker'))).toBe(false);
  });

  it('treats checker.all with a non-rubric kind as executable', async () => {
    const tasks = [
      loadedTask('engineer/bugfix/m', {
        all: [
          { kind: 'rubric', run: '{}' },
          { kind: 'answer', run: '{}' },
        ],
      }),
    ];
    const result = await validateSuite(bank(tasks), { builtin: false });
    expect(result.errors.some((e) => e.includes('rubricReason'))).toBe(false);
  });
});

describe('validateSuite checker layout (plan D6)', () => {
  async function taskDir(files: string[]): Promise<InMemoryStorage> {
    const storage = new InMemoryStorage();
    for (const rel of files) {
      const path = `/bank/tasks/t/${rel}`;
      await storage.mkdir(path.slice(0, path.lastIndexOf('/')));
      await storage.write(path, 'x');
    }
    return storage;
  }

  function task(checker: EvalTask['checker']): LoadedTask {
    const t = loadedTask('engineer/bugfix/t', checker);
    t.dir = '/bank/tasks/t';
    return t;
  }

  it('passes when every checker/<path> in the run line exists under the task-root checker/', async () => {
    const storage = await taskDir(['checker/run.sh', 'checker/lint.js', 'fixture/lib/a.js']);
    const result = await validateSuite(
      bank([task({ kind: 'command', run: 'node checker/lint.js && sh checker/run.sh' })]),
      { builtin: false, storage },
    );
    expect(result.errors).toEqual([]);
  });

  it('fails when the run line names a checker file the task-root checker/ lacks', async () => {
    const storage = await taskDir(['fixture/checker/run.sh', 'fixture/lib/a.js']);
    const result = await validateSuite(
      bank([task({ kind: 'command', run: 'sh checker/run.sh' })]),
      {
        builtin: false,
        storage,
      },
    );
    expect(result.errors.some((e) => e.includes('references checker/run.sh'))).toBe(true);
  });

  it('flags a command-checker task whose fixture/ ships a checker/ directory', async () => {
    const storage = await taskDir(['checker/run.sh', 'fixture/checker/run.sh']);
    const result = await validateSuite(
      bank([task({ kind: 'command', run: 'sh checker/run.sh' })]),
      {
        builtin: false,
        storage,
      },
    );
    expect(result.errors.some((e) => e.includes('fixture/checker/ is visible'))).toBe(true);
  });

  it('checks command checkers nested under checker.all', async () => {
    const storage = await taskDir(['fixture/lib/a.js']);
    const result = await validateSuite(
      bank([
        task({
          all: [
            { kind: 'answer', run: '{}' },
            { kind: 'command', run: 'python3 checker/grade.py' },
          ],
        }),
      ]),
      { builtin: false, storage },
    );
    expect(result.errors.some((e) => e.includes('references checker/grade.py'))).toBe(true);
  });

  it('ignores a checker/ path that is not a bare token, and skips the lint without storage', async () => {
    const storage = await taskDir(['fixture/lib/a.js']);
    const nonToken = await validateSuite(
      bank([task({ kind: 'command', run: 'test -f /workspace/checker/out.txt' })]),
      { builtin: false, storage },
    );
    expect(nonToken.errors).toEqual([]);
    const noStorage = await validateSuite(
      bank([task({ kind: 'command', run: 'sh checker/run.sh' })]),
      {
        builtin: false,
      },
    );
    expect(noStorage.errors).toEqual([]);
  });
});

describe('gateInfraSummary (D20, ruling R13)', () => {
  function results(graded: number, infra: number, skipped = 0): TaskGateResult[] {
    const out: TaskGateResult[] = [];
    for (let i = 0; i < graded; i++) {
      const isInfra = i < infra;
      out.push({
        taskId: `g${i}`,
        fixture: isInfra ? 'infra' : 'fail',
        solution: 'pass',
        ok: !isInfra,
      });
    }
    for (let i = 0; i < skipped; i++) {
      out.push({ taskId: `s${i}`, fixture: 'skipped', solution: 'skipped', ok: true });
    }
    return out;
  }

  it('reuses the run-level 5% constant', () => {
    expect(INFRA_INVALID_RATE).toBe(0.05);
  });

  it('is valid at or below the rate and invalid above it', () => {
    expect(gateInfraSummary(results(100, 1))).toEqual({ graded: 100, infra: 1, invalid: false });
    expect(gateInfraSummary(results(100, 5)).invalid).toBe(false);
    expect(gateInfraSummary(results(100, 6)).invalid).toBe(true);
    expect(gateInfraSummary(results(100, 10)).invalid).toBe(true);
  });

  it('leaves skipped (not workspace-graded) tasks out of the denominator', () => {
    expect(gateInfraSummary(results(10, 1, 90))).toEqual({ graded: 10, infra: 1, invalid: true });
  });

  it('is valid when nothing was graded', () => {
    expect(gateInfraSummary(results(0, 0, 5))).toEqual({ graded: 0, infra: 0, invalid: false });
  });
});
