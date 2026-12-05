import {
  type AnalysisAlertRow,
  type AnalysisAttemptRow,
  type AnalysisRunRow,
  type AnalysisStore,
  type AnalysisTaskStatusRow,
  analyzeRun,
} from '../analyze';
import { type EvalFingerprint, fingerprintKey } from '../fingerprint';
import type { EvalSplit } from '../suite/split';
import type { AttemptOutcome } from '../suite-runner';

export const SUITE = 'demo';

export function fp(overrides: Partial<EvalFingerprint> = {}): EvalFingerprint {
  return {
    ethosVersion: '1.0.0',
    provider: 'anthropic',
    model: 'model-a',
    personalityId: 'engineer',
    personalityHash: 'p1',
    toolsetHash: 't1',
    suiteVersion: '1',
    taskSetHash: 'ts1',
    images: { img: 'sha256:aa' },
    temperature: null,
    seedPolicy: 'policy',
    ...overrides,
  };
}

export interface SuiteSpec {
  fp?: EvalFingerprint;
  status?: 'valid' | 'invalid';
  /** taskId → outcomes of its attempts. */
  tasks: Record<string, AttemptOutcome[]>;
  splits?: Record<string, EvalSplit>;
}

export interface FakeRun {
  row: AnalysisRunRow;
  order: number;
  verdicts: Map<string, { status: 'valid' | 'invalid'; key: string }>;
  attempts: AnalysisAttemptRow[];
}

export class FakeStore implements AnalysisStore {
  readonly runs: FakeRun[] = [];
  readonly statuses = new Map<string, AnalysisTaskStatusRow>();
  readonly statusWrites: AnalysisTaskStatusRow[] = [];
  readonly alertRows: AnalysisAlertRow[] = [];

  addRun(
    runId: string,
    opts: {
      trigger?: AnalysisRunRow['trigger'];
      startedAt: number;
      suites: Record<string, SuiteSpec>;
    },
  ): void {
    const fingerprints: Record<string, EvalFingerprint> = {};
    const verdicts = new Map<string, { status: 'valid' | 'invalid'; key: string }>();
    const attempts: AnalysisAttemptRow[] = [];
    for (const [suiteId, spec] of Object.entries(opts.suites)) {
      const suiteFp = spec.fp ?? fp();
      fingerprints[suiteId] = suiteFp;
      verdicts.set(suiteId, { status: spec.status ?? 'valid', key: fingerprintKey(suiteFp) });
      for (const [taskId, outcomes] of Object.entries(spec.tasks)) {
        for (const outcome of outcomes) {
          attempts.push({ suiteId, taskId, split: spec.splits?.[taskId] ?? 'train', outcome });
        }
      }
    }
    this.runs.push({
      order: this.runs.length,
      verdicts,
      attempts,
      row: {
        runId,
        trigger: opts.trigger ?? 'weekly',
        startedAt: opts.startedAt,
        fingerprintJson: JSON.stringify({ suites: fingerprints }),
        summaryJson: JSON.stringify({
          perSuite: [...verdicts].map(([suiteId, v]) => ({
            suiteId,
            split: 'all',
            status: v.status,
            fingerprintKey: v.key,
          })),
        }),
      },
    });
  }

  run(runId: string): AnalysisRunRow | null {
    return this.runs.find((r) => r.row.runId === runId)?.row ?? null;
  }

  attempts(runId: string): AnalysisAttemptRow[] {
    return this.runs.find((r) => r.row.runId === runId)?.attempts ?? [];
  }

  recentRuns(
    suiteId: string,
    opts: { status: 'valid'; trigger?: AnalysisRunRow['trigger']; limit: number },
  ): AnalysisRunRow[] {
    return this.runs
      .filter((r) => r.verdicts.get(suiteId)?.status === 'valid')
      .filter((r) => opts.trigger === undefined || r.row.trigger === opts.trigger)
      .sort((a, b) => b.row.startedAt - a.row.startedAt || b.order - a.order)
      .slice(0, opts.limit)
      .map((r) => ({ ...r.row, suiteFingerprintKey: r.verdicts.get(suiteId)?.key ?? '' }));
  }

  taskStatus(taskId: string): AnalysisTaskStatusRow | null {
    return this.statuses.get(taskId) ?? null;
  }

  upsertTaskStatus(row: AnalysisTaskStatusRow): void {
    this.statuses.set(row.taskId, row);
    this.statusWrites.push(row);
  }

  insertAlert(row: AnalysisAlertRow): void {
    if (this.alertRows.some((a) => a.alertId === row.alertId)) return;
    this.alertRows.push(row);
  }
}

export const deps = (store: FakeStore) => ({ store, now: () => 1_000 });

export type Consistency = 'agree' | 'disagree';

export const OUTCOMES: Record<Consistency, AttemptOutcome[]> = {
  agree: ['pass', 'pass'],
  disagree: ['pass', 'fail'],
};

/** One weekly run per entry, each analyzed as it lands (as the cron does). */
export function weeklySeries(
  store: FakeStore,
  series: Array<{ x: AttemptOutcome[]; model?: string }>,
): void {
  series.forEach((entry, i) => {
    const runId = `w${i + 1}`;
    store.addRun(runId, {
      startedAt: (i + 1) * 10,
      suites: {
        [SUITE]: {
          fp: fp({ model: entry.model ?? 'model-a' }),
          tasks: { 'engineer/a/x': entry.x, 'engineer/a/y': ['pass', 'fail'] },
        },
      },
    });
    analyzeRun(runId, deps(store));
  });
}

export function tasks(
  n: number,
  failing: number,
  category = 'a',
): Record<string, AttemptOutcome[]> {
  const out: Record<string, AttemptOutcome[]> = {};
  for (let i = 0; i < n; i++) out[`engineer/${category}/t${i}`] = [i < failing ? 'fail' : 'pass'];
  return out;
}

/** A valid weekly baseline then a nightly run, both over `n` tasks; returns the nightly analysis. */
export function regression(n: number, failing: number, opts: { current?: EvalFingerprint } = {}) {
  const store = new FakeStore();
  store.addRun('base', { startedAt: 1, suites: { [SUITE]: { tasks: tasks(n, 0) } } });
  store.addRun('night', {
    trigger: 'nightly',
    startedAt: 2,
    suites: {
      [SUITE]: { tasks: tasks(n, failing), ...(opts.current ? { fp: opts.current } : {}) },
    },
  });
  const result = analyzeRun('night', deps(store));
  return { store, suite: result.suites[0] };
}
