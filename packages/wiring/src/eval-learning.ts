// Plan 02 F4 — the eval suite's two seams into learning (the #1 flywheel).
// Wiring is the one layer that joins eval-harness with learning-inbox and
// experience: eval-harness imports neither (learning-inbox already imports
// eval-harness, so the reverse edge would be a cycle).
//
//   - `evalTasksForLearning`  the only producer of `CaptureCasesOptions.evalTasks`
//   - `evalLearningSuites`    the U11 gate `freezeNightlyCases` applies
//   - `evalOutcomeSignals`    the reserved `eval` signal kind (U10), not registered

import { join } from 'node:path';
import { type EthosConfig, resolveEvalSuite } from '@ethosagent/config';
import {
  learningCaseTask,
  learningTasks,
  parseSuiteManifestDocument,
  type SuiteManifest,
} from '@ethosagent/eval-harness';
import type { EvalAttemptRow } from '@ethosagent/eval-store';
import { evidenceOf, type OutcomeSignal } from '@ethosagent/experience';
import type { EvalCaseTask } from '@ethosagent/learning-inbox';
import {
  builtinSuitesDirOn,
  type ResolvedSuite,
  resolveSuite,
  type SuiteRoots,
  suiteRootOf,
} from './eval-run';

/**
 * U11: the suites whose train tasks may feed learning, or null when neither
 * scheduled run (`evalSuite.nightly.enabled`, `evalSuite.weekly.enabled`) is
 * on. An operator who never turned evals on gets learning exactly as before F4.
 * Pinned by `eval-learning.test.ts` ('freezeNightlyCases U11 gate').
 */
export function evalLearningSuites(config: Pick<EthosConfig, 'evalSuite'>): string[] | null {
  const settings = resolveEvalSuite(config);
  if (!settings.nightly.enabled && !settings.weekly.enabled) return null;
  return settings.suites;
}

/** A memoised load: the value, or the error it failed with. */
type Loaded<T> = { ok: true; value: T } | { ok: false; error: unknown };

/**
 * Suite loads shared across one nightly run, so each listed suite is read at
 * most once however many personalities freeze cases (`createEvalSuiteCache`;
 * the composition root makes one per run). Pinned by `eval-learning.test.ts`
 * ('evalTasksForLearning suite cache').
 */
export interface EvalSuiteCache {
  /** `suite.yaml` only, or null when the suite is not on disk. */
  manifests: Map<string, Promise<Loaded<SuiteManifest | null>>>;
  /** The train split, through `resolveSuite`. */
  trains: Map<string, Promise<Loaded<ResolvedSuite>>>;
  /** Warning keys already reported this run (suite id, or the built-in probe), so each is told once. */
  warned: Set<string>;
}

export function createEvalSuiteCache(): EvalSuiteCache {
  return { manifests: new Map(), trains: new Map(), warned: new Set() };
}

function memo<T>(
  map: Map<string, Promise<Loaded<T>>>,
  key: string,
  load: () => Promise<T>,
): Promise<Loaded<T>> {
  let hit = map.get(key);
  if (hit === undefined) {
    hit = load().then(
      (value): Loaded<T> => ({ ok: true, value }),
      (error: unknown): Loaded<T> => ({ ok: false, error }),
    );
    map.set(key, hit);
  }
  return hit;
}

async function readManifest(roots: SuiteRoots, suiteId: string): Promise<SuiteManifest | null> {
  const root = await suiteRootOf(roots, suiteId);
  if (root === undefined) return null;
  const file = join(root, suiteId, 'suite.yaml');
  const parsed = parseSuiteManifestDocument((await roots.storage.read(file)) ?? '');
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new Error(`${file}: ${first ? first.message : 'does not parse'}`);
  }
  return parsed.data;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface EvalLearningEnv extends Omit<SuiteRoots, 'builtinSuitesDir'> {
  /** Suite ids to read (`evalLearningSuites`). A personality's suite outside this list adds nothing. */
  suites: readonly string[];
  /** Defaults to `<repo>/evals/suites` when it exists (`builtinSuitesDirOn`), as `runEvalSuite` does. */
  builtinSuitesDir?: string;
  /** Shared across a nightly run; absent → a fresh cache per producer call. */
  cache?: EvalSuiteCache;
  /** Told about a suite skipped because it does not load. Absent → the skip is silent. */
  onWarn?: (message: string) => void;
}

/**
 * The `CaptureCasesOptions.evalTasks` producer for one personality (D8.1).
 *
 * For each listed suite, `suite.yaml` is read first and the suite is skipped
 * unless its `personality` is this one, so a personality never loads another's
 * suite. A matching suite is loaded the way `runEvalSuite` loads it
 * (`resolveSuite`: built-in first, then `<dataDir>/evals/suites`), with
 * `split: 'train'` only, then filtered by `learningTasks` (train, non-public,
 * this personality's tasks, answer/tool/rubric checkers) and
 * `learningCaseTask` (what one replay case can hold). Held-out tasks are never
 * loaded here and `learningTasks` would drop them again; pinned by
 * `heldout-never-reaches-learning.test.ts`.
 *
 * U12: a listed suite that is not on disk adds nothing; one that does not load
 * is skipped for the night with one `onWarn` message per run (`EvalSuiteCache.warned`), and the other suites, the
 * kanban and the session cases still freeze. Pinned by `eval-learning.test.ts`
 * ('a broken listed suite does not break learning') and, at the orchestrator,
 * `apps/ethos/src/commands/__tests__/nightly-eval-broken-suite.test.ts`.
 */
export function evalTasksForLearning(
  personalityId: string,
  env: EvalLearningEnv,
): () => Promise<EvalCaseTask[]> {
  return async () => {
    const cache = env.cache ?? createEvalSuiteCache();
    // Once per key per run: a suite broken for one personality is broken for all.
    const warnOnce = (key: string, message: string): void => {
      if (cache.warned.has(key)) return;
      cache.warned.add(key);
      env.onWarn?.(message);
    };
    let builtinSuitesDir = env.builtinSuitesDir;
    if (builtinSuitesDir === undefined) {
      try {
        builtinSuitesDir = await builtinSuitesDirOn(env.storage);
      } catch (err) {
        warnOnce('<builtin>', `built-in eval suites not read for learning: ${messageOf(err)}`);
      }
    }
    const roots: SuiteRoots = { storage: env.storage, dataDir: env.dataDir, builtinSuitesDir };
    const skip = (suiteId: string, err: unknown): void =>
      warnOnce(suiteId, `eval suite "${suiteId}" skipped for learning: ${messageOf(err)}`);
    const out: EvalCaseTask[] = [];
    for (const suiteId of env.suites) {
      const manifest = await memo(cache.manifests, suiteId, () => readManifest(roots, suiteId));
      if (!manifest.ok) {
        skip(suiteId, manifest.error);
        continue;
      }
      if (manifest.value === null || manifest.value.personality !== personalityId) continue;
      const suite = await memo(cache.trains, suiteId, () => resolveSuite(roots, suiteId, 'train'));
      if (!suite.ok) {
        skip(suiteId, suite.error);
        continue;
      }
      const { manifest: m, tasks } = suite.value;
      for (const task of learningTasks(
        { suites: [{ manifest: m, tasks }], errors: [] },
        personalityId,
      )) {
        const caseTask = learningCaseTask(task);
        if (caseTask !== null) out.push(caseTask);
      }
    }
    return out;
  };
}

/** A checker's pass/fail is graded, not inferred, so it sits with a goal's command verdict. */
const EVAL_SIGNAL_CONFIDENCE = 0.9;

export interface EvalSignalReader {
  attempts(
    runId: string,
  ): Array<
    Pick<EvalAttemptRow, 'taskId' | 'split' | 'source' | 'attempt' | 'outcome' | 'createdAt'>
  >;
}

/**
 * The flywheel's reserved `eval` signal kind (U10, plan 02 Interfaces #1): one
 * session-level signal per scored train attempt of `runId`.
 *
 *  - Train only: an attempt is kept when `split === 'train'` and its source is
 *    not `public`; held-out, public and any other split are dropped.
 *  - `infra_error` gives no signal (D10: not the agent's outcome). `pass` is
 *    `success`; every other scored outcome (`fail`, `timeout`,
 *    `budget_exceeded`, `agent_error`) is `failure`.
 *  - `sessionId` is synthetic, `eval:<runId>:<taskId>`, with `messageId: null`.
 *  - Evidence is the task id, attempt and outcome only, never transcript or
 *    checker text, through `evidenceOf` (redacted, ≤ 200 characters).
 * Pinned by `eval-learning.test.ts` ('evalOutcomeSignals (U10)').
 *
 * NOT registered as a flywheel source (`extraSources`) on purpose: the labeller
 * reads real sessions from `sessions.db`, and eval attempts run in isolated
 * homes (D5, D8.2), so these ids name no session it can open. Registration
 * waits for the flywheel to accept session-less signals.
 */
export function evalOutcomeSignals(runId: string, reader: EvalSignalReader): OutcomeSignal[] {
  const out: OutcomeSignal[] = [];
  for (const row of reader.attempts(runId)) {
    if (row.split !== 'train' || row.source === 'public') continue;
    if (row.outcome === 'infra_error') continue;
    out.push({
      source: 'eval',
      sessionId: `eval:${runId}:${row.taskId}`,
      messageId: null,
      polarity: row.outcome === 'pass' ? 'success' : 'failure',
      confidence: EVAL_SIGNAL_CONFIDENCE,
      evidence: evidenceOf(`eval ${row.outcome}: ${row.taskId} (attempt ${row.attempt})`),
      observedAt: new Date(row.createdAt).toISOString(),
    });
  }
  return out;
}
