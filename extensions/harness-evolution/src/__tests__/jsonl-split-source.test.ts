import { describe, expect, it } from 'vitest';
import {
  type EvalRunnerFactory,
  type EvalRunnerLike,
  JsonlSplitSource,
  type SourceTaskResult,
} from '../jsonl-split-source';
import { sha256Hex } from '../manifest';
import type { MaterializedVariant, VariantLoopFactory } from '../types';

const IDS = Array.from({ length: 20 }, (_, i) => `task${i}`);
const TASKS = IDS.map((id) => JSON.stringify({ id, prompt: `prompt ${id}` })).join('\n');
const EXPECTED = IDS.map((id) =>
  JSON.stringify({ id, expected: `answer ${id}`, ...(id === 'task3' ? { match: 'exact' } : {}) }),
).join('\n');

class FakeStorage {
  constructor(private readonly files: Record<string, string>) {}
  async read(path: string): Promise<string | null> {
    return this.files[path] ?? null;
  }
}

const VARIANT: MaterializedVariant = {
  variantId: 'v1',
  personalityId: 'sage',
  personalityDir: '/d/personalities/sage',
  shadows: [],
};

interface Harness {
  source: JsonlSplitSource<string>;
  factory: VariantLoopFactory<string>;
  runs: Array<{ loop: string; ids: string[]; concurrency: number; runOptions: unknown }>;
  disposed: string[];
  errors: unknown[];
}

function harness(
  over: {
    tasks?: string;
    expected?: string;
    /** Per-task result; default: pass with cost 0.1. */
    result?: (id: string) => Partial<SourceTaskResult>;
    throwOn?: string;
    /** Task ids the fake runner silently drops (never calls onTaskResult). */
    skip?: string[];
    redact?: (s: string) => string;
  } = {},
): Harness {
  const storage = new FakeStorage({
    '/e/tasks.jsonl': over.tasks ?? TASKS,
    '/e/expected.jsonl': over.expected ?? EXPECTED,
  });
  const runs: Harness['runs'] = [];
  const disposed: string[] = [];
  const errors: unknown[] = [];
  const createRunner: EvalRunnerFactory<string> = ({
    loop,
    runOptions,
    concurrency,
    onTaskResult,
  }): EvalRunnerLike => ({
    async run(tasks) {
      runs.push({ loop, ids: tasks.map((t) => t.id), concurrency, runOptions });
      if (over.throwOn === '*') throw new Error('runner died');
      for (const t of tasks) {
        if (over.skip?.includes(t.id)) continue;
        onTaskResult({
          taskId: t.id,
          score: 1,
          toolNames: ['read_file'],
          costUsd: 0.1,
          response: `got ${t.id}`,
          error: null,
          scorer: 'contains',
          ...over.result?.(t.id),
        });
      }
      return {};
    },
  });
  const source = new JsonlSplitSource<string>({
    storage,
    tasksPath: '/e/tasks.jsonl',
    expectedPath: '/e/expected.jsonl',
    personalityId: 'sage',
    createRunner,
    redact: over.redact ?? ((s) => s),
    onError: (e) => {
      errors.push(e);
    },
  });
  const factory: VariantLoopFactory<string> = async (v) => ({
    loop: `loop:${v.variantId}`,
    runOptions: { dryRun: true, dryRunMaxToolCalls: 8, temperature: 0 },
    dispose: async () => {
      disposed.push(v.variantId);
    },
  });
  return { source, factory, runs, disposed, errors };
}

async function suite(h: Harness) {
  const s = await h.source.resolve('sage');
  if (!s) throw new Error('no suite');
  return s;
}

describe('JsonlSplitSource', () => {
  it('split is deterministic and disjoint', async () => {
    const a = harness();
    const b = harness({ tasks: TASKS.split('\n').reverse().join('\n') });
    const sa = await suite(a);
    const train = (await a.source.tasks(sa, 'train')).map((t) => t.id);
    const held = (await a.source.tasks(sa, 'heldout')).map((t) => t.id);
    expect(train.length + held.length).toBe(20);
    expect(held.length).toBeGreaterThan(0);
    expect(train.length).toBeGreaterThan(0);
    expect(train.filter((id) => held.includes(id))).toEqual([]);
    expect((await a.source.tasks(sa, 'heldout')).every((t) => t.split === 'heldout')).toBe(true);
    // Same content in another file order gives the same split.
    const sb = await suite(b);
    expect(new Set((await b.source.tasks(sb, 'heldout')).map((t) => t.id))).toEqual(new Set(held));
  });

  it('adding tasks never moves an existing id across the split', async () => {
    const more = Array.from({ length: 30 }, (_, i) => `extra${i}`);
    const allIds = [...IDS, ...more];
    const mk = (ids: string[]) => ({
      tasks: ids.map((id) => JSON.stringify({ id, prompt: 'p' })).join('\n'),
      expected: ids.map((id) => JSON.stringify({ id, expected: 'e' })).join('\n'),
    });
    const a = harness(mk(IDS));
    const b = harness(mk(allIds));
    const sa = await suite(a);
    const sb = await suite(b);
    const heldA = new Set((await a.source.tasks(sa, 'heldout')).map((t) => t.id));
    const heldB = new Set((await b.source.tasks(sb, 'heldout')).map((t) => t.id));
    for (const id of IDS) expect(heldB.has(id)).toBe(heldA.has(id));
    // Removing tasks is the same property in reverse.
    const c = harness(mk(IDS.slice(0, 12)));
    const heldC = new Set((await c.source.tasks(await suite(c), 'heldout')).map((t) => t.id));
    for (const id of IDS.slice(0, 12)) expect(heldC.has(id)).toBe(heldA.has(id));
  });

  it('neither split is empty for n>=2', async () => {
    for (const ids of [
      ['a', 'b'],
      ['a', 'b', 'c'],
    ]) {
      const h = harness({
        tasks: ids.map((id) => JSON.stringify({ id, prompt: 'p' })).join('\n'),
        expected: ids.map((id) => JSON.stringify({ id, expected: 'e' })).join('\n'),
      });
      const s = await suite(h);
      expect((await h.source.tasks(s, 'train')).length).toBeGreaterThan(0);
      expect((await h.source.tasks(s, 'heldout')).length).toBeGreaterThan(0);
    }
  });

  it('refuses duplicate task ids', async () => {
    const tasks = [
      JSON.stringify({ id: 'a', prompt: 'p' }),
      JSON.stringify({ id: 'a', prompt: 'q' }),
    ].join('\n');
    const h = harness({ tasks, expected: JSON.stringify({ id: 'a', expected: 'x' }) });
    await expect(h.source.resolve('sage')).rejects.toThrow(/duplicate task id "a"/);
  });

  it('a task the runner drops makes the run stoppedBy error, not complete', async () => {
    const h = harness({ skip: ['task1', 'task2', 'task3', 'task4', 'task5', 'task6', 'task7'] });
    const s = await suite(h);
    const report = await h.source.run({
      suite: s,
      split: 'train',
      loopFactory: h.factory,
      variant: VARIANT,
      maxCostUsd: 100,
      concurrency: 20,
    });
    const total = (await h.source.tasks(s, 'train')).length;
    expect(report.scores.length).toBeLessThan(total);
    expect(report.stoppedBy).toBe('error');
    expect(h.errors.length).toBeGreaterThan(0);
  });

  it('error field: held-out gets a bare marker, train gets redacted clipped text', async () => {
    const h = harness({
      redact: (s) => s.replace(/sk-\w+/g, '[redacted]'),
      result: () => ({ score: 0, error: `boom sk-abc123 ${'e'.repeat(2000)}` }),
    });
    const s = await suite(h);
    const base = {
      suite: s,
      loopFactory: h.factory,
      variant: VARIANT,
      maxCostUsd: 100,
      concurrency: 4,
    };
    const train = await h.source.run({ ...base, split: 'train' });
    const err = train.scores[0]?.error ?? '';
    expect(err).toContain('[redacted]');
    expect(err).not.toContain('sk-abc123');
    expect(err.length).toBeLessThan(1100);
    const held = await h.source.run({ ...base, split: 'heldout' });
    for (const sc of held.scores) expect(sc.error).toBe('error');
  });

  it('version = sha256 of both files', async () => {
    const a = await suite(harness());
    expect(a.version).toBe(sha256Hex(`${sha256Hex(TASKS)}:${sha256Hex(EXPECTED)}:0.3`));
    const changed = await suite(harness({ expected: `${EXPECTED}\n` }));
    expect(changed.version).not.toBe(a.version);
    expect(a.personalityId).toBe('sage');
  });

  it('resolve returns null for another personality or an empty suite', async () => {
    const h = harness();
    expect(await h.source.resolve('other')).toBeNull();
    expect(await harness({ tasks: '' }).source.resolve('sage')).toBeNull();
  });

  it('skips tasks without an expected record and tasks of other personalities', async () => {
    const tasks = [
      JSON.stringify({ id: 'a', prompt: 'p' }),
      JSON.stringify({ id: 'b', prompt: 'p', personalityId: 'other' }),
      JSON.stringify({ id: 'c', prompt: 'p' }),
    ].join('\n');
    const expected = [
      JSON.stringify({ id: 'a', expected: 'x' }),
      JSON.stringify({ id: 'b', expected: 'x' }),
    ].join('\n');
    const h = harness({ tasks, expected });
    const s = await suite(h);
    const all = [...(await h.source.tasks(s, 'train')), ...(await h.source.tasks(s, 'heldout'))];
    expect(all.map((t) => t.id)).toEqual(['a']);
  });

  it('run uses the runner with runOptions and the variant loop, returns an EvalSuiteRunReport', async () => {
    const h = harness();
    const s = await suite(h);
    const report = await h.source.run({
      suite: s,
      split: 'train',
      loopFactory: h.factory,
      variant: VARIANT,
      maxCostUsd: 100,
      concurrency: 3,
    });
    expect(report.split).toBe('train');
    expect(report.suite).toEqual(s);
    expect(report.stoppedBy).toBe('complete');
    const trainIds = (await h.source.tasks(s, 'train')).map((t) => t.id);
    expect(report.scores.map((x) => x.taskId).sort()).toEqual([...trainIds].sort());
    expect(report.totalCostUsd).toBeCloseTo(trainIds.length * 0.1);
    expect(h.runs.every((r) => r.loop === 'loop:v1')).toBe(true);
    expect(h.runs[0]?.runOptions).toEqual({ dryRun: true, dryRunMaxToolCalls: 8, temperature: 0 });
    expect(h.runs.every((r) => r.concurrency === 3)).toBe(true);
    expect(h.disposed).toEqual(['v1']);
    expect(report.scores[0]?.toolCalls).toEqual(['read_file']);
  });

  it('verified=false, method=<scorer>', async () => {
    const h = harness();
    const s = await suite(h);
    const report = await h.source.run({
      suite: s,
      split: 'train',
      taskIds: ['task3', 'task4'].filter(Boolean),
      loopFactory: h.factory,
      variant: VARIANT,
      maxCostUsd: 100,
      concurrency: 2,
    });
    const train = new Set((await h.source.tasks(s, 'train')).map((t) => t.id));
    expect(report.scores.length).toBe(['task3', 'task4'].filter((id) => train.has(id)).length);
    for (const sc of report.scores) {
      expect(sc.verified).toBe(false);
      expect(sc.method).toBe('contains');
      expect(sc.flags).toEqual([]);
    }
  });

  it('feedback = expected-vs-got line for train, null for heldout', async () => {
    const h = harness({
      redact: (s) => s.replace(/answer/g, 'A'),
      result: (id) => ({ score: 0, response: `wrong ${id} ${'z'.repeat(2000)}` }),
    });
    const s = await suite(h);
    const base = {
      suite: s,
      loopFactory: h.factory,
      variant: VARIANT,
      maxCostUsd: 100,
      concurrency: 4,
    };
    const train = await h.source.run({ ...base, split: 'train' });
    const first = train.scores[0];
    expect(first?.feedback).toMatch(/^expected: "A task\d+"; got: "wrong task\d+ z+/);
    expect(first?.feedback?.length ?? 0).toBeLessThan(600);
    expect(first?.passed).toBe(false);
    expect(first?.response.length).toBeLessThanOrEqual(1100);

    const held = await h.source.run({ ...base, split: 'heldout' });
    expect(held.scores.length).toBe((await h.source.tasks(s, 'heldout')).length);
    expect(held.scores.length).toBeGreaterThan(0);
    for (const sc of held.scores) {
      expect(sc.feedback).toBeNull();
      expect(sc.response).toBe('');
    }
  });

  it('a runner error is recorded and stops the run with stoppedBy error', async () => {
    const h = harness({ throwOn: '*' });
    const s = await suite(h);
    const report = await h.source.run({
      suite: s,
      split: 'train',
      loopFactory: h.factory,
      variant: VARIANT,
      maxCostUsd: 100,
      concurrency: 20,
    });
    expect(report.stoppedBy).toBe('error');
    expect(h.disposed).toEqual(['v1']);
  });

  it('respects maxCostUsd: stoppedBy budget, remaining tasks not run', async () => {
    const h = harness();
    const s = await suite(h);
    const report = await h.source.run({
      suite: s,
      split: 'train',
      loopFactory: h.factory,
      variant: VARIANT,
      maxCostUsd: 0.35,
      concurrency: 2,
    });
    const total = (await h.source.tasks(s, 'train')).length;
    expect(report.stoppedBy).toBe('budget');
    // Chunks of 2 at $0.10 per task: stops once spend reaches the cap after the 2nd chunk.
    expect(report.scores.length).toBe(4);
    expect(report.scores.length).toBeLessThan(total);
    expect(report.totalCostUsd).toBeCloseTo(0.4);
  });

  it('an aborted signal stops before the next chunk', async () => {
    const h = harness();
    const s = await suite(h);
    const ac = new AbortController();
    ac.abort();
    const report = await h.source.run({
      suite: s,
      split: 'train',
      loopFactory: h.factory,
      variant: VARIANT,
      maxCostUsd: 100,
      concurrency: 2,
      signal: ac.signal,
    });
    expect(report.stoppedBy).toBe('error');
    expect(report.scores).toEqual([]);
  });

  it('ids from the other split are never run', async () => {
    const h = harness();
    const s = await suite(h);
    const held = (await h.source.tasks(s, 'heldout')).map((t) => t.id);
    const report = await h.source.run({
      suite: s,
      split: 'train',
      taskIds: held,
      loopFactory: h.factory,
      variant: VARIANT,
      maxCostUsd: 100,
      concurrency: 2,
    });
    expect(report.scores).toEqual([]);
    expect(h.runs).toEqual([]);
  });
});
