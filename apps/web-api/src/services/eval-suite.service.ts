import type { Storage } from '@ethosagent/types';
import type {
  EvalSuiteCompare,
  EvalSuiteGetRunOutput,
  EvalSuiteSummary,
  EvalSuiteTrend,
} from '@ethosagent/web-contracts';
import {
  compareRuns,
  type EvalSuiteListing,
  type EvalSuiteReader,
  evalRunView,
  evalSuiteOverview,
  evalTrend,
  listEvalSuitesIn,
  openEvalReader,
} from '@ethosagent/wiring';
import { requireStorage } from '../repositories/require-storage';

// Lab → Eval → Suites (plan 02 Task G1): the read-only `evalSuite.*` RPCs.
//
// Every document comes from the @ethosagent/wiring views `ethos eval
// trend|compare` and `ethos status` use (packages/wiring/src/eval-views.ts),
// so the CLI and the web show the same numbers; nothing is computed here.
// Each call borrows a reader over `<dataDir>/evals/evals.db` and closes it
// before returning. `openEvalReader` returns null — and creates nothing —
// when the file does not exist, which every route answers as empty.

/** `ethos eval trend`'s default window. */
const DEFAULT_TREND_RUNS = 10;

export interface EvalSuiteServiceOptions {
  dataDir: string;
  /** Storage backend. Injected by the composition root; required. */
  storage: Storage;
  now?: () => number;
  /** Override the suite listing (tests); defaults to built-in and `<dataDir>/evals/suites`. */
  listSuites?: () => Promise<EvalSuiteListing[]>;
}

export class EvalSuiteService {
  private readonly storage: Storage;
  private readonly now: () => number;

  constructor(private readonly opts: EvalSuiteServiceOptions) {
    this.storage = requireStorage(opts.storage, 'EvalSuiteService');
    this.now = opts.now ?? Date.now;
  }

  async list(): Promise<{ suites: EvalSuiteSummary[] }> {
    const listings = await (this.opts.listSuites?.() ??
      listEvalSuitesIn(this.opts.dataDir, this.storage));
    const reader = await this.openReader();
    try {
      const rows = evalSuiteOverview(reader, listings, this.now());
      return { suites: rows.map((s) => ({ ...s, loadError: s.loadError ?? null })) };
    } finally {
      reader?.close();
    }
  }

  async trend(input: { suiteId: string; last?: number }): Promise<EvalSuiteTrend> {
    const last = input.last ?? DEFAULT_TREND_RUNS;
    return this.withReader(
      (reader) => evalTrend(reader, input.suiteId, last),
      () => ({
        suiteId: input.suiteId,
        runs: [],
        latestAlert: null,
        taskCounts: { flaky: 0, saturated: 0, retired: 0 },
      }),
    );
  }

  async getRun(input: { runId: string }): Promise<EvalSuiteGetRunOutput> {
    const run = await this.withReader(
      (reader) => evalRunView(reader, input.runId),
      () => null,
    );
    return { run };
  }

  /** `ethos eval compare <runA> <runB> --json` without its envelope; `suites` null for an unknown run. */
  async compare(input: { runA: string; runB: string }): Promise<EvalSuiteCompare> {
    const suites = await this.withReader(
      (reader) => compareRuns(input.runA, input.runB, { store: reader }),
      () => null,
    );
    return { runA: input.runA, runB: input.runB, suites };
  }

  private openReader(): Promise<EvalSuiteReader | null> {
    return openEvalReader(this.opts.dataDir, this.storage);
  }

  private async withReader<T>(read: (reader: EvalSuiteReader) => T, empty: () => T): Promise<T> {
    const reader = await this.openReader();
    if (reader === null) return empty();
    try {
      return read(reader);
    } finally {
      reader.close();
    }
  }
}
