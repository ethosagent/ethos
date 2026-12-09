import type { MissionActor, MissionEvent } from '@ethosagent/types';

// How a question or FYI event is stored and read back (plan missions, Task 2.6a). Split out of
// `questions.ts` (size gate); that service is the only writer of these payloads.

/** One option on a question. `approve` marks the answers that mean yes. */
export interface QuestionOption {
  label: string;
  approve?: boolean;
}

/**
 * The longest question text kept. A tool approval's text carries the call's real arguments, so
 * it is never cut to fit a card: a text over this is stored cut, and then NO option approves
 * (`MissionDecisionService.ask`; pinned by `questions-binding.test.ts`).
 */
export const STORED_TEXT_MAX = 4000;
/** What a card shows in full (the card builder cuts a line at 300). Longer: approve on the web only. */
export const CARD_TEXT_FIT = 300;
export const LABEL_MAX = 40;
export const KEY_MAX = 64;
/** An approval is usable for this long after the owner gave it. Enforcer: `takeApproval`. */
export const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

/** Text as a card draws it: control and format characters (newlines, bidi overrides) become one space. */
export const flat = (s: string): string => s.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim();

export interface Parsed {
  text: string;
  options: QuestionOption[];
  recommended?: number;
  itemId?: string;
  parkedItem?: string;
  key?: string;
  undoActionId?: string;
  decided?: { index: number; label: string };
  /** The tool call this approves (`takeApproval` compares all of it). */
  tool?: string;
  argsSha?: string;
  grantVersion?: number;
  /** The version spec this signs off. */
  versionId?: string;
  specSha256?: string;
  /** Too long for a card: the card has no approving button, the web page and the CLI show it all. */
  webOnly?: boolean;
}

export function parse(e: MissionEvent): Parsed | null {
  try {
    const p = JSON.parse(e.payloadJson) as Record<string, unknown>;
    const options = Array.isArray(p.options)
      ? (p.options as unknown[]).flatMap((o): QuestionOption[] =>
          typeof o === 'object' &&
          o !== null &&
          typeof (o as { label?: unknown }).label === 'string'
            ? [
                {
                  label: (o as { label: string }).label,
                  ...((o as { approve?: unknown }).approve === true ? { approve: true } : {}),
                },
              ]
            : [],
        )
      : [];
    const str = (k: string): string | undefined =>
      typeof p[k] === 'string' ? (p[k] as string) : undefined;
    const decided = p.decided as { index?: unknown; label?: unknown } | undefined;
    return {
      text: str('text') ?? '',
      options,
      ...(typeof p.recommended === 'number' ? { recommended: p.recommended } : {}),
      ...(str('item_id') ? { itemId: str('item_id') } : {}),
      ...(str('parked_item') ? { parkedItem: str('parked_item') } : {}),
      ...(str('key') ? { key: str('key') } : {}),
      ...(str('undo_action_id') ? { undoActionId: str('undo_action_id') } : {}),
      ...(str('tool') ? { tool: str('tool') } : {}),
      ...(str('args_sha') ? { argsSha: str('args_sha') } : {}),
      ...(typeof p.grant_version === 'number' ? { grantVersion: p.grant_version } : {}),
      ...(str('version_id') ? { versionId: str('version_id') } : {}),
      ...(str('spec_sha256') ? { specSha256: str('spec_sha256') } : {}),
      ...(p.web_only === true ? { webOnly: true } : {}),
      ...(decided && typeof decided.index === 'number' && typeof decided.label === 'string'
        ? { decided: { index: decided.index, label: decided.label } }
        : {}),
    } as Parsed;
  } catch {
    return null;
  }
}

/** A `decision` row under a question or FYI: its `code`, whether it was an approving choice, who and when. */
export interface Verdict {
  code: string | null;
  approve: boolean;
  at: string;
  /** A refused tap's user. */
  user: string | null;
}

export const verdictOf = (e: MissionEvent): Verdict => {
  try {
    const p = JSON.parse(e.payloadJson) as { code?: unknown; approve?: unknown; user?: unknown };
    return {
      code: typeof p.code === 'string' ? p.code : null,
      approve: p.approve === true,
      at: e.at,
      user: typeof p.user === 'string' ? p.user : null,
    };
  } catch {
    return { code: null, approve: false, at: e.at, user: null };
  }
};

/** The rows that close a question: an owner's answer or skip, or YOLO's default (`auto_closed`). */
export const isClosing = (v: Verdict): boolean =>
  v.code === 'answered' || v.code === 'skipped' || v.code === 'auto_closed';

/**
 * The owner's answer to the newest QUESTION (never an FYI) in `events` whose key is `key` (already clipped): the
 * option index and the actor who chose it (`decide` admits owner actors only, so never `mission:*`). Null when no
 * such question exists, it is unanswered, or it was skipped. `MissionDecisionService.ownerAnswerOf` reads it.
 */
export function ownerAnswerIn(
  events: readonly MissionEvent[],
  key: string,
): { option: number; actor: MissionActor } | null {
  const question = events.filter((e) => e.kind === 'question' && parse(e)?.key === key).at(-1);
  if (question === undefined) return null;
  const row = events.find(
    (e) => e.kind === 'decision' && e.parentId === question.id && verdictOf(e).code === 'answered',
  );
  if (row === undefined) return null;
  try {
    const option = (JSON.parse(row.payloadJson) as { option?: unknown }).option;
    return typeof option === 'number' ? { option, actor: row.actor } : null;
  } catch {
    return null;
  }
}

/** The payload fields an answer and an override share. */
export const choicePayload = (index: number, chosen: QuestionOption) => ({
  option: index,
  label: chosen.label,
  approve: chosen.approve === true,
});

/** A mission's events, read once: the decision rows by parent id, and the events in order. */
export interface Thread {
  events: MissionEvent[];
  verdicts: Map<string, Verdict[]>;
}
