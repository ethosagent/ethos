// `ethos eval desktop` (plan 08 Task 8.3/8.5): argument parsing and the command core, driven by a
// fake rig (no Docker, no model). The committed suite is loaded in eval-desktop-suite.test.ts.
import {
  type DesktopTask,
  type DesktopTaskResult,
  parseDesktopTask,
} from '@ethosagent/eval-harness';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import { EthosError } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { type DesktopEvalRig, parseDesktopEvalArgs, runDesktopEvalCommand } from '../eval-desktop';

const taskJson = (id: string, tags: string[] = ['text']) =>
  JSON.stringify({
    id,
    instruction: 'do it',
    variant: 'base',
    network: 'none',
    verifier: [{ type: 'file_exists', path: 'Outbox/a' }],
    tags,
  });

async function seed(ids: string[]) {
  const storage = new InMemoryStorage();
  await storage.mkdir('/evals/tasks');
  for (const id of ids) await storage.write(`/evals/tasks/${id}.json`, taskJson(id));
  return storage;
}

function fakeRig(pass: (t: DesktopTask) => boolean) {
  const ran: string[] = [];
  const closed = { n: 0 };
  const rig: DesktopEvalRig = {
    runner: {
      async runTask(task) {
        ran.push(task.id);
        const ok = pass(task);
        const res: DesktopTaskResult = {
          metrics: {
            id: task.id,
            group: task.tags[0] ?? 'ungrouped',
            success: ok,
            steps: 7,
            tokensIn: 100,
            tokensOut: 10,
            costUsd: 0.01,
            approvalsAsked: 0,
            takeovers: 0,
            guarded: false,
            wallS: 3,
          },
          verifiers: [{ type: 'file_exists', pass: ok, evidence: ok ? 'there' : 'missing' }],
          reply: '',
        };
        return res;
      },
    },
    async close() {
      closed.n += 1;
    },
  };
  return { rig, ran, closed };
}

describe('parseDesktopEvalArgs', () => {
  it('defaults to the committed suite, concurrency 2 and text output', () => {
    expect(parseDesktopEvalArgs([])).toMatchObject({
      tasksDir: 'evals/desktop/tasks',
      concurrency: 2,
      json: false,
    });
  });

  it('reads --tasks, --concurrency, --json, --image, --personality and --only', () => {
    const o = parseDesktopEvalArgs([
      '--tasks',
      'x/tasks',
      '--concurrency',
      '3',
      '--json',
      '--image',
      'r/i@sha256:abc',
      '--personality',
      'operator',
      '--only',
      'a,b',
    ]);
    expect(o).toMatchObject({
      tasksDir: 'x/tasks',
      concurrency: 3,
      json: true,
      image: 'r/i@sha256:abc',
      personality: 'operator',
      only: ['a', 'b'],
    });
  });

  it('refuses a non-positive concurrency and a flag without a value with EthosError', () => {
    for (const args of [['--concurrency', '0'], ['--concurrency', 'x'], ['--tasks']]) {
      expect(() => parseDesktopEvalArgs(args), args.join(' ')).toThrow(EthosError);
    }
  });
});

describe('runDesktopEvalCommand', () => {
  const base = (
    storage: InMemoryStorage,
    over: Partial<Parameters<typeof runDesktopEvalCommand>[0]> = {},
  ) => ({
    options: {
      tasksDir: '/evals/tasks',
      concurrency: 2,
      json: false,
      only: undefined,
      image: undefined,
      personality: undefined,
    },
    storage,
    outputPath: '/out/desktop.metrics.jsonl',
    ...over,
  });

  it('runs every task, writes one metrics row per task, prints the report and exits 0 when all pass', async () => {
    const storage = await seed(['a', 'b', 'c']);
    await storage.mkdir('/out');
    const { rig, ran, closed } = fakeRig(() => true);
    const lines: string[] = [];
    const docs: unknown[] = [];
    const res = await runDesktopEvalCommand({
      ...base(storage),
      makeRig: async () => rig,
      out: { say: (l) => lines.push(l), json: (d) => docs.push(d) },
    });
    expect(res.exitCode).toBe(0);
    expect(ran.sort()).toEqual(['a', 'b', 'c']);
    expect(closed.n).toBe(1);
    expect(lines.join('\n')).toContain('3/3 passed');
    expect(docs).toEqual([]);
    const rows = ((await storage.read('/out/desktop.metrics.jsonl')) ?? '').trim().split('\n');
    expect(rows).toHaveLength(3);
    expect(JSON.parse(rows[0] ?? '')).toMatchObject({ id: 'a', success: true });
  });

  it('exits 1 and lists the failed verifier when a task fails', async () => {
    const storage = await seed(['a', 'b']);
    await storage.mkdir('/out');
    const { rig } = fakeRig((t) => t.id === 'a');
    const lines: string[] = [];
    const res = await runDesktopEvalCommand({
      ...base(storage),
      makeRig: async () => rig,
      out: { say: (l) => lines.push(l), json: () => undefined },
    });
    expect(res.exitCode).toBe(1);
    expect(lines.join('\n')).toContain('b: file_exists: missing');
  });

  it('--json emits one document and keeps the report out of the progress lines', async () => {
    const storage = await seed(['a']);
    await storage.mkdir('/out');
    const { rig } = fakeRig(() => true);
    const lines: string[] = [];
    const docs: Array<Record<string, unknown>> = [];
    await runDesktopEvalCommand({
      ...base(storage, {
        options: {
          tasksDir: '/evals/tasks',
          concurrency: 1,
          json: true,
          only: undefined,
          image: undefined,
          personality: undefined,
        },
      }),
      makeRig: async () => rig,
      out: { say: (l) => lines.push(l), json: (d) => docs.push(d as Record<string, unknown>) },
    });
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({
      ok: true,
      mode: 'desktop',
      tasks: 1,
      passed: 1,
      failed: 0,
      successRate: 1,
      output: '/out/desktop.metrics.jsonl',
    });
    expect(docs[0]?.groups).toEqual([expect.objectContaining({ group: 'text', tasks: 1 })]);
    // Progress goes through `say` (stderr under --json); the report is only in the document.
    expect(lines.join('\n')).not.toContain('passed');
  });

  it('--only runs just the named tasks and refuses an unknown name before starting any container', async () => {
    const storage = await seed(['a', 'b', 'c']);
    await storage.mkdir('/out');
    const { rig, ran } = fakeRig(() => true);
    const out = { say: () => undefined, json: () => undefined };
    await runDesktopEvalCommand({
      ...base(storage, {
        options: {
          tasksDir: '/evals/tasks',
          concurrency: 2,
          json: false,
          only: ['b'],
          image: undefined,
          personality: undefined,
        },
      }),
      makeRig: async () => rig,
      out,
    });
    expect(ran).toEqual(['b']);
    let made = 0;
    await expect(
      runDesktopEvalCommand({
        ...base(storage, {
          options: {
            tasksDir: '/evals/tasks',
            concurrency: 2,
            json: false,
            only: ['zzz'],
            image: undefined,
            personality: undefined,
          },
        }),
        makeRig: async () => {
          made += 1;
          return rig;
        },
        out,
      }),
    ).rejects.toBeInstanceOf(EthosError);
    expect(made).toBe(0);
  });

  it('an invalid task file is an EthosError naming the file, and no rig is built', async () => {
    const storage = await seed(['a']);
    await storage.write('/evals/tasks/bad.json', '{"id":"bad","verifier":[{"type":"llm_judge"}]}');
    let made = 0;
    await expect(
      runDesktopEvalCommand({
        ...base(storage),
        makeRig: async () => {
          made += 1;
          return fakeRig(() => true).rig;
        },
        out: { say: () => undefined, json: () => undefined },
      }),
    ).rejects.toThrow(/bad\.json/);
    expect(made).toBe(0);
  });

  it('closes the rig even when a run throws', async () => {
    const storage = await seed(['a']);
    await storage.mkdir('/out');
    const closed = { n: 0 };
    await runDesktopEvalCommand({
      ...base(storage),
      makeRig: async () => ({
        runner: {
          async runTask() {
            throw new Error('docker vanished');
          },
        },
        async close() {
          closed.n += 1;
        },
      }),
      out: { say: () => undefined, json: () => undefined },
    });
    expect(closed.n).toBe(1);
  });

  it('keeps parseDesktopTask honest: the helper task json parses', () => {
    expect(parseDesktopTask(JSON.parse(taskJson('x'))).ok).toBe(true);
  });
});
