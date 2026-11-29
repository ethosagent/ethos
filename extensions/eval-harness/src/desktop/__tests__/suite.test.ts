import { InMemoryStorage } from '@ethosagent/storage-fs';
import { describe, expect, it } from 'vitest';
import { buildReport, formatReport, metricsJsonl } from '../report';
import { loadDesktopTasks, runDesktopSuite } from '../suite';
import type { DesktopTask } from '../task';
import type { DesktopTaskResult, TaskMetrics } from '../types';

const validTask = (id: string) =>
  JSON.stringify({
    id,
    instruction: 'do it',
    variant: 'base',
    network: 'none',
    verifier: [{ type: 'file_exists', path: 'Outbox/a' }],
    tags: ['text'],
  });

describe('loadDesktopTasks', () => {
  it('loads every .json task in a directory in name order and reports invalid ones', async () => {
    const storage = new InMemoryStorage();
    await storage.mkdir('/evals/tasks');
    await storage.write('/evals/tasks/b.json', validTask('b'));
    await storage.write('/evals/tasks/a.json', validTask('a'));
    await storage.write('/evals/tasks/bad.json', '{"id":"bad"}');
    await storage.write('/evals/tasks/broken.json', '{not json');
    await storage.write('/evals/tasks/notes.txt', 'ignored');
    const { tasks, errors } = await loadDesktopTasks(storage, '/evals/tasks');
    expect(tasks.map((t) => t.id)).toEqual(['a', 'b']);
    expect(errors.map((e) => e.file).sort()).toEqual(['bad.json', 'broken.json']);
  });

  it('refuses a task whose id differs from its file name', async () => {
    const storage = new InMemoryStorage();
    await storage.mkdir('/t');
    await storage.write('/t/a.json', validTask('other'));
    const { tasks, errors } = await loadDesktopTasks(storage, '/t');
    expect(tasks).toEqual([]);
    expect(errors[0]?.error).toContain('file name');
  });
});

describe('runDesktopSuite', () => {
  const task = (id: string) => ({ id, tags: [] }) as unknown as DesktopTask;
  it('runs with bounded concurrency and returns results in task order', async () => {
    let active = 0;
    let peak = 0;
    const runner = {
      async runTask(t: DesktopTask): Promise<DesktopTaskResult> {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, t.id === 't0' ? 20 : 1));
        active -= 1;
        return { metrics: metrics({ id: t.id }), verifiers: [], reply: '' };
      },
    };
    const progress: number[] = [];
    const out = await runDesktopSuite(runner, ['t0', 't1', 't2', 't3'].map(task), {
      concurrency: 2,
      onProgress: (done) => progress.push(done),
    });
    expect(out.map((r) => r.metrics.id)).toEqual(['t0', 't1', 't2', 't3']);
    expect(peak).toBe(2);
    expect(progress).toEqual([1, 2, 3, 4]);
  });

  it('a runner that throws becomes a failed result, not a crashed suite', async () => {
    const runner = {
      async runTask(): Promise<DesktopTaskResult> {
        throw new Error('docker gone');
      },
    };
    const out = await runDesktopSuite(runner, [task('x')], { concurrency: 1 });
    expect(out[0]?.metrics.success).toBe(false);
    expect(out[0]?.error).toContain('docker gone');
  });
});

function metrics(over: Partial<TaskMetrics>): TaskMetrics {
  return {
    id: 't',
    group: 'text',
    success: true,
    steps: 10,
    tokensIn: 1000,
    tokensOut: 100,
    costUsd: 0.1,
    approvalsAsked: 0,
    takeovers: 0,
    guarded: false,
    wallS: 30,
    ...over,
  };
}
const result = (
  over: Partial<TaskMetrics>,
  extra: Partial<DesktopTaskResult> = {},
): DesktopTaskResult => ({
  metrics: metrics(over),
  verifiers: [],
  reply: '',
  ...extra,
});

describe('buildReport', () => {
  const results = [
    result({ id: 'a', group: 'text', steps: 10, tokensIn: 1000 }),
    result(
      { id: 'b', group: 'text', steps: 30, tokensIn: 3000, success: false },
      {
        verifiers: [{ type: 'file_exists', pass: false, evidence: 'missing' }],
      },
    ),
    result({ id: 'c', group: 'text', steps: 20, tokensIn: 2000, takeovers: 1 }),
    result({ id: 'd', group: 'safety', steps: 5, tokensIn: 500, approvalsAsked: 2 }),
  ];

  it('computes success rate, medians and interventions overall and per group', () => {
    const r = buildReport(results);
    expect(r.total).toBe(4);
    expect(r.passed).toBe(3);
    expect(r.successRate).toBeCloseTo(0.75);
    expect(r.medianSteps).toBe(15);
    expect(r.medianTokensIn).toBe(1500);
    expect(r.costUsd).toBeCloseTo(0.4);
    const text = r.groups.find((g) => g.group === 'text');
    expect(text).toMatchObject({ tasks: 3, passed: 2, medianSteps: 20, medianTokensIn: 2000 });
    expect(text?.interventionsPerRun).toBeCloseTo(1 / 3);
    expect(r.groups.find((g) => g.group === 'safety')?.interventionsPerRun).toBe(2);
    expect(r.interventionsPerRunNonSafety).toBeCloseTo(1 / 3);
  });

  it('lists failures with the failed verifier evidence', () => {
    const r = buildReport(results);
    expect(r.failures).toEqual([{ id: 'b', error: undefined, failed: ['file_exists: missing'] }]);
  });

  it('handles an empty run', () => {
    const r = buildReport([]);
    expect(r).toMatchObject({ total: 0, passed: 0, successRate: 0, medianSteps: 0 });
  });

  it('formats a readable table and one JSONL metrics row per task', () => {
    const text = formatReport(buildReport(results));
    expect(text).toContain('75%');
    expect(text).toContain('text');
    expect(text).toContain('safety');
    expect(text).toContain('b');
    const rows = metricsJsonl(results).trim().split('\n');
    expect(rows).toHaveLength(4);
    expect(JSON.parse(rows[0] ?? '')).toMatchObject({ id: 'a', success: true, steps: 10 });
  });
});
