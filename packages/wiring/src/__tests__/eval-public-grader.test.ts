// `swebenchBatchGrader` (plan 02b D9/D10): the one place an eval sandbox call
// mounts the Docker socket, the grading dir's lifetime and the report path.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type { CheckerResult, LoadedTask, PendingGrade } from '@ethosagent/eval-harness';
import type { RunOptions } from '@ethosagent/sandbox-docker';
import { FsStorage } from '@ethosagent/storage-fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DOCKER_SOCKET, harnessTimeoutMs, swebenchBatchGrader } from '../eval-public-grader';

const HARNESS = `ethosagent/eval-swebench-harness@sha256:${'1'.repeat(64)}`;
const RUN_ID = 'run-7';
const MODEL = 'org/model-x';

let root: string;
let runDir: string;
let datasetPath: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'eval-public-grader-'));
  runDir = join(root, 'evals', 'homes', RUN_ID);
  mkdirSync(runDir, { recursive: true });
  datasetPath = join(root, 'cache', 'harness-dataset.json');
  mkdirSync(join(root, 'cache'), { recursive: true });
  writeFileSync(datasetPath, '[{"instance_id":"proj__proj-1"}]');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function item(instanceId: string, attemptId: string, patch: string): PendingGrade {
  const task = {
    manifest: { id: `engineer/swebench/${instanceId}` },
    split: 'heldout',
  } as unknown as LoadedTask;
  return {
    task,
    artefact: patch,
    row: { attemptId, graderCostUsd: 0 } as unknown as PendingGrade['row'],
  };
}

type Call = { image: string; cmd: string[]; opts: RunOptions };

/** A harness stand-in: records the call and writes `report` where the harness would. */
function fakeSandbox(
  report: (cmd: string[], opts: RunOptions) => { name: string; body: object } | null,
) {
  const calls: Call[] = [];
  const seen: { dataset?: string; predictions?: string }[] = [];
  const sandbox = {
    run: async (image: string, cmd: string[], opts: RunOptions = {}) => {
      calls.push({ image, cmd, opts });
      const dir = opts.workdir ?? '';
      const arg = (flag: string) => cmd[cmd.indexOf(flag) + 1] ?? '';
      seen.push({
        dataset: readFileSync(arg('--dataset_name'), 'utf8'),
        predictions: readFileSync(arg('--predictions_path'), 'utf8'),
      });
      const r = report(cmd, opts);
      if (r) writeFileSync(join(dir, r.name), JSON.stringify(r.body));
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  };
  return { calls, seen, sandbox };
}

/** `docker ps`/`rm -f` stand-in: lists `running` (filtered like Docker's substring match). */
function fakeContainers(running: string[] = []) {
  const listed: string[] = [];
  const removed: string[] = [];
  return {
    listed,
    removed,
    containers: {
      listContainerNames: async (filter: string) => {
        listed.push(filter);
        const names = running.filter((n) => n.includes(filter));
        return { exitCode: 0, stdout: names.join('\n'), stderr: '' };
      },
      removeContainer: async (name: string) => {
        removed.push(name);
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    },
  };
}

function grader(
  sandbox: ReturnType<typeof fakeSandbox>['sandbox'],
  over: { workers?: number; containers?: ReturnType<typeof fakeContainers>['containers'] } = {},
) {
  return swebenchBatchGrader({
    sandbox,
    containers: over.containers ?? fakeContainers().containers,
    storage: new FsStorage(),
    runDir,
    runId: RUN_ID,
    model: MODEL,
    graderWorkers: over.workers ?? 4,
    harnessImage: HARNESS,
    harnessDatasetPath: datasetPath,
  });
}

const reportFor = (cmd: string[]) => ({
  name: `org__model-x.${cmd[cmd.indexOf('--run_id') + 1]}.json`,
  body: { resolved_ids: ['proj__proj-1'], unresolved_ids: ['proj__proj-2'] },
});

describe('swebenchBatchGrader', () => {
  it('collects against the task’s base commit in its instance image', async () => {
    const runs: Array<{ image: string; env: string[] }> = [];
    const sandbox = {
      run: async (image: string, _cmd: string[], opts: RunOptions = {}) => {
        runs.push({ image, env: opts.env ?? [] });
        return { exitCode: 0, stdout: 'PATCH', stderr: '' };
      },
    };
    const image = `swebench/sweb.eval.x86_64.proj_1776_proj-1@sha256:${'2'.repeat(64)}`;
    const task = {
      manifest: { id: 'engineer/swebench/proj__proj-1', env: { image } },
      publicMeta: { baseCommit: 'c'.repeat(40) },
    } as unknown as LoadedTask;
    const got = await grader(sandbox).collect(task, '/h/ws', new AbortController().signal);
    expect(got).toEqual({ artefact: 'PATCH' });
    expect(runs[0]?.image).toBe(image);
    expect(runs[0]?.env).toContain(`ETHOS_BASE_REV=${'c'.repeat(40)}`);
  });

  it('runs the pinned harness with the Docker socket, requireDigest and the grading dir', async () => {
    const f = fakeSandbox(reportFor);
    const got = await grader(f.sandbox, { workers: 2 }).grade(
      [item('proj__proj-1', 'a1', 'P1'), item('proj__proj-2', 'a2', 'P2')],
      new AbortController().signal,
    );
    expect([...got].map(([id, r]: [string, CheckerResult]) => [id, r.pass, r.infra])).toEqual([
      ['a1', true, false],
      ['a2', false, false],
    ]);
    expect(f.calls).toHaveLength(1);
    const call = f.calls[0] as Call;
    const gradingDir = join(runDir, 'grading');
    expect(call.image).toBe(HARNESS);
    expect(call.opts).toMatchObject({
      requireDigest: true,
      networkMode: 'bridge',
      memoryMb: 4096,
      workdir: gradingDir,
      timeoutMs: harnessTimeoutMs(2, 2),
      mounts: [
        { hostPath: DOCKER_SOCKET, containerPath: DOCKER_SOCKET, mode: 'rw' },
        { hostPath: gradingDir, containerPath: gradingDir, mode: 'rw' },
      ],
    });
    expect(DOCKER_SOCKET).toBe('/var/run/docker.sock');
    const arg = (flag: string) => call.cmd[call.cmd.indexOf(flag) + 1];
    expect(call.cmd[0]).toBe('python');
    expect(arg('--max_workers')).toBe('2');
    expect(arg('--run_id')).toBe(RUN_ID);
    expect(arg('--dataset_name')).toBe(join(gradingDir, 'harness-dataset.json'));
    expect(f.seen[0]?.dataset).toBe('[{"instance_id":"proj__proj-1"}]');
    expect(f.seen[0]?.predictions).toContain('"model_patch":"P1"');
    expect(f.seen[0]?.predictions).toContain(`"model_name_or_path":"${MODEL}"`);
    // D10: removed on success too, --keep-homes or not.
    expect(existsSync(gradingDir)).toBe(false);
  });

  it('reports the batch size when grading starts', async () => {
    const f = fakeSandbox(reportFor);
    const sizes: number[] = [];
    const g = swebenchBatchGrader({
      sandbox: f.sandbox,
      containers: fakeContainers().containers,
      storage: new FsStorage(),
      runDir,
      runId: RUN_ID,
      model: MODEL,
      graderWorkers: 2,
      harnessImage: HARNESS,
      harnessDatasetPath: datasetPath,
      onGrading: (n) => sizes.push(n),
    });
    await g.grade(
      [item('proj__proj-1', 'a1', 'P1'), item('proj__proj-2', 'a2', 'P2')],
      new AbortController().signal,
    );
    expect(sizes).toEqual([2]);
  });

  it('reads the report from <model with / → __>.<runId>.json', async () => {
    const f = fakeSandbox(() => ({
      name: `org/model-x.${RUN_ID}.json`.replace('/', '-'),
      body: {},
    }));
    const got = await grader(f.sandbox).grade(
      [item('proj__proj-1', 'a1', 'P1')],
      new AbortController().signal,
    );
    expect(got.get('a1')).toMatchObject({ infra: true });
  });

  it('removes the grading dir when the harness throws', async () => {
    const sandbox = {
      run: async () => {
        throw new Error('Docker command timed out');
      },
    };
    const got = await grader(sandbox).grade(
      [item('proj__proj-1', 'a1', 'P1')],
      new AbortController().signal,
    );
    expect(got.get('a1')).toMatchObject({
      infra: true,
      detail: expect.stringContaining('timed out'),
    });
    expect(existsSync(join(runDir, 'grading'))).toBe(false);
  });

  it('removes the grading dir when grading itself throws', async () => {
    rmSync(datasetPath);
    const f = fakeSandbox(reportFor);
    await expect(
      grader(f.sandbox).grade([item('proj__proj-1', 'a1', 'P1')], new AbortController().signal),
    ).rejects.toThrow(/harness dataset/);
    expect(f.calls).toHaveLength(0);
    expect(existsSync(join(runDir, 'grading'))).toBe(false);
  });

  it('grades two attempts of one instance in separate harness runs', async () => {
    const f = fakeSandbox(reportFor);
    const got = await grader(f.sandbox).grade(
      [item('proj__proj-1', 'a1', 'P1'), item('proj__proj-1', 'a2', 'P2')],
      new AbortController().signal,
    );
    expect(f.calls.map((c) => c.cmd[c.cmd.indexOf('--run_id') + 1])).toEqual([
      RUN_ID,
      `${RUN_ID}-2`,
    ]);
    expect(got.get('a1')?.pass).toBe(true);
    expect(got.get('a2')?.pass).toBe(true);
  });

  it('removes the wave’s sibling containers after a harness timeout, and only those', async () => {
    const c = fakeContainers([
      `sweb.eval.proj__proj-1.${RUN_ID}`,
      `sweb.eval.proj__proj-2.${RUN_ID}`,
      `sweb.eval.proj__proj-1.${RUN_ID}-2`,
      `sweb.eval.proj__proj-1.${RUN_ID}-r1`,
      `ethos-sandbox-${RUN_ID}`,
    ]);
    const sandbox = {
      run: async () => {
        throw new Error('Docker command timed out');
      },
    };
    await grader(sandbox, { containers: c.containers }).grade(
      [item('proj__proj-1', 'a1', 'P1')],
      new AbortController().signal,
    );
    expect(c.listed).toEqual([RUN_ID]);
    expect(c.removed).toEqual([
      `sweb.eval.proj__proj-1.${RUN_ID}`,
      `sweb.eval.proj__proj-2.${RUN_ID}`,
    ]);
  });

  it('sweeps after every wave, success included', async () => {
    const c = fakeContainers();
    await grader(fakeSandbox(reportFor).sandbox, { containers: c.containers }).grade(
      [item('proj__proj-1', 'a1', 'P1'), item('proj__proj-1', 'a2', 'P2')],
      new AbortController().signal,
    );
    expect(c.listed).toEqual([RUN_ID, `${RUN_ID}-2`]);
  });

  it('tries every sibling when an rm fails, and reports the failures once', async () => {
    const names = ['a', 'b', 'c'].map((p) => `sweb.eval.${p}__${p}-1.${RUN_ID}`);
    const attempted: string[] = [];
    const errors: unknown[] = [];
    await swebenchBatchGrader({
      sandbox: fakeSandbox(reportFor).sandbox,
      containers: {
        listContainerNames: async () => ({ exitCode: 0, stdout: names.join('\n'), stderr: '' }),
        removeContainer: async (name: string) => {
          attempted.push(name);
          if (name === names[0]) return { exitCode: 1, stdout: '', stderr: 'busy' };
          if (name === names[1]) throw new Error('docker gone');
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      },
      storage: new FsStorage(),
      runDir,
      runId: RUN_ID,
      model: MODEL,
      graderWorkers: 4,
      harnessImage: HARNESS,
      harnessDatasetPath: datasetPath,
      onError: (e) => errors.push(e),
    }).grade([item('proj__proj-1', 'a1', 'P1')], new AbortController().signal);
    expect(attempted).toEqual(names);
    expect(errors).toHaveLength(1);
    const message = errors[0] instanceof Error ? errors[0].message : '';
    expect(message).toContain(`${names[0]} exited 1`);
    expect(message).toContain(`${names[1]}: docker gone`);
    expect(message).not.toContain(names[2] as string);
  });

  it('gives a re-grade its own harness run id and report path', async () => {
    const f = fakeSandbox(reportFor);
    const g = grader(f.sandbox);
    const signal = new AbortController().signal;
    await g.grade([item('proj__proj-1', 'a1', 'P1')], signal);
    const regraded = await g.grade([item('proj__proj-1', 'a1', 'P1')], signal);
    expect(f.calls.map((c) => c.cmd[c.cmd.indexOf('--run_id') + 1])).toEqual([
      RUN_ID,
      `${RUN_ID}-r1`,
    ]);
    // `reportFor` writes `<model>.<run id>.json`; a pass means the path followed the new id.
    expect(regraded.get('a1')?.pass).toBe(true);
  });

  it('times the harness at max(30 min, ceil(n / workers) × 15 min)', () => {
    expect(harnessTimeoutMs(1, 4)).toBe(30 * 60_000);
    expect(harnessTimeoutMs(9, 4)).toBe(45 * 60_000);
  });
});

/**
 * D9: the socket mount is built only in `swebenchBatchGrader`. Every other
 * eval sandbox call path (eval-harness, sandbox-docker's `buildRunArgs`, the
 * wiring eval modules) is scanned for the socket path and for a mount built
 * from `DOCKER_SOCKET`.
 */
describe('no other eval sandbox call path mounts the Docker socket', () => {
  const repo = join(import.meta.dirname, '..', '..', '..', '..');
  const sources = (dir: string, keep: (name: string) => boolean): string[] =>
    readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((p) => p.endsWith('.ts') && !p.includes('__tests__') && keep(p))
      .map((p) => join(dir, p));
  const files = [
    ...sources(join(repo, 'extensions', 'eval-harness', 'src'), () => true),
    ...sources(join(repo, 'extensions', 'sandbox-docker', 'src'), () => true),
    ...sources(join(repo, 'packages', 'wiring', 'src'), (p) => /^eval-[^/]*\.ts$/.test(p)),
  ];

  it('scans the eval call paths', () => {
    expect(files.some((f) => f.endsWith('eval-public-grader.ts'))).toBe(true);
    expect(files.some((f) => f.endsWith('suite-runner.ts'))).toBe(true);
    expect(files.length).toBeGreaterThan(20);
  });

  it('names /var/run/docker.sock only in eval-public-grader.ts', () => {
    const naming = files.filter((f) => readFileSync(f, 'utf8').includes('docker.sock'));
    expect(naming.map((f) => relative(repo, f))).toEqual([
      'packages/wiring/src/eval-public-grader.ts',
    ]);
  });

  /** Names `DOCKER_SOCKET` goes by in `text`: itself and any `import { DOCKER_SOCKET as X }`. */
  const socketNames = (text: string): string[] => [
    'DOCKER_SOCKET',
    ...[...text.matchAll(/\bDOCKER_SOCKET\s+as\s+(\w+)/g)].map((m) => m[1] ?? ''),
  ];
  const mountsSocket = (text: string): boolean =>
    socketNames(text).some((name) => new RegExp(`hostPath:\\s*${name}\\b`).test(text));

  it('catches a mount through an import alias', () => {
    expect(
      mountsSocket("import { DOCKER_SOCKET as S } from './x';\nconst m = { hostPath: S };"),
    ).toBe(true);
    expect(
      mountsSocket("import { DOCKER_SOCKET as S } from './x';\nconst m = { hostPath: T };"),
    ).toBe(false);
  });

  it('builds a mount from DOCKER_SOCKET (or an alias of it) only in eval-public-grader.ts', () => {
    const mounting = files.filter((f) => mountsSocket(readFileSync(f, 'utf8')));
    expect(mounting.map((f) => relative(repo, f))).toEqual([
      'packages/wiring/src/eval-public-grader.ts',
    ]);
  });
});
