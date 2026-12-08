import { redactString } from '@ethosagent/safety-redact';

// The evidence pack a failed item's diagnosis reads (plan D1): what its goal recorded, read only through
// `DiagnoseReads` (bound over the goal store in wiring, `diagnoseReadsOf` in compose-missions-act.ts), every
// text redacted (`redactString` with the mission's patterns) and the whole pack held to `EVIDENCE_MAX_BYTES`.
// Nothing here writes. Pinned by `__tests__/diagnose-evidence.test.ts` (size cap, redaction).

/** The most bytes (UTF-8) a pack's rendered text holds. */
export const EVIDENCE_MAX_BYTES = 8 * 1024;
/** Failed tool calls and turn texts the pack keeps (the newest). */
const FAILED_TOOLS = 20;
const TURN_TEXTS = 3;
const TURN_MAX = 600;
const PLAN_MAX = 1_000;
const SIGNAL_MAX = 1_500;

/** One goal event, as the goal store returns it (`GoalStore.getEvents`). */
export interface DiagnoseGoalEvent {
  eventType: string;
  payload: Record<string, unknown>;
  createdAt: number;
}

/** What a diagnosis may read about a goal. Read only; wiring binds it to the goal store. */
export interface DiagnoseReads {
  goal(goalId: string): {
    status?: string | undefined;
    errorText?: string | null | undefined;
    planMd?: string | null | undefined;
    resumeCount?: number | undefined;
  } | null;
  events(goalId: string): readonly DiagnoseGoalEvent[];
  /**
   * The goal's attempts, oldest first, with each judged verdict (`GoalStore.getAttempts`): where a version's
   * verify goal names its failing checks (`failingChecks`, act/version-fix.ts). Absent: no per-check detail.
   */
  attempts?(goalId: string): ReadonlyArray<{ verdict: DiagnoseVerdict | null }>;
}

/** The part of a goal verdict a diagnosis reads: each check's id, outcome, gap and evidence. */
export interface DiagnoseVerdict {
  perCriterion: ReadonlyArray<{
    id: string;
    pass?: boolean;
    status?: string;
    gap?: string;
    evidence?: string;
  }>;
}

/**
 * One thing that ended or rejected an attempt, oldest first in `EvidencePack.signals`: an `error` event
 * (`code`), a `review_requested` / `verify_done` reason (`review`), a `complete_rejected` verdict
 * (`rejected`, with its `gaps` and `score`) or a `lock_violation`. `text` is redacted and clipped.
 */
export interface EvidenceSignal {
  kind: 'error' | 'review' | 'rejected' | 'lock_violation';
  code?: string;
  text: string;
  gaps?: string[];
  score?: number;
  at: number;
}

export interface EvidencePack {
  goalId: string;
  /** The goal was found; a missing goal is an empty pack (its diagnosis is `unknown`). */
  found: boolean;
  status?: string;
  /** The goal's `errorText`, redacted. */
  errorText?: string;
  /** The goal was resumed or interrupted by a runtime shutdown (`resumeCount`, the shutdown `errorText`). */
  restarted: boolean;
  signals: EvidenceSignal[];
  /** When the goal's first and newest events were written (ms); `undefined` with no events. */
  window?: { from: number; to: number };
  /** The rendered pack: every section above plus failed tools, turn texts and the plan; ≤ `EVIDENCE_MAX_BYTES`. */
  text: string;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** Cut `s` to at most `max` UTF-8 bytes, on a code point. */
export function clipBytes(s: string, max: number): string {
  const bytes = new TextEncoder().encode(s);
  if (bytes.length <= max) return s;
  let out = new TextDecoder().decode(bytes.slice(0, max));
  // A cut inside a multi-byte character decodes to U+FFFD at the end: drop it.
  while (out.endsWith('�')) out = out.slice(0, -1);
  return out;
}

const SHUTDOWN = /^(Interrupted: the runtime shut down|Held: )/;

/** Builds the pack for `goalId`. Read only; `redactPatterns` are the mission's extra patterns. */
export function buildEvidencePack(
  reads: DiagnoseReads,
  goalId: string,
  redactPatterns?: string[],
): EvidencePack {
  const clean = (s: string, max: number): string =>
    clipBytes(redactString(s, redactPatterns).trim(), max);
  const goal = reads.goal(goalId);
  const events = goal === null ? [] : reads.events(goalId);
  const signals: EvidenceSignal[] = [];
  const failedTools: string[] = [];
  const turns: string[] = [];
  let plan: string | undefined;
  for (const e of events) {
    const p = e.payload;
    const at = e.createdAt;
    switch (e.eventType) {
      case 'error': {
        const code = str(p.code);
        signals.push({
          kind: 'error',
          ...(code ? { code } : {}),
          text: clean(str(p.error) ?? '', SIGNAL_MAX),
          at,
        });
        break;
      }
      case 'review_requested':
      case 'verify_done': {
        const reason = str(p.reason);
        if (reason !== undefined)
          signals.push({ kind: 'review', text: clean(reason, SIGNAL_MAX), at });
        break;
      }
      case 'complete_rejected': {
        const gaps = Array.isArray(p.gaps)
          ? p.gaps.filter((g): g is string => typeof g === 'string').map((g) => clean(g, 600))
          : [];
        const score = typeof p.score === 'number' ? p.score : undefined;
        const reason = str(p.reason) ?? '';
        signals.push({
          kind: 'rejected',
          text: clean(gaps.length > 0 ? gaps.join('\n') : reason, SIGNAL_MAX),
          gaps,
          ...(score !== undefined ? { score } : {}),
          at,
        });
        break;
      }
      case 'lock_violation':
        signals.push({ kind: 'lock_violation', text: clean(str(p.detail) ?? '', SIGNAL_MAX), at });
        break;
      case 'tool_end':
        if (p.ok === false) failedTools.push(str(p.toolName) ?? 'tool');
        break;
      case 'turn_text':
        if (str(p.text)) turns.push(clean(str(p.text) ?? '', TURN_MAX));
        break;
      case 'plan_ready':
        plan = str(p.summary) ?? plan;
        break;
    }
  }
  // A verify_done carries the same reason as the review_requested next to it: keep one.
  const deduped = signals.filter(
    (s, i) =>
      s.kind !== 'review' || signals[i - 1]?.kind !== 'review' || signals[i - 1]?.text !== s.text,
  );
  const errorText = goal?.errorText ? clean(goal.errorText, SIGNAL_MAX) : undefined;
  const restarted = (goal?.resumeCount ?? 0) > 0 || SHUTDOWN.test(goal?.errorText ?? '');
  const planText = plan ?? goal?.planMd ?? undefined;
  const sections = [
    `Goal ${goalId}${goal?.status ? ` (${goal.status})` : ''}${goal === null ? ': not found' : ''}`,
    ...(errorText ? [`Error: ${errorText}`] : []),
    ...deduped.map(
      (s) =>
        `${s.kind}${s.code ? ` ${s.code}` : ''}${s.score !== undefined ? ` score ${s.score}` : ''}: ${s.text}`,
    ),
    ...(failedTools.length > 0
      ? [`Failed tools: ${failedTools.slice(-FAILED_TOOLS).join(', ')}`]
      : []),
    ...turns.slice(-TURN_TEXTS).map((t) => `Said: ${t}`),
    ...(planText ? [`Plan: ${clean(planText, PLAN_MAX)}`] : []),
  ];
  const first = events[0];
  const last = events.at(-1);
  return {
    goalId,
    found: goal !== null,
    ...(goal?.status ? { status: goal.status } : {}),
    ...(errorText ? { errorText } : {}),
    restarted,
    signals: deduped,
    ...(first && last ? { window: { from: first.createdAt, to: last.createdAt } } : {}),
    text: clipBytes(sections.join('\n'), EVIDENCE_MAX_BYTES),
  };
}
