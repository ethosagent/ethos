import type { MissionEvent } from '@ethosagent/types';
import { payloadOf } from '../event-payload';
import { oneLine } from '../think/model-text';
import {
  CHECK_SETUP_REDRAFTS,
  CHECK_SETUP_RULE,
  type CheckSetup,
  checkSetupFailure,
} from './check-setup';
import type { EvidenceSignal } from './diagnose-evidence';
import { COST_CAP_TEXT_PREFIX } from './goal-ended';

// Self-diagnosis (plan D1): before the mission retries a failed item it classifies why the goal failed, from
// the goal's evidence pack (`diagnose-evidence.ts`), with deterministic rules only (no model call; the model
// fallback is D2). The first rule that matches the NEWEST signal wins, then older signals are tried; nothing
// matching is `unknown`, which blocks with the evidence (never a question) unless the model fallback (D2,
// `diagnose-model.ts`) answers. Pinned by `__tests__/diagnose.test.ts` (one case per rule, with past-run strings
// verbatim).

export type DiagnosisCause = 'ethos_bug' | 'environment' | 'agent_code' | 'spec' | 'unknown';
/**
 * `retry` with the diagnosis in the brief; `park` as an Ethos bug with a loud alert; `block` with the fix;
 * `split` the item into its `split` parts (`splitItem`, act/split-item.ts).
 */
export type DiagnosisAction = 'retry' | 'park' | 'block' | 'split';

/** One part a `split` diagnosis replaces the item with: one line each, clipped (`SPLIT_TITLE_MAX`, `SPLIT_BODY_MAX`). */
export interface SplitPart {
  title: string;
  body: string;
}
/** The most parts an item is split into. */
export const MAX_SPLIT = 3;
export const SPLIT_TITLE_MAX = 100;
export const SPLIT_BODY_MAX = 1_500;

const CAUSES: readonly DiagnosisCause[] = [
  'ethos_bug',
  'environment',
  'agent_code',
  'spec',
  'unknown',
];
const ACTIONS: readonly DiagnosisAction[] = ['retry', 'park', 'block', 'split'];

/** Diagnoses an item gets (counted ones); after them it blocks with `diagnosis_exhausted`. */
export const DIAGNOSIS_CAP = 3;
/** The longest evidence excerpt a diagnosis stores. */
export const EXCERPT_MAX = 300;

/** The fix every Ethos-bug park names (`ethos_bug_suspected`). */
export const ETHOS_BUG_FIX = 'file the evidence; Retry item when fixed';

/** The owner-facing words of an Ethos-bug park (the `ethos_bug_suspected` sentence and its alert). */
export const ethosBugSentence = (summary: string, goalId: string, excerpt: string): string =>
  `This looks like an Ethos bug: ${summary}. Goal: /goals/${goalId}. Evidence: ${excerpt}. Report it, then Retry.`;

export interface Diagnosis {
  cause: DiagnosisCause;
  /** The rule that matched (`RULES` names), or `none`. */
  rule: string;
  summary: string;
  fix?: string;
  action: DiagnosisAction;
  ethosBug: boolean;
  /** False: this diagnosis does not spend one of the item's `DIAGNOSIS_CAP` (an abort an owner pause or a restart explains). */
  counted: boolean;
  /** The matched signal's text, one line, at most `EXCERPT_MAX` (already redacted by the pack). */
  excerpt: string;
  /** With action `split`: the 1 to `MAX_SPLIT` parts that replace the item. */
  split?: SplitPart[];
}

export interface ClassifyInput {
  /** The pack's signals, oldest first. */
  signals: readonly EvidenceSignal[];
  /** An owner pause, a host shutdown or a server restart is recorded in the goal's window. */
  interrupted: boolean;
  /** The rules of this item's earlier diagnoses, oldest first. */
  previous?: readonly string[];
  /**
   * YOLO and an earlier goal of this mission failed (`ownAbandonedGoal`, goal-ended.ts): a `seed_folder_diverged`
   * is the mission's own leftovers, which the seed moves out (`strandLeftovers`, wiring), so it is a free retry.
   */
  ownSeedLeftovers?: boolean;
  /**
   * The goal's last verdict's failing checks, `<id>: <gap>` (`failingChecks`, act/version-fix.ts). When no rule
   * matched a signal, they are the cause: the checks still failed (rule `failing_checks`, a retry), never `unknown`.
   */
  failingChecks?: readonly string[];
  /**
   * The setup refusal in the goal's failing checks, read unclipped (`checkSetupOf`, act/check-setup.ts). Absent, the
   * rejected signals' gaps are searched. A `failing_checks` diagnosis with one becomes `CHECK_SETUP_RULE`.
   */
  checkSetup?: CheckSetup;
}

type Verdict = Omit<Diagnosis, 'excerpt' | 'counted'> & { counted?: boolean };

const bug = (rule: string, summary: string): Verdict => ({
  cause: 'ethos_bug',
  rule,
  summary,
  fix: ETHOS_BUG_FIX,
  action: 'park',
  ethosBug: true,
});
const env = (rule: string, summary: string, fix: string): Verdict => ({
  cause: 'environment',
  rule,
  summary,
  fix,
  action: 'block',
  ethosBug: false,
});

/** Environment failures an error signal's text can show (never a gap or review reason, `ruleFor`); first match wins. */
const ENVIRONMENT: ReadonlyArray<[RegExp, () => Verdict]> = [
  [
    /\b401\b|unauthori[sz]ed|invalid (api )?key|incorrect api key|authentication (failed|error)|permission denied \(publickey\)|(missing|no) credentials/i,
    () =>
      env(
        'credentials',
        'a credential was refused or missing',
        'check the provider or git credentials (config.yaml, the secrets vault), then Retry',
      ),
  ],
  [
    /docker daemon|Cannot connect to the Docker|box_unavailable|box_probe_failed|sandbox (is )?unavailable/i,
    () =>
      env(
        'sandbox_unavailable',
        'the goal box (Docker or the sandbox provider) could not be reached',
        'start Docker or the sandbox provider and run `ethos missions preflight`, then Retry',
      ),
  ],
  [
    /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ECONNRESET|network is unreachable|getaddrinfo|could not resolve host/i,
    () =>
      env(
        'network',
        'the goal could not reach the network',
        "allow the host in the mission's network grant, or check the box's network, then Retry",
      ),
  ],
  [
    /command not found|spawn \S+ ENOENT|gyp ERR!/i,
    () =>
      env(
        'missing_tool',
        'a tool or native build toolchain the goal needs is missing in the box',
        'install the missing tool in the goal box image (or pick a dependency with no native build), then Retry',
      ),
  ],
];

/** Dependency manifests, lockfiles and runner configs: what A moved out of `test_infra_changed` (`infraFlags`). */
const DEPS_OR_CONFIG =
  /(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|go\.sum|pyproject\.toml|requirements[^/]*\.txt|pytest\.ini|setup\.cfg|tox\.ini|conftest\.py|\.npmrc|tsconfig[^/]*\.json|(jest|vitest|vite|babel|mocha|karma)\.config\.[cm]?[jt]s(on)?)$/;

/** The files a `test_infra_changed: ...` reason names: `<x> changed: <file>` and `test infra changed: <file> (<glob>)`. */
export function infraFiles(reason: string): string[] {
  const body = reason.replace(/^test_infra_changed:\s*/, '');
  return body
    .split(';')
    .map((part) => /changed:\s*(\S+)/.exec(part.trim())?.[1] ?? '')
    .filter((f) => f !== '');
}

function infraVerdict(text: string, previous: readonly string[]): Verdict {
  const files = infraFiles(text);
  if (files.length > 0 && files.every((f) => DEPS_OR_CONFIG.test(f))) {
    return bug(
      'infra_false_positive',
      `the verifier called a dependency or config change tampering (${files.join(', ')})`,
    );
  }
  const named = files.length > 0 ? files.join(', ') : 'the locked test files';
  if (previous.some((r) => r === 'locked_file_changed' || r === 'locked_file_changed_again')) {
    return {
      cause: 'agent_code',
      rule: 'locked_file_changed_again',
      summary: `the goal changed locked files again after it was told not to (${named})`,
      fix: `change the item's brief or its checks so the work need not touch ${named}, then Retry`,
      action: 'block',
      ethosBug: false,
    };
  }
  return {
    cause: 'agent_code',
    rule: 'locked_file_changed',
    summary: `the goal changed locked files (${named})`,
    fix: `do not edit the locked files: ${named}`,
    action: 'retry',
    ethosBug: false,
  };
}

/**
 * The `too_big` rule's parts: the newest rejected verdict's gaps in up to `MAX_SPLIT` contiguous groups, one part
 * each ("make these checks pass"). Fewer than two gaps is no split (the rule falls through to `weak_spec`).
 */
export function splitByGaps(signals: readonly EvidenceSignal[]): SplitPart[] {
  const gaps = [...signals]
    .reverse()
    .find((s) => s.kind === 'rejected' && (s.gaps?.length ?? 0) > 0)?.gaps;
  if (gaps === undefined || gaps.length < 2) return [];
  const k = Math.min(MAX_SPLIT, gaps.length);
  const size = Math.ceil(gaps.length / k);
  const parts: SplitPart[] = [];
  for (let i = 0; i < gaps.length; i += size) {
    const group = gaps.slice(i, i + size);
    parts.push({
      title: oneLine(`part ${parts.length + 1}: ${group[0] ?? ''}`, SPLIT_TITLE_MAX),
      body: oneLine(`Make these checks pass: ${group.join('; ')}`, SPLIT_BODY_MAX),
    });
  }
  return parts;
}

/** A command check's output-expectation gap (`evaluateMatcher` in goal-verifier/matcher.ts, `subject` stdout/stderr). */
const OUTPUT_EXPECTATION_GAP =
  /: (?:stdout|stderr) must (?:contain|equal|match regex) .* but does not/;
/** Real failures in a gap's output tail: a nonzero fail count (`# fail 2`, `fail 1`, `3 failed`) or a TAP `not ok`. */
const OUTPUT_SHOWS_FAILURES =
  /\bfail(?:ed|ures?)?\b\W{0,3}[1-9]\d*|\b[1-9]\d*\s+(?:failed|failing)\b|\bnot ok\b/i;

/**
 * True when every gap is an output expectation that failed after the exit code matched (the verifier checks the
 * exit code first, so such a gap means the command exited as expected) and no tail shows a real failure: the
 * locked check is wrong, not the code. Pinned by `__tests__/diagnose.test.ts` (`output_expectation_mismatch`).
 */
function isOutputExpectationMismatch(gaps: readonly string[]): boolean {
  return (
    gaps.length > 0 &&
    gaps.every(
      // The first line holds the locked expected text, which may itself say "fail 1": only the tail is output.
      (g) =>
        OUTPUT_EXPECTATION_GAP.test(g) &&
        !OUTPUT_SHOWS_FAILURES.test(g.split('\n').slice(1).join('\n')),
    )
  );
}

function ruleFor(s: EvidenceSignal, input: ClassifyInput): Verdict | undefined {
  const text = s.text;
  if (s.code === 'mission_seed_failed' || text.startsWith('mission_seed_failed')) {
    if (input.ownSeedLeftovers === true && text.includes('seed_folder_diverged')) {
      // Bounded by `AUTO_RETRIES` (`act`, retry-failed.ts), counted or not.
      return {
        cause: 'environment',
        rule: 'seed_own_leftovers',
        summary: "the workspace folder still held files from the mission's own failed goal",
        fix: "nothing: the mission moves its failed goal's leftover files out of its folder and retries",
        action: 'retry',
        ethosBug: false,
        counted: false,
      };
    }
    return text.includes('seed_folder_not_empty')
      ? env(
          'seed_folder_not_empty',
          'the workspace folder already holds files the goal did not start from',
          'empty or rename the workspace folder, or set `workspace.folder` in the mission file, then Retry',
        )
      : env(
          'seed_blocked',
          'the goal box could not be seeded from the workspace',
          'clear the listed files from the workspace folder or run `ethos missions preflight`, then Retry',
        );
  }
  // Finding 3: a rejected gap or a review reason quotes the work's own output (an auth item's tests print
  // "401 Unauthorized" by design), so only an error signal is matched against ENVIRONMENT; `environmentFix`
  // (`failedTarget`) reads the matched signal's text, so it never takes a host from a gap either.
  const quotesWork = s.kind === 'rejected' || s.kind === 'review';
  const credentials = ENVIRONMENT[0];
  if (!quotesWork && credentials?.[0].test(text)) return credentials[1]();
  if (s.code === 'llm_error' || /Responses API stream error/.test(text)) {
    return bug(
      'provider_stream_error',
      `the model provider's stream failed ("${oneLine(text, 120)}")`,
    );
  }
  if (s.code === 'unresolved_session' || text.includes('no mission resolves')) {
    return bug(
      'unresolved_session',
      'the mission goal lost its mission (no mission resolves its session)',
    );
  }
  if (s.kind === 'lock_violation' || text.startsWith('lock_violation:')) {
    return bug(
      'baseline_lock_mismatch',
      "the runner's own workspace baseline did not match the lock",
    );
  }
  if (s.code === 'aborted' || text === 'Aborted') {
    return input.interrupted
      ? {
          cause: 'environment',
          rule: 'aborted_by_pause',
          summary: 'the goal was stopped by an owner pause or a restart',
          fix: 'nothing: the mission retries it',
          action: 'retry',
          ethosBug: false,
          counted: false,
        }
      : bug(
          'aborted_unexplained',
          'the goal was aborted with no pause, shutdown or restart recorded',
        );
  }
  if (text.startsWith('test_infra_changed:')) return infraVerdict(text, input.previous ?? []);
  if (/unverifiable rubric item/.test(text)) {
    return env(
      'no_judge_model',
      'no judge model could score the rubric, so the checks gave nothing to act on',
      'configure a cross-family judge model in config.yaml, then Retry',
    );
  }
  if (/too many failing checks|\btoo (big|large)\b/i.test(text)) {
    const split = splitByGaps(input.signals);
    if (split.length >= 2) {
      return {
        cause: 'spec',
        rule: 'too_big',
        summary: 'the item is too big for one goal: too many of its checks failed at once',
        fix: `split it into ${split.length} items, each owning a group of the failing checks`,
        action: 'split',
        ethosBug: false,
        split,
      };
    }
  }
  if (/weak_spec|no strong check|missing outcome|contested|too many failing checks/i.test(text)) {
    return {
      cause: 'spec',
      rule: 'weak_spec',
      summary: "the item's checks cannot prove its outcome",
      fix: "draft at least one executable test check that proves the item's outcome",
      action: 'retry',
      ethosBug: false,
    };
  }
  if (!quotesWork) {
    for (const [pattern, verdict] of ENVIRONMENT.slice(1)) if (pattern.test(text)) return verdict();
  }
  if (s.code === 'budget_exceeded') {
    return env(
      'goal_budget',
      'the goal hit its spending ceiling',
      'raise `grant.spend.usd_per_goal` in the mission file, then Retry',
    );
  }
  if (s.kind === 'rejected' && isOutputExpectationMismatch(s.gaps ?? [])) {
    return {
      cause: 'spec',
      rule: 'output_expectation_mismatch',
      summary:
        'the command exited 0 and its tests passed, but the check expects output it never prints',
      fix: "redraft the check's output expectation to match what the command prints (or drop it and rely on the exit code)",
      action: 'retry',
      ethosBug: false,
    };
  }
  if (s.kind === 'rejected' && (s.gaps?.length ?? 0) > 0) {
    return {
      cause: 'agent_code',
      rule: 'failing_checks',
      summary: 'its checks still failed when its attempts ran out',
      fix: `make the failing checks pass: ${oneLine(s.gaps?.[0] ?? '', 200)}`,
      action: 'retry',
      ethosBug: false,
    };
  }
  if (s.kind === 'rejected' && s.score === 0) {
    return bug('verifier_no_gaps', 'the verifier scored 0 and named nothing to fix');
  }
  return undefined;
}

/**
 * A failing check whose own setup failed (act/check-setup.ts): the checks are redrafted (`retry` with the setup note
 * in the next brief), at most `CHECK_SETUP_REDRAFTS` times, then a `block`. An Ethos bug when the drafted-check lint
 * covers the refusal (`lintable`), but never a park: a fresh draft passes the lint.
 */
export function checkSetupVerdict(
  setup: CheckSetup,
  previous: readonly string[],
): Omit<Diagnosis, 'counted' | 'excerpt'> {
  const spent = previous.filter((r) => r === CHECK_SETUP_RULE).length >= CHECK_SETUP_REDRAFTS;
  return {
    cause: 'spec',
    rule: CHECK_SETUP_RULE,
    summary: `a check's own setup failed before its tests ran (${setup.line})`,
    fix: spent
      ? `redraft the checks so they need no root (no sudo, su, apt-get or playwright --with-deps): they failed in setup ${CHECK_SETUP_REDRAFTS + 1} times, then Retry`
      : 'redraft the checks without root-only setup (no sudo, su, apt-get or playwright --with-deps) and run them again',
    action: spent ? 'block' : 'retry',
    ethosBug: setup.lintable,
  };
}

/**
 * The diagnosis of one goal's evidence: the newest signal a rule matches, else `unknown`. A `failing_checks` result
 * whose checks failed in their own setup is `CHECK_SETUP_RULE` instead (`checkSetupVerdict`). Pure.
 */
export function classifyFailure(input: ClassifyInput): Diagnosis {
  const d = classifyByRules(input);
  if (d.rule !== 'failing_checks') return d;
  const setup =
    input.checkSetup ??
    checkSetupFailure(
      input.signals.filter((s) => s.kind === 'rejected').flatMap((s) => s.gaps ?? [s.text]),
    );
  if (setup === undefined) return d;
  return {
    ...checkSetupVerdict(setup, input.previous ?? []),
    counted: true,
    excerpt: oneLine(setup.line, EXCERPT_MAX),
  };
}

function classifyByRules(input: ClassifyInput): Diagnosis {
  for (const s of [...input.signals].reverse()) {
    const v = ruleFor(s, input);
    if (v !== undefined) {
      return { ...v, counted: v.counted ?? true, excerpt: oneLine(s.text, EXCERPT_MAX) };
    }
  }
  // A review reason (`runner_config_changed: ...`) matches no rule, yet the verdict names the checks that failed.
  const failing = input.failingChecks ?? [];
  if (failing.length > 0) {
    return {
      cause: 'agent_code',
      rule: 'failing_checks',
      summary: 'its checks still failed when its attempts ran out',
      fix: `make the failing checks pass: ${oneLine(failing[0] ?? '', 200)}`,
      action: 'retry',
      ethosBug: false,
      counted: true,
      excerpt: oneLine(failing.join('; '), EXCERPT_MAX),
    };
  }
  const newest = input.signals.at(-1);
  return {
    cause: 'unknown',
    rule: 'none',
    summary: 'no rule matched what the goal recorded',
    fix: 'read the goal, then Retry the item or reject it',
    action: 'block',
    ethosBug: false,
    counted: true,
    excerpt: oneLine(newest?.text ?? 'the goal recorded no error', EXCERPT_MAX),
  };
}

/** An `item_diagnosed` payload as stored (`writeDiagnosis`). */
export interface StoredDiagnosis {
  item_id: string;
  goal_id: string;
  cause: DiagnosisCause;
  rule: string;
  summary: string;
  evidence_excerpt: string;
  action: DiagnosisAction;
  fix?: string;
  ethos_bug: boolean;
  counted: boolean;
  /** With action `split`: the parts (`splitItem`), so a later owner answer can carry the split out. */
  split?: SplitPart[];
  /** The goal's failing checks, `<id>: <gap>`, verbatim but one line each (`writeDiagnosis`); the next brief lists them. */
  gaps?: string[];
}

/** The longest failing-check line a diagnosis keeps, and how many. */
export const GAP_MAX = 600;
export const GAPS_KEPT = 5;

/** The stored `split` parts, each re-checked as one-line clipped text; anything else is dropped. */
function splitOf(v: unknown): SplitPart[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const parts = v
    .filter(
      (p): p is SplitPart =>
        typeof p === 'object' &&
        p !== null &&
        typeof Reflect.get(p, 'title') === 'string' &&
        typeof Reflect.get(p, 'body') === 'string',
    )
    .slice(0, MAX_SPLIT)
    .map((p) => ({
      title: oneLine(p.title, SPLIT_TITLE_MAX),
      body: oneLine(p.body, SPLIT_BODY_MAX),
    }));
  return parts.length > 0 ? parts : undefined;
}

/** The `refId` of the diagnosis of `itemId`'s goal `goalId`: one per goal. */
export const diagnosisRef = (itemId: string, goalId: string): string =>
  `diagnose:${itemId}:${goalId}`;

/** Every diagnosis of `itemId`, oldest first. */
export function diagnosesOf(events: readonly MissionEvent[], itemId: string): StoredDiagnosis[] {
  const out: StoredDiagnosis[] = [];
  for (const e of events) {
    if (e.kind !== 'item_diagnosed') continue;
    const p = payloadOf(e);
    if (p.item_id !== itemId || typeof p.goal_id !== 'string' || typeof p.rule !== 'string') {
      continue;
    }
    const split = splitOf(p.split);
    const gaps = Array.isArray(p.gaps)
      ? p.gaps
          .filter((g): g is string => typeof g === 'string')
          .slice(0, GAPS_KEPT)
          .map((g) => oneLine(g, GAP_MAX))
      : [];
    out.push({
      item_id: itemId,
      goal_id: p.goal_id,
      cause: CAUSES.find((c) => c === p.cause) ?? 'unknown',
      rule: p.rule,
      summary: typeof p.summary === 'string' ? p.summary : '',
      evidence_excerpt: typeof p.evidence_excerpt === 'string' ? p.evidence_excerpt : '',
      // A split with no parts to split into is a block: nothing could carry it out.
      action:
        p.action === 'split' && split === undefined
          ? 'block'
          : (ACTIONS.find((a) => a === p.action) ?? 'block'),
      ...(typeof p.fix === 'string' ? { fix: p.fix } : {}),
      ethos_bug: p.ethos_bug === true,
      // A `goal_budget` block an older build wrote on a cost-cap stop is a wait for budget (`budget-stop.ts`).
      counted:
        p.counted !== false && !(p.rule === 'goal_budget' && capStopExcerpt(p.evidence_excerpt)),
      ...(split !== undefined ? { split } : {}),
      ...(gaps.length > 0 ? { gaps } : {}),
    });
  }
  return out;
}

const capStopExcerpt = (v: unknown): boolean =>
  typeof v === 'string' && v.startsWith(COST_CAP_TEXT_PREFIX);

/** The diagnoses that spend the cap. */
export const countedDiagnoses = (events: readonly MissionEvent[], itemId: string): number =>
  diagnosesOf(events, itemId).filter((d) => d.counted).length;

/**
 * True when an owner pause (`state_changed`, `reason_code` `owner_paused`) was recorded between `from` and
 * `to` (ms, with a minute of slack after `to`): the goal's window. A host shutdown or restart is the pack's
 * own `restarted` (the goal's `resumeCount` or its shutdown `errorText`).
 */
export function ownerPausedIn(events: readonly MissionEvent[], from: number, to: number): boolean {
  return events.some((e) => {
    if (e.kind !== 'state_changed') return false;
    const at = Date.parse(e.at);
    return at >= from && at <= to + 60_000 && payloadOf(e).reason_code === 'owner_paused';
  });
}
