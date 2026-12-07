import type {
  Constitution,
  Mission,
  MissionActor,
  MissionEvent,
  MissionStoreNoUpdate,
} from '@ethosagent/types';
import { MAX_OPTIONS } from '@ethosagent/types';
import { clipText } from '../act/text-limits';
import { isOwnerActor, missionActor } from '../actor';
import type { MissionStateMachine } from '../state-machine';
import { yoloActive } from '../yolo-active';
import type { MissionAudit } from './audit';

// Questions and FYIs (plan missions, Task 2.6a). A question is a `question` event; the owner's
// answer is a `decision` child of it. Nothing here blocks: the mission goes on with its other items.
//
// - standard mode: `ask` appends the question, parks the ONE item it names (`parked`, through
//   `MissionStateMachine.parkBacklogForQuestion`) and hands a card to the delivery port. The owner
//   answers through `decide` (web, CLI and a card tap all call it); an approving answer resumes the
//   item and arms a one-shot approval for the call that was refused (`takeApproval`).
// - YOLO (mission mode `yolo` AND `missions.allowYolo`): `ask` never waits. It appends an `fyi`, applies
//   the default option as a `decision` by `mission:auto`, parks nothing, and the owner may override
//   later: `decide` on the FYI undoes the default's ledger action first, then records the choice.
//   Enforcer: `ask`; pinned by `__tests__/mission-yolo-never-waits.test.ts` and `questions.test.ts`.
// - `decide` is for owner actors only (`isOwnerActor`; `owner_required`). WHO an `owner:<platform>:<id>`
//   is, is the calling surface's job: `createMissionCardTapPort` (apps/ethos/src/lib/mission-wiring.ts)
//   for taps, `WEB_ADMIN_ACTOR` for the web, the literal `cli` for the CLI.
//
// Limitations: two processes answering one question at the same instant can both append a decision
// (the audit has no unique key); `open` and `decide` read the first. A question is delivered once,
// best effort, through the port; if that fails the question is still open and visible in the web
// mission page, the local inbox and `ethos missions show`.

/** One option on a question. `approve` marks the answers that mean yes. */
export interface QuestionOption {
  label: string;
  approve?: boolean;
}

export interface AskInput {
  missionId: string;
  text: string;
  options: QuestionOption[];
  /** The option a YOLO mission applies and a card highlights. Default: the first `approve` option, else 0. */
  recommended?: number;
  /** The backlog item to park while the question is open (standard mode only). */
  itemId?: string;
  /** What the waiting sentence names. Default: the item's title. */
  parkedItem?: string;
  /** Dedupes: a second open question with this key is the same question. */
  key?: string;
  /** The ledger action the default option performed; the owner's override undoes it. */
  undoActionId?: string;
}

export type AskResult =
  | { kind: 'asked'; questionId: string; created: boolean }
  | { kind: 'fyi'; fyiId: string; applied: number; label: string }
  | { kind: 'refused'; code: string };

export interface OpenQuestion {
  id: string;
  missionId: string;
  text: string;
  options: QuestionOption[];
  recommended?: number;
  itemId?: string;
  /** The item the waiting sentence names. */
  parkedItem?: string;
  key?: string;
  at: string;
}

export type DecideInput = { questionId: string; option: number | 'skip'; actor: MissionActor };

export type DecideResult =
  | { ok: true; kind: 'answered' | 'skipped' | 'overridden'; label?: string; undone?: string }
  | { ok: false; code: string };

/** What a card needs; structurally the gateway's `MissionCardInput` for `question` and `fyi`. */
export type QuestionDelivery =
  | {
      kind: 'question';
      missionId: string;
      title: string;
      questionId: string;
      text: string;
      options: Array<{ label: string }>;
      recommended?: number;
      parkedItem?: string;
    }
  | {
      kind: 'fyi';
      missionId: string;
      title: string;
      text: string;
      decided: string;
      reasoning?: string;
      undoActionId?: string;
      /** The FYI event: a card's Undo answers it through `decide`. */
      fyiId: string;
    };

export interface MissionDecisionDeps {
  store: Pick<MissionStoreNoUpdate, 'getMission' | 'getEvent' | 'listEvents' | 'listBacklog'>;
  audit: Pick<MissionAudit, 'append'>;
  machine: Pick<MissionStateMachine, 'parkBacklogForQuestion' | 'resumeParkedBacklog'>;
  /** Read per call, so turning `missions.allowYolo` off takes effect on the next question. */
  constitution: () => Promise<Constitution>;
  /** Reverts a ledger action (`MissionActionLedger.undo`); absent, an override that needs it fails `undo_unavailable`. */
  undo?: (
    actionId: string,
    actor: MissionActor,
  ) => Promise<{ ok: true } | { ok: false; code: string }>;
  /** Sends the card to the owner channel. Best effort: a throw never undoes the question. */
  deliver?: (mission: Mission, card: QuestionDelivery) => Promise<void>;
}

const TEXT_MAX = 300;
const LABEL_MAX = 40;
const KEY_MAX = 64;

interface Parsed {
  text: string;
  options: QuestionOption[];
  recommended?: number;
  itemId?: string;
  parkedItem?: string;
  key?: string;
  undoActionId?: string;
  decided?: { index: number; label: string };
}

function parse(e: MissionEvent): Parsed | null {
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
      ...(decided && typeof decided.index === 'number' && typeof decided.label === 'string'
        ? { decided: { index: decided.index, label: decided.label } }
        : {}),
    } as Parsed;
  } catch {
    return null;
  }
}

/** A `decision` row under a question or FYI: its `code` and whether it was an approving choice. */
interface Verdict {
  code: string | null;
  approve: boolean;
}

const verdictOf = (e: MissionEvent): Verdict => {
  try {
    const p = JSON.parse(e.payloadJson) as { code?: unknown; approve?: unknown };
    return { code: typeof p.code === 'string' ? p.code : null, approve: p.approve === true };
  } catch {
    return { code: null, approve: false };
  }
};

const isClosing = (v: Verdict): boolean => v.code === 'answered' || v.code === 'skipped';

/** The payload fields an answer and an override share. */
const choicePayload = (index: number, chosen: QuestionOption) => ({
  option: index,
  label: chosen.label,
  approve: chosen.approve === true,
});

/** A mission's events, read once: the decision rows by parent id, and the events in order. */
interface Thread {
  events: MissionEvent[];
  verdicts: Map<string, Verdict[]>;
}

export class MissionDecisionService {
  readonly #deps: MissionDecisionDeps;

  constructor(deps: MissionDecisionDeps) {
    this.#deps = deps;
  }

  #thread(missionId: string): Thread {
    const events = this.#deps.store.listEvents(missionId);
    const verdicts = new Map<string, Verdict[]>();
    for (const e of events) {
      if (e.kind !== 'decision' || e.parentId === null) continue;
      const list = verdicts.get(e.parentId) ?? [];
      list.push(verdictOf(e));
      verdicts.set(e.parentId, list);
    }
    return { events, verdicts };
  }

  /** The decision rows under one event (one read of its mission's events). */
  #verdictsOf(e: MissionEvent): Verdict[] {
    return this.#thread(e.missionId).verdicts.get(e.id) ?? [];
  }

  /** Every question of the mission nobody has answered or skipped, oldest first. */
  open(missionId: string): OpenQuestion[] {
    const { events, verdicts } = this.#thread(missionId);
    const out: OpenQuestion[] = [];
    for (const e of events) {
      if (e.kind !== 'question' || (verdicts.get(e.id) ?? []).some(isClosing)) continue;
      const q = parse(e);
      if (q === null) continue;
      out.push({ id: e.id, missionId, at: e.at, ...q });
    }
    return out;
  }

  async ask(input: AskInput): Promise<AskResult> {
    const constitution = await this.#deps.constitution();
    const { store, audit } = this.#deps;
    const mission = store.getMission(input.missionId);
    if (mission === null) return { kind: 'refused', code: 'mission_not_found' };
    if (mission.state === 'stopped' || mission.state === 'ended') {
      return { kind: 'refused', code: `mission_${mission.state}` };
    }
    const options = input.options.slice(0, MAX_OPTIONS).map((o) => ({
      label: clipText(o.label, LABEL_MAX),
      ...(o.approve === true ? { approve: true } : {}),
    }));
    if (options.length === 0) return { kind: 'refused', code: 'no_options' };
    const first = options.findIndex((o) => o.approve === true);
    const picked = input.recommended ?? Math.max(first, 0);
    const recommended = picked >= 0 && picked < options.length ? picked : 0;
    const text = clipText(input.text, TEXT_MAX);
    const itemTitle =
      input.itemId === undefined
        ? undefined
        : store.listBacklog(input.missionId).find((i) => i.id === input.itemId)?.title;
    const parkedItem = input.parkedItem ?? itemTitle;
    const base = {
      text,
      options,
      recommended,
      ...(input.itemId !== undefined ? { item_id: input.itemId } : {}),
      ...(parkedItem !== undefined ? { parked_item: clipText(parkedItem, TEXT_MAX) } : {}),
      ...(input.key !== undefined ? { key: clipText(input.key, KEY_MAX) } : {}),
    };

    if (yoloActive(mission.mode, constitution)) {
      const chosen = options[recommended];
      if (chosen === undefined) return { kind: 'refused', code: 'no_options' };
      const fyi = audit.append({
        missionId: input.missionId,
        kind: 'fyi',
        actor: 'mission:auto',
        payload: {
          ...base,
          code: 'decided_for_you',
          decided: { index: recommended, label: chosen.label },
          ...(input.undoActionId !== undefined ? { undo_action_id: input.undoActionId } : {}),
        },
      });
      audit.append({
        missionId: input.missionId,
        kind: 'decision',
        actor: 'mission:auto',
        parentId: fyi.id,
        payload: {
          code: 'default_applied',
          option: recommended,
          label: chosen.label,
          approve: chosen.approve === true,
          alternatives: options.map((o) => o.label),
        },
      });
      await this.#deliver(mission, {
        kind: 'fyi',
        missionId: mission.id,
        title: mission.title,
        text,
        decided: chosen.label,
        ...(input.undoActionId !== undefined ? { undoActionId: input.undoActionId } : {}),
        fyiId: fyi.id,
      });
      return { kind: 'fyi', fyiId: fyi.id, applied: recommended, label: chosen.label };
    }

    if (input.key !== undefined) {
      const key = clipText(input.key, KEY_MAX);
      const dup = this.open(input.missionId).find((q) => q.key === key);
      if (dup !== undefined) return { kind: 'asked', questionId: dup.id, created: false };
    }
    const question = audit.append({
      missionId: input.missionId,
      kind: 'question',
      actor: missionActor(input.missionId),
      payload: base,
    });
    if (input.itemId !== undefined) {
      try {
        this.#deps.machine.parkBacklogForQuestion(
          input.missionId,
          input.itemId,
          missionActor(input.missionId),
        );
      } catch {
        // The question stands without the park: the item was not one the mission could park.
      }
    }
    await this.#deliver(mission, {
      kind: 'question',
      missionId: mission.id,
      title: mission.title,
      questionId: question.id,
      text,
      options: options.map((o) => ({ label: o.label })),
      recommended,
      ...(parkedItem !== undefined ? { parkedItem: clipText(parkedItem, TEXT_MAX) } : {}),
    });
    return { kind: 'asked', questionId: question.id, created: true };
  }

  async #deliver(mission: Mission, card: QuestionDelivery): Promise<void> {
    if (this.#deps.deliver === undefined) return;
    try {
      await this.#deps.deliver(mission, card);
    } catch {
      // Best effort: the question is stored and shown on every surface that lists open questions.
    }
  }

  async decide(input: DecideInput): Promise<DecideResult> {
    const { store, audit, machine } = this.#deps;
    if (!isOwnerActor({ id: input.actor })) return { ok: false, code: 'owner_required' };
    const event = store.getEvent(input.questionId);
    if (event === null || (event.kind !== 'question' && event.kind !== 'fyi')) {
      return { ok: false, code: 'question_not_found' };
    }
    const mission = store.getMission(event.missionId);
    if (mission === null) return { ok: false, code: 'mission_not_found' };
    if (mission.state === 'stopped' || mission.state === 'ended') {
      return { ok: false, code: `mission_${mission.state}` };
    }
    const q = parse(event);
    if (q === null) return { ok: false, code: 'question_unreadable' };

    if (event.kind === 'question') {
      if (this.#verdictsOf(event).some(isClosing)) return { ok: false, code: 'already_answered' };
      if (input.option === 'skip') {
        audit.append({
          missionId: event.missionId,
          kind: 'decision',
          actor: input.actor,
          parentId: event.id,
          payload: { code: 'skipped' },
        });
        return { ok: true, kind: 'skipped' };
      }
      const chosen = q.options[input.option];
      if (chosen === undefined) return { ok: false, code: 'bad_option' };
      audit.append({
        missionId: event.missionId,
        kind: 'decision',
        actor: input.actor,
        parentId: event.id,
        payload: { code: 'answered', ...choicePayload(input.option, chosen) },
      });
      if (chosen.approve === true && q.itemId !== undefined) {
        try {
          machine.resumeParkedBacklog(event.missionId, q.itemId, input.actor);
        } catch {
          // The answer is recorded; an item that is no longer parked has nothing to resume.
        }
      }
      return { ok: true, kind: 'answered', label: chosen.label };
    }

    // An FYI: the owner overrides what the mission decided for them.
    if (input.option === 'skip') return { ok: false, code: 'bad_option' };
    if (this.#verdictsOf(event).some((v) => v.code === 'override')) {
      return { ok: false, code: 'already_answered' };
    }
    const chosen = q.options[input.option];
    if (chosen === undefined) return { ok: false, code: 'bad_option' };
    if (q.decided?.index === input.option) return { ok: false, code: 'same_as_default' };
    if (q.undoActionId !== undefined) {
      if (this.#deps.undo === undefined) return { ok: false, code: 'undo_unavailable' };
      const undone = await this.#deps.undo(q.undoActionId, input.actor);
      if (!undone.ok) return { ok: false, code: `undo_failed:${undone.code}` };
    }
    audit.append({
      missionId: event.missionId,
      kind: 'decision',
      actor: input.actor,
      parentId: event.id,
      payload: {
        code: 'override',
        ...choicePayload(input.option, chosen),
        ...(q.undoActionId !== undefined ? { undone_action_id: q.undoActionId } : {}),
      },
    });
    return {
      ok: true,
      kind: 'overridden',
      label: chosen.label,
      ...(q.undoActionId !== undefined ? { undone: q.undoActionId } : {}),
    };
  }

  /**
   * True once for each approving answer on a question with this `key` (newest first): the retried
   * call is allowed one time. Records `approval_used` so a second call asks again.
   */
  takeApproval(missionId: string, key: string): boolean {
    for (const { event: e, verdicts } of this.#keyed(missionId, key)) {
      const approved = verdicts.some((v) => v.code === 'answered' && v.approve);
      if (!approved || verdicts.some((v) => v.code === 'approval_used')) continue;
      this.#deps.audit.append({
        missionId,
        kind: 'decision',
        actor: missionActor(missionId),
        parentId: e.id,
        payload: { code: 'approval_used' },
      });
      return true;
    }
    return false;
  }

  /** The newest question with this key: still `open`, `approved`, `declined`, or `none`. */
  answerOf(missionId: string, key: string): 'open' | 'approved' | 'declined' | 'none' {
    const newest = this.#keyed(missionId, key)[0];
    if (newest === undefined) return 'none';
    const answer = newest.verdicts.find(isClosing);
    if (answer === undefined) return 'open';
    return answer.code === 'answered' && answer.approve ? 'approved' : 'declined';
  }

  /** The questions with this key, newest first, each with its decision rows (one read). */
  #keyed(missionId: string, key: string): Array<{ event: MissionEvent; verdicts: Verdict[] }> {
    const wanted = clipText(key, KEY_MAX);
    const { events, verdicts } = this.#thread(missionId);
    return events
      .filter((e) => e.kind === 'question' && parse(e)?.key === wanted)
      .reverse()
      .map((event) => ({ event, verdicts: verdicts.get(event.id) ?? [] }));
  }

  /** Audit row for a tap from someone who is not the owner. The question is untouched. */
  recordRefusedTap(input: {
    /** The question or FYI the tap was on (answer, skip); or `missionId` for a tap on a mission (pause). */
    questionId?: string;
    missionId?: string;
    platform: string;
    userId: string | undefined;
  }): MissionEvent | null {
    const event =
      input.questionId === undefined ? null : this.#deps.store.getEvent(input.questionId);
    const parent = event !== null && (event.kind === 'question' || event.kind === 'fyi');
    const missionId = parent ? event.missionId : input.missionId;
    if (missionId === undefined || this.#deps.store.getMission(missionId) === null) return null;
    return this.#deps.audit.append({
      missionId,
      kind: 'decision',
      actor: 'system',
      ...(parent ? { parentId: event.id } : {}),
      payload: {
        code: 'non_owner_tap_refused',
        platform: clipText(input.platform, 32),
        user: clipText(input.userId ?? 'unknown', 64),
      },
    });
  }
}
