import { homedir } from 'node:os';
import type { EthosConfig } from '@ethosagent/config';
import { EthosError, isEthosError, type Storage } from '@ethosagent/types';
import type {
  EvalSuiteCompare,
  EvalSuiteGetRunOutput,
  EvalSuiteImportInput,
  EvalSuiteImportState,
  EvalSuiteProgress,
  EvalSuiteRunState,
  EvalSuiteStartInput,
  EvalSuiteSummary,
  EvalSuiteTask,
  EvalSuiteTasks,
  EvalSuiteTrend,
} from '@ethosagent/web-contracts';
import {
  adHocSuiteDefaults,
  adHocSuiteSpec,
  compareRuns,
  EVAL_DOCKER_UNAVAILABLE,
  type EvalSuiteListing,
  type EvalSuiteReader,
  emptyTrendView,
  evalRunView,
  evalSuiteOverview,
  evalTrend,
  type ImportPublicSuiteOptions,
  type ImportSummary,
  listEvalSuitesIn,
  listSuiteTasks,
  openEvalReader,
  previewRunRegression,
  type RunEvalSuiteDeps,
  type RunSpec,
  type RunSummary,
  regressionVerdict,
  runIsInvalid,
  suiteTaskDetail,
  suiteTasksEnv,
  withEvalReader,
} from '@ethosagent/wiring';
import { requireStorage } from '../repositories/require-storage';

// Lab → Eval → Suites (plan 02 Task G1): the `evalSuite.*` RPCs.
//
// Reads: every document comes from the @ethosagent/wiring views `ethos eval
// trend|compare` and `ethos status` use (packages/wiring/src/eval-views.ts),
// so the CLI and the web show the same numbers; nothing is computed here.
// Each call borrows a reader over `<dataDir>/evals/evals.db` and closes it
// before returning (`withEvalReader`). `openEvalReader` returns null — and
// creates nothing — when the file does not exist, which every route answers
// as empty.
//
// Runs (T9b, U25): `start` runs `ethos eval suite run`'s spec (wiring's
// `adHocSuiteSpec`, trigger `api`, so `analyzeRun` raises no alert, R17) in
// THIS process, in the background: closing the browser tab does not stop it.
// - One web-started run at a time (`start` refuses a second, pinned by
//   eval-suite-run.service.test.ts 'a second start …' and 'two starts in the
//   same tick …').
// - Docker is probed first with the runner's own check (`evalDockerAvailable`).
// - `progress` is an in-memory registry fed by the runner's `onStart` and
//   `onProgress`; when the run settles it holds the `getRun` view (scores
//   only, D8) and the U14 preview (`previewRunRegression`, no alert row).
// - `cancel` aborts the runner's `signal`; the runner records a caller abort
//   as status `failed` (SuiteRunner, `callerAborted`), shown as cancelled.
// - Homes are always deleted: no keep-homes option (D-g).
// - The run promise is always drained into the registry: a throw becomes
//   state `error`, never an unhandled rejection.
// Public-suite import (plan 02b S6): `importPublic` runs wiring's `importPublicSuite`
// (what `ethos eval import` runs) in the background, one at a time per process
// (a second is refused, pinned by eval-suite-import.service.test.ts). Its state
// is in memory like a run's: a restart loses it and the cache on disk stays
// authoritative through `list`. A failure is shown as the EthosError message
// and action, never a stack, with the home directory as `~` and URL query
// strings dropped (`browserSafe`). Grading: wiring's `onGrading` sets
// `gradingAttempts` when the post-pool batch starts (the runner has no other
// grading signal).
// Limitation (D-f): a web-api restart mid-run loses the registry and kills the
// run; its `eval_runs` row stays as the runner left it (`running`). No
// recovery path exists. The run is given `dataDir`, so it records where
// these reads look (pinned by eval-suite-run.service.test.ts 'passes the
// service's dataDir …').

/** `ethos eval trend`'s default window. */
const DEFAULT_TREND_RUNS = 10;

/** Settled web runs kept for `progress` after they finish. */
const KEPT_RUNS = 5;

/** What a web run needs; `createWebApi` binds the real ones. */
export interface EvalSuiteRunDeps {
  /** config.yaml with secrets resolved, as `ethos eval suite run` loads it; null when absent. */
  loadConfig(): Promise<EthosConfig | null>;
  /** wiring's `runEvalSuite`. */
  runEvalSuite(
    config: EthosConfig,
    spec: RunSpec,
    deps: RunEvalSuiteDeps & { ethosVersion: string },
  ): Promise<RunSummary>;
  /** wiring's `importPublicSuite`; it uses the real fetch and Docker sandbox unless `options` override them. */
  importPublicSuite(
    config: EthosConfig,
    suiteId: string,
    options: ImportPublicSuiteOptions,
  ): Promise<ImportSummary>;
  /** wiring's `evalDockerAvailable`. */
  dockerAvailable(): Promise<boolean>;
  /** Recorded in the run fingerprint (D13); the CLI passes its build version. */
  ethosVersion: string;
  /** Where a run's raw error goes (the browser gets a fixed text). */
  onError?: (err: unknown) => void;
}

interface WebRun {
  progress: EvalSuiteProgress;
  abort: AbortController;
}

export interface EvalSuiteServiceOptions {
  dataDir: string;
  /** Storage backend. Injected by the composition root; required. */
  storage: Storage;
  now?: () => number;
  /** Override the suite listing (tests); defaults to built-in and `<dataDir>/evals/suites`. */
  listSuites?: () => Promise<EvalSuiteListing[]>;
  /** Override the store reader (tests); defaults to `openEvalReader(dataDir)`, null when no `evals.db`. */
  openReader?: () => Promise<EvalSuiteReader | null>;
  /** Starting runs; absent → `start` is refused (a host that cannot run evals). */
  run?: EvalSuiteRunDeps;
}

export class EvalSuiteService {
  private readonly storage: Storage;
  private readonly now: () => number;
  /** Web runs by run id, oldest first; at most one is `running`. */
  private readonly runs = new Map<string, WebRun>();
  /** True from a start's first await until its run is registered or refused. */
  private starting = false;
  /** The latest public import in this process; at most one is `running`. */
  private importing: EvalSuiteImportState = { state: 'idle' };

  constructor(private readonly opts: EvalSuiteServiceOptions) {
    this.storage = requireStorage(opts.storage, 'EvalSuiteService');
    this.now = opts.now ?? Date.now;
  }

  async list(): Promise<{ suites: EvalSuiteSummary[] }> {
    const listings = await (this.opts.listSuites?.() ??
      listEvalSuitesIn(this.opts.dataDir, this.storage));
    const rows = await this.withReader(
      (reader) => evalSuiteOverview(reader, listings, this.now()),
      () => evalSuiteOverview(null, listings, this.now()),
    );
    return { suites: rows.map((s) => ({ ...s, loadError: s.loadError ?? null })) };
  }

  async trend(input: { suiteId: string; last?: number }): Promise<EvalSuiteTrend> {
    const last = input.last ?? DEFAULT_TREND_RUNS;
    return this.withReader(
      (reader) => evalTrend(reader, input.suiteId, last),
      () => emptyTrendView(input.suiteId),
    );
  }

  /** The suite's tasks, redacted by wiring (held-out: identity and outcomes only); null for an unknown suite. */
  async tasks(input: {
    suiteId: string;
    split?: 'train' | 'heldout';
    category?: string;
    search?: string;
  }): Promise<EvalSuiteTasks | null> {
    const { suiteId, ...filter } = input;
    return listSuiteTasks(await this.taskEnv(), suiteId, filter);
  }

  /** One task: full for train, the held-out stub for held-out; null for an unknown task. */
  async task(input: { taskId: string }): Promise<EvalSuiteTask | null> {
    return suiteTaskDetail(await this.taskEnv(), input.taskId);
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

  /** The CLI defaults the start dialog shows, Docker, and the active web run. */
  async runState(): Promise<EvalSuiteRunState> {
    const config = (await this.opts.run?.loadConfig()) ?? {};
    const docker = await this.dockerState();
    const { suites, split, attempts, budgetUsd, concurrency, maxConcurrency, sampleSeed } =
      adHocSuiteDefaults(config);
    return {
      defaults: { suites, split, attempts, budgetUsd, concurrency, maxConcurrency, sampleSeed },
      docker,
      active: this.active()?.progress ?? null,
    };
  }

  /** Start a run in the background; answers once the runner has accepted the spec. */
  async start(input: EvalSuiteStartInput): Promise<{ runId: string }> {
    const deps = this.opts.run;
    if (deps === undefined) {
      throw new EthosError({
        code: 'NOT_CONFIGURED',
        cause: 'this server cannot start eval runs',
        action: 'Start the run with ethos eval suite run.',
      });
    }
    const active = this.active();
    if (active !== undefined || this.starting) {
      throw new EthosError({
        code: 'JOB_DUPLICATE',
        cause: `an eval run is already in progress (run ${active?.progress.runId ?? 'starting'})`,
        action: 'Wait for it to finish, or cancel it.',
      });
    }
    this.starting = true;
    try {
      return await this.launch(deps, input);
    } finally {
      this.starting = false;
    }
  }

  importState(): { state: EvalSuiteImportState } {
    return { state: this.importing };
  }

  /** Start a public-suite import in the background; refused while another runs. */
  async importPublic(input: EvalSuiteImportInput): Promise<{ state: EvalSuiteImportState }> {
    const deps = this.opts.run;
    if (deps === undefined) {
      throw new EthosError({
        code: 'NOT_CONFIGURED',
        cause: 'this server cannot import public suites',
        action: 'Import with ethos eval import.',
      });
    }
    if (this.importing.state === 'running') {
      throw new EthosError({
        code: 'JOB_DUPLICATE',
        cause: `an import of ${this.importing.suiteId ?? 'a public suite'} is already in progress`,
        action: 'Wait for it to finish.',
      });
    }
    const running: EvalSuiteImportState = {
      state: 'running',
      suiteId: input.suiteId,
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      startedAt: this.now(),
    };
    // Set before the first await, so two calls in the same tick cannot both pass the check above.
    this.importing = running;
    const fail = (error: string): { state: EvalSuiteImportState } => {
      this.importing = { ...running, state: 'failed', error, finishedAt: this.now() };
      return { state: this.importing };
    };
    let config: EthosConfig | null;
    try {
      config = await deps.loadConfig();
    } catch (err) {
      if (!isEthosError(err)) deps.onError?.(err);
      return fail(errorText(err));
    }
    if (config === null)
      return fail('no config.yaml, so there is no registry to read. Run ethos setup first.');
    // `Promise.resolve().then` so a synchronous throw takes the same failed path as a rejection
    // (pinned by eval-suite-import.service.test.ts 'a synchronous throw').
    void Promise.resolve()
      .then(() =>
        deps.importPublicSuite(config, input.suiteId, {
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
          dataDir: this.opts.dataDir,
          storage: this.storage,
        }),
      )
      .then(
        (summary) => {
          this.importing = {
            ...running,
            state: 'done',
            imported: summary.imported,
            rows: summary.rows,
            finishedAt: this.now(),
          };
        },
        (err: unknown) => {
          if (!isEthosError(err)) deps.onError?.(err);
          this.importing = {
            ...running,
            state: 'failed',
            error: errorText(err),
            finishedAt: this.now(),
          };
        },
      );
    return { state: this.importing };
  }

  progress(input: { runId: string }): { progress: EvalSuiteProgress | null } {
    return { progress: this.runs.get(input.runId)?.progress ?? null };
  }

  /** Abort a running web run; it settles as the runner records an abort. */
  cancel(input: { runId: string }): { progress: EvalSuiteProgress | null } {
    const run = this.runs.get(input.runId);
    if (run?.progress.state === 'running') {
      run.progress.cancelRequested = true;
      run.abort.abort();
    }
    return this.progress(input);
  }

  private async launch(
    deps: EvalSuiteRunDeps,
    input: EvalSuiteStartInput,
  ): Promise<{ runId: string }> {
    const config = await deps.loadConfig();
    if (config === null) {
      throw new EthosError({
        code: 'CONFIG_MISSING',
        cause: 'no config.yaml, so there is no model to evaluate',
        action: 'Run ethos setup first.',
      });
    }
    const spec = adHocSuiteSpec(config, {
      suites: input.suites,
      split: input.split,
      ...(input.sample !== undefined ? { sample: input.sample } : {}),
      ...(input.attempts !== undefined ? { attempts: input.attempts } : {}),
      ...(input.budgetUsd !== undefined ? { budgetUsd: input.budgetUsd } : {}),
      ...(input.concurrency !== undefined ? { concurrency: input.concurrency } : {}),
      trigger: 'api',
    });
    if (!(await deps.dockerAvailable())) {
      throw new EthosError({ code: 'INVALID_INPUT', ...EVAL_DOCKER_UNAVAILABLE });
    }

    const abort = new AbortController();
    const progress: EvalSuiteProgress = {
      runId: '',
      state: 'running',
      cancelRequested: false,
      spec: {
        suites: spec.suites,
        split: spec.split,
        attempts: spec.attempts,
        budgetUsd: spec.budgetUsd,
        concurrency: spec.concurrency,
        sample: spec.sample?.perPersonality ?? null,
      },
      plannedAttempts: 0,
      completedAttempts: 0,
      gradingAttempts: null,
      spentUsd: 0,
      startedAt: this.now(),
      finishedAt: null,
      result: null,
      error: null,
    };
    let started: (runId: string) => void = () => {};
    const onStart = new Promise<string>((resolve) => {
      started = resolve;
    });
    const settled = deps
      .runEvalSuite(config, spec, {
        ethosVersion: deps.ethosVersion,
        dataDir: this.opts.dataDir,
        signal: abort.signal,
        onStart: (s) => {
          progress.runId = s.runId;
          progress.plannedAttempts = s.plannedAttempts;
          started(s.runId);
        },
        onGrading: (attempts) => {
          progress.gradingAttempts = attempts;
        },
        onProgress: (p) => {
          progress.completedAttempts = p.completedAttempts;
          progress.spentUsd = p.spentUsd;
        },
        ...(deps.onError !== undefined ? { onError: deps.onError } : {}),
      })
      // Drained here, once: from now on the run promise never rejects.
      .then(
        (summary) => ({ ok: true as const, summary }),
        (err: unknown) => ({ ok: false as const, err }),
      );
    const first = await Promise.race([onStart, settled]);
    if (typeof first !== 'string') {
      // Settled before it started: a refused spec (unknown suite, no task in the split).
      if (!first.ok) throw first.err;
      progress.runId = first.summary.runId;
    }
    this.register({ progress, abort });
    void settled.then((outcome) => this.settle(progress, outcome, deps));
    return { runId: progress.runId };
  }

  private register(run: WebRun): void {
    this.runs.set(run.progress.runId, run);
    for (const [id, kept] of this.runs) {
      if (this.runs.size <= KEPT_RUNS) break;
      if (kept.progress.state !== 'running') this.runs.delete(id);
    }
  }

  /** The run's end state. Never throws: a failed read becomes state `error`. */
  private async settle(
    progress: EvalSuiteProgress,
    outcome: { ok: true; summary: RunSummary } | { ok: false; err: unknown },
    deps: EvalSuiteRunDeps,
  ): Promise<void> {
    try {
      if (!outcome.ok) throw outcome.err;
      const { summary } = outcome;
      const run = await this.withReader(
        (reader) => evalRunView(reader, summary.runId),
        () => null,
      );
      const comparison = await previewRunRegression(() => this.openReader(), summary.runId);
      progress.spentUsd = summary.spentUsd;
      progress.result = {
        run,
        invalid: runIsInvalid(summary),
        comparison: comparison.map((p) => ({ ...p, verdict: regressionVerdict(p) })),
      };
      progress.state =
        progress.cancelRequested && summary.status === 'failed' ? 'cancelled' : 'finished';
    } catch (err) {
      if (!isEthosError(err)) deps.onError?.(err);
      progress.error = isEthosError(err)
        ? { cause: err.cause, action: err.action ?? null }
        : {
            cause: 'The eval run stopped with an internal error.',
            action: 'See the ethos serve log for the error.',
          };
      progress.state = 'error';
    } finally {
      progress.finishedAt = this.now();
    }
  }

  private active(): WebRun | undefined {
    for (const run of this.runs.values()) if (run.progress.state === 'running') return run;
    return undefined;
  }

  private async dockerState(): Promise<EvalSuiteRunState['docker']> {
    const available = (await this.opts.run?.dockerAvailable()) ?? false;
    return available
      ? { available, cause: null, action: null }
      : { available, ...EVAL_DOCKER_UNAVAILABLE };
  }

  private async taskEnv() {
    return {
      ...(await suiteTasksEnv(this.opts.dataDir, this.storage)),
      openReader: () => this.openReader(),
    };
  }

  private openReader(): Promise<EvalSuiteReader | null> {
    return this.opts.openReader?.() ?? openEvalReader(this.opts.dataDir, this.storage);
  }

  private withReader<T>(read: (reader: EvalSuiteReader) => T, empty: () => T): Promise<T> {
    return withEvalReader(() => this.openReader(), read, empty);
  }
}

/** An EthosError reads as its cause and action; anything else as a fixed text (no stack, no raw message). */
function errorText(err: unknown): string {
  if (isEthosError(err)) return browserSafe(err.action ? `${err.cause} ${err.action}` : err.cause);
  return 'The import stopped with an internal error. See the ethos serve log.';
}

/**
 * An EthosError's text as the browser may see it: the home directory becomes `~` and a URL's
 * query string (a signed download link's token) is dropped. Pinned by
 * eval-suite-import.service.test.ts ('redacts the home directory…').
 */
function browserSafe(text: string): string {
  const home = homedir();
  const unhomed = home.length > 1 ? text.split(home).join('~') : text;
  return unhomed.replace(/(\bhttps?:\/\/[^\s?#]+)\?[^\s#]*/g, '$1');
}
