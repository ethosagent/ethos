// `JsonlSplitSource`: the v0 eval source (plan 05 Task C3), an `EvalSuitePort` over `ethos eval`
// JSONL files (`<tasks>.jsonl` = `{id, prompt, personalityId?}`, `<expected>.jsonl` =
// `{id, expected, match?}`; the same files `ethos eval run` reads).
//
// Enforcers, by guarantee (rule 12):
//   - split is deterministic and disjoint ... `splitIds` decides each id independently from
//       sha256(id) < fraction, so adding or removing tasks never moves another id across the
//       split; pinned by `__tests__/jsonl-split-source.test.ts` "split is deterministic and
//       disjoint" and "adding tasks never moves an existing id across the split". The held-out
//       count is therefore approximate (about fraction * n), not exact. Edge guard: when n >= 2
//       and one side comes out empty, the lowest-hash id becomes held-out (or the highest-hash
//       id leaves held-out); that one id can move when tasks are added (a stated limitation,
//       only reachable for tiny suites); pinned by "neither split is empty for n>=2".
//   - duplicate task ids refused .............. `parseTasks` ("refuses duplicate task ids").
//   - a dropped task is not 'complete' ......... `run` turns missing scores into stoppedBy 'error'
//       plus `onError` ("a task the runner drops makes the run stoppedBy error").
//   - held-out `error` text never carried ..... `toScore` ("error field: held-out gets a bare
//       marker").
//   - ids of the other split never run ....... `run` intersects `taskIds` with the requested split
//       ("ids from the other split are never run").
//   - held-out feedback and response blanked . `toScore` ("feedback = expected-vs-got line for
//       train, null for heldout"), so a held-out report carries no task text beyond scores.
//   - spend capped at `maxCostUsd` ........... `run` checks accumulated cost before each chunk of
//       `concurrency` tasks ("respects maxCostUsd"). A chunk in flight is not interrupted, so the
//       cap can be overshot by up to one chunk (a stated limitation, not a guarantee).
//   - nothing is scored as verified .......... `verified: false`, `flags: []`, `method` = the
//       scorer name; verifiers arrive with plan 03 ("verified=false, method=<scorer>").
//   - file access through `Storage` .......... the injected `Pick<Storage, 'read'>`; this module
//       imports no `node:fs`.
//   - eval-harness not imported .............. the runner arrives as `createRunner`
//       (`EvalRunnerFactory`); wiring binds it to `new EvalRunner(loop, ...)`.

//
// Limitations (no enforcer):
//   - a task whose `costUsd` is null (unknown cost) counts as 0 toward `maxCostUsd`, so a provider
//       that reports no cost is never budget-stopped. The report has no field for the count.
//   - `stoppedBy: 'error'` also covers an aborted `signal`; callers that need to tell abort from
//       failure must check `signal.aborted` themselves.

import { sha256Hex } from './manifest';
import type {
  EvalSplit,
  EvalSuitePort,
  EvalSuiteRef,
  EvalSuiteRunReport,
  EvalTaskRef,
  EvalTaskScore,
  VariantRunOptions,
} from './types';

/** What `EvalRunner` reports per task (eval-harness `EvalTaskResult`), mirrored structurally. */
export interface SourceTaskResult {
  taskId: string;
  score: number;
  toolNames: string[];
  costUsd: number | null;
  response: string;
  error: string | null;
  scorer: string;
}

export interface SourceTask {
  id: string;
  prompt: string;
  personalityId?: string;
}

export interface SourceExpected {
  id: string;
  expected: string;
  match?: 'exact' | 'contains' | 'regex' | 'llm';
}

/** The slice of `EvalRunner` this source uses (`run(tasks, expectedMap)`). */
export interface EvalRunnerLike {
  run(tasks: SourceTask[], expected: Map<string, SourceExpected>): Promise<unknown>;
}

/** Wiring builds an `EvalRunner` for `loop`, forwarding `runOptions` and `onTaskResult`. */
export type EvalRunnerFactory<TLoop> = (input: {
  loop: TLoop;
  runOptions: VariantRunOptions;
  concurrency: number;
  onTaskResult: (result: SourceTaskResult) => void;
}) => EvalRunnerLike;

export interface JsonlSplitSourceOptions<TLoop> {
  storage: { read(path: string): Promise<string | null> };
  tasksPath: string;
  expectedPath: string;
  /** The personality this suite serves; tasks naming another personality are skipped. */
  personalityId: string;
  createRunner: EvalRunnerFactory<TLoop>;
  suiteId?: string;
  /** Share of tasks held out. Default 0.3 (plan 02 X1). */
  heldoutFraction?: number;
  /** Required: task text reaches the mutator, so the caller chooses explicitly (identity is allowed). */
  redact: (text: string) => string;
  onError?: (err: unknown) => void;
}

const DEFAULT_HELDOUT_FRACTION = 0.3;
const TEXT_MAX = 1000;
const FEEDBACK_FIELD_MAX = 200;

interface Loaded {
  version: string;
  tasks: SourceTask[];
  expected: Map<string, SourceExpected>;
  heldout: ReadonlySet<string>;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…[truncated]`;
}

function jsonLines(src: string, what: string): unknown[] {
  const out: unknown[] = [];
  const lines = src.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? '').trim();
    if (line === '') continue;
    try {
      out.push(JSON.parse(line));
    } catch (err) {
      throw new Error(
        `${what} line ${i + 1}: invalid JSON (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }
  return out;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseTasks(src: string): SourceTask[] {
  const seen = new Set<string>();
  return jsonLines(src, 'tasks').map((v, i) => {
    if (!isRecord(v) || typeof v.id !== 'string' || typeof v.prompt !== 'string') {
      throw new Error(`tasks record ${i + 1}: needs string "id" and "prompt"`);
    }
    if (seen.has(v.id)) throw new Error(`tasks record ${i + 1}: duplicate task id "${v.id}"`);
    seen.add(v.id);
    return {
      id: v.id,
      prompt: v.prompt,
      ...(typeof v.personalityId === 'string' ? { personalityId: v.personalityId } : {}),
    };
  });
}

function parseExpected(src: string): Map<string, SourceExpected> {
  const map = new Map<string, SourceExpected>();
  jsonLines(src, 'expected').forEach((v, i) => {
    if (!isRecord(v) || typeof v.id !== 'string' || typeof v.expected !== 'string') {
      throw new Error(`expected record ${i + 1}: needs string "id" and "expected"`);
    }
    const match =
      v.match === 'exact' || v.match === 'contains' || v.match === 'regex' || v.match === 'llm'
        ? v.match
        : undefined;
    map.set(v.id, { id: v.id, expected: v.expected, ...(match ? { match } : {}) });
  });
  return map;
}

/** sha256(id) as a number in [0, 1). */
function unitHash(id: string): number {
  return Number.parseInt(sha256Hex(id).slice(0, 8), 16) / 2 ** 32;
}

/** Held-out ids: each decided independently by `unitHash(id) < fraction` (order- and set-independent). */
function splitIds(ids: readonly string[], fraction: number): Set<string> {
  const n = ids.length;
  if (n < 2) return new Set();
  const held = new Set(ids.filter((id) => unitHash(id) < fraction));
  if (held.size === 0) {
    const first = [...ids].sort((a, b) => unitHash(a) - unitHash(b) || (a < b ? -1 : 1))[0];
    if (first !== undefined) held.add(first);
  } else if (held.size === n) {
    const last = [...ids].sort((a, b) => unitHash(b) - unitHash(a) || (a < b ? -1 : 1))[0];
    if (last !== undefined) held.delete(last);
  }
  return held;
}

export class JsonlSplitSource<TLoop = unknown> implements EvalSuitePort<TLoop> {
  private readonly fraction: number;
  private readonly redact: (text: string) => string;

  constructor(private readonly opts: JsonlSplitSourceOptions<TLoop>) {
    this.fraction = opts.heldoutFraction ?? DEFAULT_HELDOUT_FRACTION;
    this.redact = opts.redact;
  }

  async resolve(personalityId: string): Promise<EvalSuiteRef | null> {
    if (personalityId !== this.opts.personalityId) return null;
    const loaded = await this.load();
    if (!loaded || loaded.tasks.length === 0) return null;
    return {
      suiteId: this.opts.suiteId ?? 'jsonl',
      version: loaded.version,
      personalityId,
    };
  }

  async tasks(suite: EvalSuiteRef, split: EvalSplit): Promise<EvalTaskRef[]> {
    const loaded = await this.load();
    if (!loaded || suite.version !== loaded.version) return [];
    return loaded.tasks
      .filter((t) => (loaded.heldout.has(t.id) ? 'heldout' : 'train') === split)
      .map((t) => ({ id: t.id, split, prompt: t.prompt }));
  }

  async run(input: Parameters<EvalSuitePort<TLoop>['run']>[0]): Promise<EvalSuiteRunReport> {
    const { suite, split, maxCostUsd, concurrency, signal } = input;
    const loaded = await this.load();
    const empty = (stoppedBy: EvalSuiteRunReport['stoppedBy']): EvalSuiteRunReport => ({
      suite,
      split,
      scores: [],
      totalCostUsd: 0,
      stoppedBy,
    });
    if (!loaded || suite.version !== loaded.version) {
      this.opts.onError?.(new Error('eval files changed since the suite was resolved'));
      return empty('error');
    }

    const inSplit = loaded.tasks.filter(
      (t) => (loaded.heldout.has(t.id) ? 'heldout' : 'train') === split,
    );
    const wanted = input.taskIds ? new Set(input.taskIds) : null;
    const todo = wanted ? inSplit.filter((t) => wanted.has(t.id)) : inSplit;
    if (todo.length === 0) return empty('complete');

    const results = new Map<string, SourceTaskResult>();
    let cost = 0;
    let stoppedBy: EvalSuiteRunReport['stoppedBy'] = 'complete';
    const chunkSize = Math.max(1, Math.floor(concurrency));

    const built = await input.loopFactory(input.variant);
    try {
      const runner = this.opts.createRunner({
        loop: built.loop,
        runOptions: built.runOptions,
        concurrency: chunkSize,
        onTaskResult: (r) => {
          results.set(r.taskId, r);
          cost += r.costUsd ?? 0;
        },
      });
      for (let i = 0; i < todo.length; i += chunkSize) {
        if (signal?.aborted) {
          this.opts.onError?.(new Error('eval run aborted'));
          stoppedBy = 'error';
          break;
        }
        if (cost >= maxCostUsd) {
          stoppedBy = 'budget';
          break;
        }
        const chunk = todo.slice(i, i + chunkSize);
        try {
          await runner.run(chunk, loaded.expected);
        } catch (err) {
          this.opts.onError?.(err);
          stoppedBy = 'error';
          break;
        }
      }
    } finally {
      await built.dispose();
    }

    if (stoppedBy === 'complete' && results.size < todo.length) {
      this.opts.onError?.(
        new Error(`eval runner returned ${results.size} of ${todo.length} task results`),
      );
      stoppedBy = 'error';
    }

    const scores: EvalTaskScore[] = [];
    for (const task of todo) {
      const r = results.get(task.id);
      if (r) scores.push(this.toScore(r, loaded.expected.get(task.id), split));
    }
    return { suite, split, scores, totalCostUsd: cost, stoppedBy };
  }

  private toScore(
    r: SourceTaskResult,
    expected: SourceExpected | undefined,
    split: EvalSplit,
  ): EvalTaskScore {
    const got = this.redact(r.response);
    let feedback: string | null = null;
    if (split === 'train') {
      feedback = r.error
        ? `error: ${clip(this.redact(r.error), FEEDBACK_FIELD_MAX)}`
        : `expected: "${clip(this.redact(expected?.expected ?? ''), FEEDBACK_FIELD_MAX)}"; got: "${clip(got, FEEDBACK_FIELD_MAX)}"`;
    }
    return {
      taskId: r.taskId,
      score: r.score,
      passed: r.score >= 1,
      method: r.scorer,
      verified: false,
      feedback,
      // Held-out responses are not carried: nothing downstream needs them (D12).
      response: split === 'train' ? clip(got, TEXT_MAX) : '',
      toolCalls: [...r.toolNames],
      costUsd: r.costUsd ?? 0,
      // Held-out error text is not carried (D12); train text is redacted and clipped.
      error: r.error ? (split === 'train' ? clip(this.redact(r.error), TEXT_MAX) : 'error') : null,
      flags: [],
    };
  }

  private async load(): Promise<Loaded | null> {
    const [tasksSrc, expectedSrc] = await Promise.all([
      this.opts.storage.read(this.opts.tasksPath),
      this.opts.storage.read(this.opts.expectedPath),
    ]);
    if (tasksSrc === null || expectedSrc === null) return null;
    const expected = parseExpected(expectedSrc);
    const tasks = parseTasks(tasksSrc).filter(
      (t) =>
        expected.has(t.id) &&
        (t.personalityId === undefined || t.personalityId === this.opts.personalityId),
    );
    return {
      version: sha256Hex(`${sha256Hex(tasksSrc)}:${sha256Hex(expectedSrc)}:${this.fraction}`),
      tasks,
      expected,
      heldout: splitIds(
        tasks.map((t) => t.id),
        this.fraction,
      ),
    };
  }
}
