import type { RunOptions } from '@ethosagent/sandbox-docker';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import { describe, expect, it } from 'vitest';
import { guardedCheckerArgv } from '../checkers/sandbox-run';
import type { LoadedBank, LoadedTask } from '../suite/loader';
import type { EvalTask } from '../suite/schema';
import { EVAL_CANARY_LINE, validateSuite } from '../suite/validate';
import { createRunnerBackedCheckerRunner } from '../suite/validity-runner';

const DIGEST =
  'ghcr.io/ethos/eval@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
const PLACEHOLDER =
  'ghcr.io/ethos/eval@sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';

interface RecordedRun {
  image: string;
  cmd: string[];
  opts: RunOptions;
  /** Workspace files (relative path → content) as seen when the container ran. */
  workspace: Record<string, string>;
  checker: string[];
}

async function snapshot(storage: InMemoryStorage, dir: string, prefix = ''): Promise<string[]> {
  if (!(await storage.exists(dir))) return [];
  const out: string[] = [];
  for (const entry of await storage.listEntries(dir)) {
    const rel = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDir) {
      out.push(...(await snapshot(storage, `${dir}/${entry.name}`, rel)));
    } else {
      out.push(rel);
    }
  }
  return out.sort();
}

/** A fake DockerSandbox: records each run and passes iff the workspace has `lib/answer.js`. */
function fakeSandbox(
  storage: InMemoryStorage,
  opts: { available?: boolean; stderr?: string } = {},
): {
  sandbox: {
    isAvailable(): boolean;
    run(
      image: string,
      cmd: string[],
      o?: RunOptions,
    ): Promise<{
      stdout: string;
      stderr: string;
      exitCode: number;
    }>;
  };
  runs: RecordedRun[];
} {
  const runs: RecordedRun[] = [];
  return {
    runs,
    sandbox: {
      isAvailable: () => opts.available ?? true,
      async run(image, cmd, o = {}) {
        const ws = o.mounts?.find((m) => m.containerPath === '/workspace')?.hostPath ?? '';
        const chk = o.mounts?.find((m) => m.containerPath === '/checker')?.hostPath ?? '';
        const workspace: Record<string, string> = {};
        for (const rel of await snapshot(storage, ws)) {
          workspace[rel] = (await storage.read(`${ws}/${rel}`)) ?? '';
        }
        runs.push({ image, cmd, opts: o, workspace, checker: await snapshot(storage, chk) });
        if (opts.stderr !== undefined) {
          return { stdout: '', stderr: opts.stderr, exitCode: 125 };
        }
        const solved = workspace['lib/answer.js'] !== undefined;
        return { stdout: '', stderr: solved ? '' : 'missing', exitCode: solved ? 0 : 1 };
      },
    },
  };
}

async function seedTask(storage: InMemoryStorage, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const path = `/bank/tasks/t/${rel}`;
    await storage.mkdir(path.slice(0, path.lastIndexOf('/')));
    await storage.write(path, content);
  }
}

function task(checker: EvalTask['checker'], image = DIGEST, hasSolution = true): LoadedTask {
  return {
    manifest: {
      schemaVersion: 1,
      id: 'engineer/bugfix/t',
      personality: 'engineer',
      category: 'bugfix',
      difficulty: 'easy',
      input: { prompt: 'work' },
      env: { image, network: 'none', memoryMb: 512, cpu: 1, timeoutSec: 60 },
      checker,
      budget: { maxCostUsd: 0.1, maxToolCalls: 5 },
      source: { kind: 'authored' },
    },
    dir: '/bank/tasks/t',
    split: 'train',
    hasChecker: true,
    hasSolution,
    taskYaml: `${EVAL_CANARY_LINE}\n`,
  };
}

const COMMAND = { kind: 'command' as const, run: 'sh checker/run.sh', timeoutSec: 30 };

const TASK_FILES = {
  'fixture/README.md': 'fixture readme',
  'fixture/lib/util.js': 'original util',
  'solution/lib/util.js': 'fixed util',
  'solution/lib/answer.js': 'answer',
  'checker/run.sh': 'test -f lib/answer.js',
};

describe('createRunnerBackedCheckerRunner (D4 gate, plan B3)', () => {
  it('fixture mode grades a copy of the untouched fixture', async () => {
    const storage = new InMemoryStorage();
    await seedTask(storage, TASK_FILES);
    const { sandbox, runs } = fakeSandbox(storage);
    const runner = createRunnerBackedCheckerRunner({ storage, sandbox, tempRoot: '/tmp/gate' });

    const result = await runner.run(task(COMMAND), 'fixture');

    expect(result.pass).toBe(false);
    expect(result.infra ?? false).toBe(false);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.workspace).toEqual({
      'README.md': 'fixture readme',
      'lib/util.js': 'original util',
    });
    // The task dir is never the mount: the checker grades a copy.
    expect(runs[0]?.opts.mounts?.[0]?.hostPath.startsWith('/tmp/gate/')).toBe(true);
  });

  it('solution mode overlays solution/ onto the fixture copy (replace + add)', async () => {
    const storage = new InMemoryStorage();
    await seedTask(storage, TASK_FILES);
    const { sandbox, runs } = fakeSandbox(storage);
    const runner = createRunnerBackedCheckerRunner({ storage, sandbox, tempRoot: '/tmp/gate' });

    const result = await runner.run(task(COMMAND), 'solution');

    expect(result.pass).toBe(true);
    expect(runs[0]?.workspace).toEqual({
      'README.md': 'fixture readme',
      'lib/util.js': 'fixed util',
      'lib/answer.js': 'answer',
    });
  });

  it('runs the checker exactly as SuiteRunner does: ro mounts, rewritten command, none network, digest, ceilings', async () => {
    const storage = new InMemoryStorage();
    await seedTask(storage, TASK_FILES);
    const { sandbox, runs } = fakeSandbox(storage);
    const runner = createRunnerBackedCheckerRunner({ storage, sandbox, tempRoot: '/tmp/gate' });

    await runner.run(task(COMMAND), 'fixture');

    const run = runs[0];
    expect(run?.image).toBe(DIGEST);
    expect(run?.cmd).toEqual(guardedCheckerArgv(['sh', '-c', 'sh /checker/run.sh']));
    expect(run?.checker).toEqual(['run.sh']);
    expect(run?.opts.mounts?.map((m) => [m.containerPath, m.mode])).toEqual([
      ['/workspace', 'ro'],
      ['/checker', 'ro'],
    ]);
    expect(run?.opts.networkMode).toBe('none');
    expect(run?.opts.requireDigest).toBe(true);
    expect(run?.opts.workdir).toBe('/workspace');
    expect(run?.opts.memoryMb).toBe(1536);
    expect(run?.opts.cpu).toBe(3);
    expect(run?.opts.timeoutMs).toBe(30_000);
  });

  it('removes its temporary workspaces afterwards', async () => {
    const storage = new InMemoryStorage();
    await seedTask(storage, TASK_FILES);
    const { sandbox } = fakeSandbox(storage);
    const runner = createRunnerBackedCheckerRunner({ storage, sandbox, tempRoot: '/tmp/gate' });

    await runner.run(task(COMMAND), 'fixture');
    await runner.run(task(COMMAND), 'solution');

    expect(await snapshot(storage, '/tmp/gate')).toEqual([]);
    // The bank itself is untouched.
    expect(await snapshot(storage, '/bank/tasks/t')).toEqual(Object.keys(TASK_FILES).sort());
  });

  it('a daemon failure is infra, not a gate verdict', async () => {
    const storage = new InMemoryStorage();
    await seedTask(storage, TASK_FILES);
    const { sandbox } = fakeSandbox(storage, {
      stderr: 'Error response from daemon: manifest unknown',
    });
    const runner = createRunnerBackedCheckerRunner({ storage, sandbox, tempRoot: '/tmp/gate' });

    const result = await runner.run(task(COMMAND), 'solution');

    expect(result.infra).toBe(true);
    expect(result.pass).toBe(false);
  });

  it('the placeholder sha256:ffff… digest is infra without starting a container', async () => {
    const storage = new InMemoryStorage();
    await seedTask(storage, TASK_FILES);
    const { sandbox, runs } = fakeSandbox(storage);
    const runner = createRunnerBackedCheckerRunner({ storage, sandbox, tempRoot: '/tmp/gate' });

    const result = await runner.run(task(COMMAND, PLACEHOLDER), 'fixture');

    expect(result.infra).toBe(true);
    expect(result.detail).toMatch(/placeholder/);
    expect(runs).toHaveLength(0);
  });

  it('skips pure checkers (answer, tool, rubric): they are not workspace-graded', async () => {
    const storage = new InMemoryStorage();
    await seedTask(storage, TASK_FILES);
    const { sandbox, runs } = fakeSandbox(storage);
    const runner = createRunnerBackedCheckerRunner({ storage, sandbox, tempRoot: '/tmp/gate' });

    for (const kind of ['answer', 'tool', 'rubric'] as const) {
      const result = await runner.run(task({ kind, run: 'x' }), 'fixture');
      expect(result.skipped).toBe(true);
    }
    expect(runs).toHaveLength(0);
  });

  it('grades only the workspace leaves of a mixed checker.all', async () => {
    const storage = new InMemoryStorage();
    await seedTask(storage, TASK_FILES);
    const { sandbox, runs } = fakeSandbox(storage);
    const runner = createRunnerBackedCheckerRunner({ storage, sandbox, tempRoot: '/tmp/gate' });

    const result = await runner.run(
      task({ all: [{ kind: 'answer', run: '{"match":"exact","expected":"x"}' }, COMMAND] }),
      'solution',
    );

    expect(result.pass).toBe(true);
    expect(runs).toHaveLength(1);
  });

  it('skips solution mode for a task without solution/', async () => {
    const storage = new InMemoryStorage();
    await seedTask(storage, TASK_FILES);
    const { sandbox, runs } = fakeSandbox(storage);
    const runner = createRunnerBackedCheckerRunner({ storage, sandbox, tempRoot: '/tmp/gate' });

    const result = await runner.run(task(COMMAND, DIGEST, false), 'solution');

    expect(result.skipped).toBe(true);
    expect(runs).toHaveLength(0);
  });
});

describe('validateSuite docker gate with the runner-backed CheckerRunner', () => {
  function bankOf(tasks: LoadedTask[]): LoadedBank {
    return {
      suites: [
        {
          manifest: {
            id: 'engineer',
            personality: 'engineer',
            version: '1',
            categories: ['bugfix'],
            network: 'none',
            defaults: {
              timeoutSec: 60,
              image: DIGEST,
              budget: { maxCostUsd: 0.1, maxToolCalls: 5 },
            },
          },
          tasks,
        },
      ],
      errors: [],
    };
  }

  it('passes a sound task: fixture fails, solution passes', async () => {
    const storage = new InMemoryStorage();
    await seedTask(storage, TASK_FILES);
    const { sandbox } = fakeSandbox(storage);
    const checker = createRunnerBackedCheckerRunner({ storage, sandbox, tempRoot: '/tmp/gate' });

    const result = await validateSuite(bankOf([task(COMMAND)]), {
      builtin: false,
      docker: true,
      checker,
    });

    expect(result.errors).toEqual([]);
    expect(result.gate).toEqual([
      { taskId: 'engineer/bugfix/t', fixture: 'fail', solution: 'pass', ok: true },
    ]);
  });

  it('reports infra as its own line, never as trivially passable or broken checker', async () => {
    const storage = new InMemoryStorage();
    await seedTask(storage, TASK_FILES);
    const { sandbox } = fakeSandbox(storage);
    const checker = createRunnerBackedCheckerRunner({ storage, sandbox, tempRoot: '/tmp/gate' });

    const result = await validateSuite(bankOf([task(COMMAND, PLACEHOLDER)]), {
      builtin: false,
      docker: true,
      checker,
    });

    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(/^task engineer\/bugfix\/t: infra/);
    expect(result.errors.join('\n')).not.toMatch(/trivially passable|broken checker/);
    expect(result.gate?.[0]).toMatchObject({ fixture: 'infra', solution: 'infra', ok: false });
  });
});
