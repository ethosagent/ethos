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
import {
  APPROVAL_TTL_MS,
  CARD_TEXT_FIT,
  choicePayload,
  flat,
  isClosing,
  KEY_MAX,
  LABEL_MAX,
  ownerAnswerIn,
  type Parsed,
  parse,
  type QuestionOption,
  STORED_TEXT_MAX,
  type Thread,
  type Verdict,
  verdictOf,
} from './question-rows';

export type { QuestionOption } from './question-rows';

// Questions and FYIs (plan missions, Task 2.6a). A question is a `question` event; the owner's
// answer is a `decision` child of it. Nothing here blocks: the mission goes on with its other items.
//
// - standard mode: `ask` appends the question, parks the ONE item it names (`parked`, through
//   `MissionStateMachine.parkBacklogForQuestion`; a `decision` row `parked` under the question
//   records that THIS question parked it) and hands a card to the delivery port. The owner answers
//   through `decide` (web, CLI and a card tap all call it). An approving answer resumes the item
//   only when this question parked it and no other open question names it, and arms a one-shot
//   approval for the call that was refused (`takeApproval`). A decline or a skip fails the item
//   (same rule) and sends an FYI. Pinned by `questions.test.ts` and `questions-binding.test.ts`.
// - YOLO (mission mode `yolo` AND `missions.allowYolo`): `ask` never waits. It appends an `fyi`, applies
//   the default option as a `decision` by `mission:auto`, parks nothing, and the owner may override
//   later: `decide` on the FYI undoes the default's ledger action first, then records the choice.
//   A mission switched from standard to YOLO closes its open questions with the default
//   (`closeOpenIfYolo`, called by `MissionVersions.advance` on every tick).
//   Enforcer: `ask`, the single choke point: it is the only writer of a `question` event, so "a
//   YOLO mission never opens an owner question" holds for every caller. Pinned by
//   `__tests__/yolo-no-owner-question.test.ts` (sole writer + every input shape),
//   `mission-yolo-never-waits.test.ts` and `questions.test.ts`. Each caller also decides for itself
//   under YOLO rather than leaning on the default: the tool-call decider (`yolo.ts`), the breaker's
//   cool-down (`circuit-breaker.ts`) and the milestone retry (`milestones.ts`).
// - `decide` is for owner actors only (`isOwnerActor`; `owner_required`). WHO an `owner:<platform>:<id>`
//   is, is the calling surface's job: `createMissionTapHandler` (apps/ethos/src/lib/mission-wiring.ts)
//   for taps, `WEB_ADMIN_ACTOR` for the web, the literal `cli` for the CLI (`ethos missions answer`,
//   refused from an agent shell by `agentShellGuard`).
// - An approval that was too long for a card (`web_only`) cannot be given from a chat tap:
//   `decide` refuses it for an `owner:<platform>:<id>` actor (`web_only`).
//
// Limitations: two processes answering one question at the same instant can both append a decision
// (the audit has no unique key); `open` and `decide` read the first. A question is delivered once,
// best effort, through the port; if that fails the question is still open and listed on the web
// mission page, by `ethos missions questions <id>` and in `ethos missions show <id>`. A YOLO
// override of a version sign-off un-locks the version only while it is `locked`; once it is
// `in_progress` its goals already run and nothing stops them (the decision records
// `version_unlocked: false`).

export interface AskInput {
  missionId: string;
  /** The full request. A tool approval puts the call's real arguments in it. */
  text: string;
  options: QuestionOption[];
  /** The option a YOLO mission applies and a card highlights. Default: the first `approve` option, else 0. Must be an integer. */
  recommended?: number;
  /** The backlog item to park while the question is open (standard mode only). */
  itemId?: string;
  /** What the waiting sentence names. Default: the item's title. */
  parkedItem?: string;
  /** Dedupes: a second open question with this key is the same question. */
  key?: string;
  /** The ledger action the default option performed; the owner's override undoes it. */
  undoActionId?: string;
  /** The tool call an approval is for; `takeApproval` needs the same tool and args hash. */
  call?: { tool: string; argsSha: string };
  /** The version spec a sign-off is for (`spec_sha256`); the lock happens only if it still matches. */
  version?: { id: string; specSha256: string };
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
  /** Too long for a card: approve on the web page or in the CLI, which show it all. */
  webOnly?: boolean;
  /** The first 12 characters of the hash of the call's arguments, for a tool approval. */
  argsSha?: string;
  /** The question parked its item. */
  parked: boolean;
  at: string;
}

/** An FYI the mission wrote for the owner, newest first (`recentFyis`). */
export interface FyiSummary {
  id: string;
  text: string;
  decided: string;
  options: string[];
  /** Index of what the mission chose; the owner may pick another option. */
  decidedIndex: number | null;
  overridden: boolean;
  at: string;
}

export type DecideInput = {
  questionId: string;
  /** An option index, `skip`, or `undo` (an FYI: the first option the mission did not choose). */
  option: number | 'skip' | 'undo';
  actor: MissionActor;
  /**
   * Set when the caller is an API key acting as `web:admin`: the key id lands in the decision
   * payload, and such a caller cannot approve a `web_only` question (`viaKey`, pinned by
   * `__tests__/questions-binding.test.ts` "a bearer key (via)").
   */
  via?: { keyId: string };
};

export type DecideResult =
  | {
      ok: true;
      kind: 'answered' | 'skipped' | 'overridden';
      label?: string;
      undone?: string;
      /** A version override: what happened to the version (`unlocked`, or `already_started`). */
      note?: string;
    }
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
      /** Option indexes the card must not offer (an approval too long for a card). */
      hideOptions?: number[];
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
  store: Pick<
    MissionStoreNoUpdate,
    'getMission' | 'getEvent' | 'listEvents' | 'listBacklog' | 'listVersions' | 'setVersionState'
  >;
  audit: Pick<MissionAudit, 'append'>;
  machine: Pick<MissionStateMachine, 'parkBacklogForQuestion' | 'settleParkedBacklog'>;
  /** Read per call, so turning `missions.allowYolo` off takes effect on the next question. */
  constitution: () => Promise<Constitution>;
  /**
   * Runs `fn` in one write transaction on the SAME handle the audit appends to (`MissionStore.atomic`),
   * so a park and its question, or an approval and its use, are all-or-nothing. Absent (tests with
   * a view only), `fn` just runs.
   */
  atomic?: <T>(fn: () => T) => T;
  now?: () => Date;
  /** Reverts a ledger action (`MissionActionLedger.undo`); absent, an override that needs it fails `undo_unavailable`. */
  undo?: (
    actionId: string,
    actor: MissionActor,
  ) => Promise<{ ok: true } | { ok: false; code: string }>;
  /** Sends the card to the owner channel. Best effort: a throw never undoes the question. */
  deliver?: (mission: Mission, card: QuestionDelivery) => Promise<void>;
}

/** What `takeApproval` compares with what was asked. Every field must be equal (absent equals absent). */
export interface ApprovalClaim {
  tool?: string;
  argsSha?: string;
  itemId?: string;
  specSha256?: string;
}

const DROPPED_CODE = 'item_dropped';
const OPEN_ITEM_STATES: readonly string[] = ['adopted', 'in_goal'];
/** Actors that may approve a question whose full text only the web page and the CLI show. */
const FULL_TEXT_ACTORS: readonly string[] = ['web:admin', 'cli'];

/** A full-text actor, and not an API key: a key acts as `web:admin` but has not shown the owner the page. */
const seesFullText = (input: { actor: MissionActor; via?: { keyId: string } }): boolean =>
  FULL_TEXT_ACTORS.includes(input.actor) && input.via === undefined;

const viaPayload = (input: { via?: { keyId: string } }): { via?: { keyId: string } } =>
  input.via === undefined ? {} : { via: { keyId: input.via.keyId } };

export class MissionDecisionService {
  readonly #deps: MissionDecisionDeps;

  constructor(deps: MissionDecisionDeps) {
    this.#deps = deps;
  }

  /**
   * A service that stores exactly as this one does but hands each card to `sink` instead of sending
   * it, so the caller sends after it has released a lock (`createBreakerPass`). `ask` itself is not
   * changed for anyone else. Pinned by `compose-missions-breaker.test.ts`, "no send happens while
   * the lock is held".
   */
  deferDelivery(sink: Array<() => Promise<void>>): MissionDecisionService {
    const send = this.#deps.deliver;
    if (send === undefined) return this;
    return new MissionDecisionService({
      ...this.#deps,
      deliver: async (mission, card) => {
        sink.push(() => send(mission, card));
      },
    });
  }

  #atomic<T>(fn: () => T): T {
    return this.#deps.atomic === undefined ? fn() : this.#deps.atomic(fn);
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
      const rows = verdicts.get(e.id) ?? [];
      if (e.kind !== 'question' || rows.some(isClosing)) continue;
      const q = parse(e);
      if (q === null) continue;
      const { argsSha, ...rest } = q;
      out.push({
        id: e.id,
        missionId,
        at: e.at,
        ...rest,
        ...(argsSha !== undefined ? { argsSha: argsSha.slice(0, 12) } : {}),
        parked: rows.some((v) => v.code === 'parked'),
      });
    }
    return out;
  }

  /** Who answered the newest question with `key`, and which option (`ownerAnswerIn`); null while unanswered. */
  ownerAnswerOf(missionId: string, key: string): { option: number; actor: MissionActor } | null {
    return ownerAnswerIn(this.#thread(missionId).events, clipText(key, KEY_MAX));
  }

  async ask(input: AskInput): Promise<AskResult> {
    const constitution = await this.#deps.constitution();
    const { store, audit } = this.#deps;
    const mission = store.getMission(input.missionId);
    if (mission === null) return { kind: 'refused', code: 'mission_not_found' };
    if (mission.state === 'stopped' || mission.state === 'ended') {
      return { kind: 'refused', code: `mission_${mission.state}` };
    }
    const yolo = yoloActive(mission.mode, constitution);
    // A text that cannot be stored whole cannot be approved: the owner would approve what they
    // never saw. Under YOLO nothing is approved by a person, so the cut only shortens the FYI.
    const tooLong = !yolo && input.text.length > STORED_TEXT_MAX;
    const options = input.options.slice(0, MAX_OPTIONS).map((o) => ({
      label: clipText(o.label, LABEL_MAX),
      ...(o.approve === true && !tooLong ? { approve: true } : {}),
    }));
    if (options.length === 0) return { kind: 'refused', code: 'no_options' };
    const first = options.findIndex((o) => o.approve === true);
    const wanted = input.recommended;
    const picked = wanted !== undefined && Number.isInteger(wanted) ? wanted : Math.max(first, 0);
    const recommended = picked >= 0 && picked < options.length ? picked : 0;
    const text = clipText(input.text, STORED_TEXT_MAX);
    // Stored under YOLO too: an FYI's override onto an approve option is the owner approving, so
    // the same card-fit rule applies (`decide`, the FYI branch).
    const webOnly = options.some((o) => o.approve === true) && flat(text).length > CARD_TEXT_FIT;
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
      ...(parkedItem !== undefined ? { parked_item: clipText(parkedItem, 300) } : {}),
      ...(input.key !== undefined ? { key: clipText(input.key, KEY_MAX) } : {}),
      ...(input.version !== undefined
        ? { version_id: input.version.id, spec_sha256: input.version.specSha256 }
        : {}),
    };

    if (yolo) {
      const chosen = options[recommended];
      if (chosen === undefined) return { kind: 'refused', code: 'no_options' };
      const fyi = audit.append({
        missionId: input.missionId,
        kind: 'fyi',
        actor: 'mission:auto',
        payload: {
          ...base,
          code: 'decided_for_you',
          ...(webOnly ? { web_only: true } : {}),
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
          ...choicePayload(recommended, chosen),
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

    const key = input.key === undefined ? undefined : clipText(input.key, KEY_MAX);
    const dup =
      key === undefined ? undefined : this.open(input.missionId).find((q) => q.key === key);
    if (dup !== undefined) return { kind: 'asked', questionId: dup.id, created: false };
    const question = this.#atomic(() => {
      const row = audit.append({
        missionId: input.missionId,
        kind: 'question',
        actor: missionActor(input.missionId),
        payload: {
          ...base,
          grant_version: mission.grantVersion,
          ...(input.call !== undefined
            ? { tool: clipText(input.call.tool, 200), args_sha: input.call.argsSha }
            : {}),
          ...(webOnly ? { web_only: true } : {}),
        },
      });
      this.#park(input, row);
      return row;
    });
    const hide = webOnly ? options.flatMap((o, i) => (o.approve === true ? [i] : [])) : [];
    await this.#deliver(mission, {
      kind: 'question',
      missionId: mission.id,
      title: mission.title,
      questionId: question.id,
      text,
      options: options.map((o) => ({ label: o.label })),
      recommended,
      ...(hide.length > 0 ? { hideOptions: hide } : {}),
      ...(parkedItem !== undefined ? { parkedItem: clipText(parkedItem, 300) } : {}),
    });
    return { kind: 'asked', questionId: question.id, created: true };
  }

  /**
   * Parks the item a question names and records, as a `parked` decision row under the question,
   * that this question holds the park. An item another open question already parked is shared:
   * both questions hold it, and it resumes only when the last of them is answered.
   */
  #park(input: AskInput, question: MissionEvent): void {
    if (input.itemId === undefined) return;
    const { machine, store, audit } = this.#deps;
    let holds = false;
    try {
      holds =
        machine.parkBacklogForQuestion(
          input.missionId,
          input.itemId,
          missionActor(input.missionId),
        ) !== null;
    } catch {
      // The question stands without the park: the item was not one the mission could park.
    }
    if (!holds) {
      const item = store.listBacklog(input.missionId).find((i) => i.id === input.itemId);
      holds =
        item?.state === 'parked' &&
        this.open(input.missionId).some(
          (o) => o.id !== question.id && o.itemId === input.itemId && o.parked,
        );
    }
    if (!holds) return;
    audit.append({
      missionId: input.missionId,
      kind: 'decision',
      actor: missionActor(input.missionId),
      parentId: question.id,
      payload: { code: 'parked', item_id: input.itemId },
    });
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
    const { store, audit } = this.#deps;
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
    const rows = this.#verdictsOf(event);

    if (event.kind === 'question') {
      if (rows.some(isClosing)) return { ok: false, code: 'already_answered' };
      if (input.option === 'undo') return { ok: false, code: 'bad_option' };
      if (input.option === 'skip') {
        this.#atomic(() => {
          audit.append({
            missionId: event.missionId,
            kind: 'decision',
            actor: input.actor,
            parentId: event.id,
            payload: { code: 'skipped', ...viaPayload(input) },
          });
        });
        await this.#closeItem(mission, event, q, rows, input.actor, false);
        return { ok: true, kind: 'skipped' };
      }
      const picked = input.option;
      const chosen = q.options[picked];
      if (chosen === undefined) return { ok: false, code: 'bad_option' };
      if (chosen.approve === true && q.webOnly === true && !seesFullText(input)) {
        return { ok: false, code: 'web_only' };
      }
      this.#atomic(() => {
        audit.append({
          missionId: event.missionId,
          kind: 'decision',
          actor: input.actor,
          parentId: event.id,
          payload: { code: 'answered', ...choicePayload(picked, chosen), ...viaPayload(input) },
        });
      });
      await this.#closeItem(mission, event, q, rows, input.actor, chosen.approve === true);
      return { ok: true, kind: 'answered', label: chosen.label };
    }

    // An FYI: the owner overrides what the mission decided for them.
    if (input.option === 'skip') return { ok: false, code: 'bad_option' };
    if (rows.some((v) => v.code === 'override')) return { ok: false, code: 'already_answered' };
    const index =
      input.option === 'undo'
        ? q.options.findIndex((_, i) => i !== q.decided?.index)
        : input.option;
    const chosen = q.options[index];
    if (chosen === undefined) return { ok: false, code: 'bad_option' };
    if (q.decided?.index === index) return { ok: false, code: 'same_as_default' };
    if (chosen.approve === true && q.webOnly === true && !seesFullText(input)) {
      return { ok: false, code: 'web_only' };
    }
    if (q.undoActionId !== undefined) {
      if (this.#deps.undo === undefined) return { ok: false, code: 'undo_unavailable' };
      const undone = await this.#deps.undo(q.undoActionId, input.actor);
      if (!undone.ok) return { ok: false, code: `undo_failed:${undone.code}` };
    }
    let unlocked: boolean | undefined;
    this.#atomic(() => {
      unlocked = this.#unlockVersion(event.missionId, q, chosen);
      audit.append({
        missionId: event.missionId,
        kind: 'decision',
        actor: input.actor,
        parentId: event.id,
        payload: {
          code: 'override',
          ...choicePayload(index, chosen),
          ...viaPayload(input),
          ...(q.undoActionId !== undefined ? { undone_action_id: q.undoActionId } : {}),
          ...(unlocked !== undefined ? { version_unlocked: unlocked } : {}),
        },
      });
    });
    return {
      ok: true,
      kind: 'overridden',
      label: chosen.label,
      ...(q.undoActionId !== undefined ? { undone: q.undoActionId } : {}),
      ...(unlocked === undefined ? {} : { note: unlocked ? 'unlocked' : 'already_started' }),
    };
  }

  /**
   * An owner turning a YOLO version sign-off from yes to no un-locks the version while it has not
   * started (`locked` to `draft`). `undefined`: not a version override; `false`: it already runs.
   */
  #unlockVersion(missionId: string, q: Parsed, chosen: QuestionOption): boolean | undefined {
    const wasYes = q.decided !== undefined && q.options[q.decided.index]?.approve === true;
    if (q.versionId === undefined || !wasYes || chosen.approve === true) return undefined;
    const v = this.#deps.store.listVersions(missionId).find((x) => x.versionId === q.versionId);
    if (v?.state !== 'locked') return false;
    this.#deps.store.setVersionState(missionId, v.versionId, 'draft');
    return true;
  }

  /**
   * The question closed: its item goes back to work (`approve`) or fails with an FYI (a no or a
   * skip), but only when THIS question parked it and no other open question names it.
   */
  async #closeItem(
    mission: Mission,
    event: MissionEvent,
    q: Parsed,
    rows: Verdict[],
    actor: MissionActor,
    approve: boolean,
  ): Promise<void> {
    const itemId = q.itemId;
    if (itemId === undefined || !rows.some((v) => v.code === 'parked')) return;
    if (this.open(event.missionId).some((o) => o.id !== event.id && o.itemId === itemId)) return;
    let settled = null;
    try {
      settled = this.#deps.machine.settleParkedBacklog(
        event.missionId,
        itemId,
        approve ? 'adopted' : 'failed',
        actor,
      );
    } catch {
      // The answer is recorded; an item that is no longer parked has nothing to settle.
    }
    if (approve || settled === null) return;
    const text = `Stopped work on "${clipText(q.parkedItem ?? itemId, 120)}" because the answer was no.`;
    const fyi = this.#deps.audit.append({
      missionId: event.missionId,
      kind: 'fyi',
      actor: missionActor(event.missionId),
      parentId: event.id,
      payload: {
        code: DROPPED_CODE,
        text,
        options: [],
        item_id: itemId,
        decided: { index: 0, label: 'Dropped' },
      },
    });
    await this.#deliver(mission, {
      kind: 'fyi',
      missionId: mission.id,
      title: mission.title,
      text,
      decided: 'Dropped',
      fyiId: fyi.id,
    });
  }

  /**
   * A mission that is now in YOLO answers its open questions itself: each is closed by
   * `mission:auto` with its default (`auto_closed`, which never arms `takeApproval`), and the item it
   * parked goes back to work or fails like a person's answer would. Without it a question asked
   * in standard mode would wait forever after a switch to YOLO. Pinned by
   * `mission-yolo-never-waits.test.ts`, "a standard to yolo switch closes the open question".
   */
  async closeOpenIfYolo(missionId: string): Promise<number> {
    const mission = this.#deps.store.getMission(missionId);
    if (mission === null || !yoloActive(mission.mode, await this.#deps.constitution())) return 0;
    let closed = 0;
    for (const open of this.open(missionId)) {
      const event = this.#deps.store.getEvent(open.id);
      const q = event === null ? null : parse(event);
      if (event === null || q === null) continue;
      const index = open.recommended ?? 0;
      const chosen = q.options[index];
      if (chosen === undefined) continue;
      const rows = this.#verdictsOf(event);
      this.#atomic(() => {
        this.#deps.audit.append({
          missionId,
          kind: 'decision',
          actor: 'mission:auto',
          parentId: event.id,
          payload: { code: 'auto_closed', ...choicePayload(index, chosen) },
        });
      });
      await this.#closeItem(mission, event, q, rows, 'mission:auto', chosen.approve === true);
      closed++;
    }
    return closed;
  }

  /**
   * True once for the newest approving answer on a question with this `key` that the retried call
   * matches: the same mission, tool, args hash, item and (for a version) spec hash, a grant that
   * has not changed since it was asked, an item still open, and not more than 24 hours since the
   * owner said yes. Records `approval_used` in the same transaction, so a second call asks again.
   * Pinned by `questions-binding.test.ts`.
   */
  takeApproval(missionId: string, key: string, claim: ApprovalClaim = {}): boolean {
    return this.#atomic(() => {
      const mission = this.#deps.store.getMission(missionId);
      if (mission === null) return false;
      const now = (this.#deps.now?.() ?? new Date()).getTime();
      for (const { event: e, verdicts } of this.#keyed(missionId, key, ['question'])) {
        const yes = verdicts.find((v) => v.code === 'answered' && v.approve);
        if (yes === undefined || verdicts.some((v) => v.code === 'approval_used')) continue;
        const q = parse(e);
        if (q === null) continue;
        const sameCall =
          q.tool === claim.tool &&
          q.argsSha === claim.argsSha &&
          q.itemId === claim.itemId &&
          q.specSha256 === claim.specSha256;
        if (!sameCall) continue;
        if (q.tool !== undefined) {
          const fresh = now - Date.parse(yes.at) <= APPROVAL_TTL_MS;
          const item = this.#deps.store.listBacklog(missionId).find((i) => i.id === q.itemId);
          const itemOpen = q.itemId === undefined || OPEN_ITEM_STATES.includes(item?.state ?? '');
          if (!fresh || !itemOpen || q.grantVersion !== mission.grantVersion) continue;
        }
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
    });
  }

  /**
   * The newest question or FYI with this key: still `open`, `approved` or `declined` by the owner,
   * `decided` (a YOLO default that said yes, or YOLO closed it), or `none`.
   */
  answerOf(missionId: string, key: string): 'open' | 'approved' | 'declined' | 'decided' | 'none' {
    const newest = this.#keyed(missionId, key, ['question', 'fyi'])[0];
    if (newest === undefined) return 'none';
    const over = newest.verdicts.find((v) => v.code === 'override');
    if (over !== undefined) return over.approve ? 'approved' : 'declined';
    const answer = newest.verdicts.find((v) => isClosing(v) || v.code === 'default_applied');
    if (answer === undefined) return 'open';
    if (answer.code === 'answered') return answer.approve ? 'approved' : 'declined';
    return answer.approve ? 'decided' : 'declined';
  }

  /** The questions or FYIs with this key, newest first, each with its decision rows (one read). */
  #keyed(
    missionId: string,
    key: string,
    kinds: Array<'question' | 'fyi'>,
  ): Array<{ event: MissionEvent; verdicts: Verdict[] }> {
    const wanted = clipText(key, KEY_MAX);
    const { events, verdicts } = this.#thread(missionId);
    return events
      .filter((e) => (e.kind === 'question' || e.kind === 'fyi') && kinds.includes(e.kind))
      .filter((e) => parse(e)?.key === wanted)
      .reverse()
      .map((event) => ({ event, verdicts: verdicts.get(event.id) ?? [] }));
  }

  /** The FYIs the mission wrote for the owner, newest first, so the owner can see and override them. */
  recentFyis(missionId: string, limit = 10): FyiSummary[] {
    const { events, verdicts } = this.#thread(missionId);
    const out: FyiSummary[] = [];
    for (const e of [...events].reverse()) {
      if (e.kind !== 'fyi') continue;
      const q = parse(e);
      // Internal marker events (drift, discovery attempts) are fyi rows with no `text`: not for the
      // owner. Pinned by `fyi-markers.test.ts`.
      if (q === null || q.text === '') continue;
      out.push({
        id: e.id,
        text: q.text,
        decided: q.decided?.label ?? '',
        options: q.options.map((o) => o.label),
        decidedIndex: q.decided?.index ?? null,
        overridden: (verdicts.get(e.id) ?? []).some((v) => v.code === 'override'),
        at: e.at,
      });
      if (out.length >= limit) break;
    }
    return out;
  }

  /**
   * Audit row for a tap from someone who is not the owner. The question is untouched. One row per
   * question (or mission, for a pause) and user: a repeated tap writes nothing, so a person who
   * cannot answer cannot fill the audit log. Pinned by `questions-binding.test.ts`.
   */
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
    const user = clipText(input.userId ?? 'unknown', 64);
    const parentId = parent ? event.id : null;
    const seen = this.#deps.store
      .listEvents(missionId)
      .some(
        (e) =>
          e.kind === 'decision' &&
          e.parentId === parentId &&
          verdictOf(e).code === 'non_owner_tap_refused' &&
          verdictOf(e).user === user,
      );
    if (seen) return null;
    return this.#deps.audit.append({
      missionId,
      kind: 'decision',
      actor: 'system',
      ...(parentId !== null ? { parentId } : {}),
      payload: {
        code: 'non_owner_tap_refused',
        platform: clipText(input.platform, 32),
        user,
      },
    });
  }
}
