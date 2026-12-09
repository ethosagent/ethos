import { randomUUID } from 'node:crypto';
import { redactJson } from '@ethosagent/safety-redact';
import type {
  MissionAction,
  MissionActionClass,
  MissionActor,
  MissionLedgerStore,
} from '@ethosagent/types';
import { isOwnerActor } from '../actor';
import type { MissionAudit } from '../tell/audit';
import type { MissionBudget } from './budget';

/**
 * The action ledger: every external effect has an `intent` row, and its `action` audit event,
 * committed in ONE transaction BEFORE the effect runs; the outcome settles atomically with its event.
 *
 * Guarantees and their enforcers:
 * - "Recorded before it happens, with its audit event, or neither": `MissionActionLedger.record` runs
 *   `audit.append` and `recordActionIntent` inside `store.atomic` on the one store handle, and the
 *   `mission_actions_insert_shape` trigger refuses an intent whose event does not exist
 *   (`__tests__/action-ledger.test.ts`, "intent and event commit together";
 *   `mission-store/__tests__/action-immutable.test.ts`).
 * - "One intent per idempotency key, never a different action under the same key": the
 *   `idempotency_key UNIQUE` column and `mission_actions_no_replace`; a hit with another mission, class
 *   or target throws `idempotency_key_conflict` (`action-ledger.test.ts`).
 * - "Rows never change identity, are never deleted, settled rows are frozen, failed/undone/unresolved
 *   rows are final": the v3 triggers in `mission-store/src/schema.ts` (`V3_OBJECTS`).
 * - "A crashed intent is settled by asking the target, never guessed, and never retried blind":
 *   `reconcile` (`__tests__/action-ledger-reconcile.test.ts`). Only a probe verdict settles `done` or
 *   `failed`. When the probes cannot say after `maxReconcileAttempts` spaced passes (exponential
 *   backoff from `last_reconcile_at`), the row settles `unresolved` (final) with an `fyi` asking the
 *   owner, and `record` on that key answers `unresolved`: the effect may have happened, so it is never
 *   re-run and never auto-marked `failed`. `record` itself never counts an attempt.
 * - "A live effect is not reconciled away": only intents whose holder process is gone, or whose heartbeat
 *   (`run` refreshes it) is older than `leaseMs`, are reconcilable; this process's running effects never
 *   are (`action-ledger-reconcile.test.ts`). Limitation: a holder pid from another container or PID
 *   namespace cannot be probed; its intents fall back to heartbeat age.
 * - "No secret enters a row": `record` throws `secret_in_action` when redaction would change the target
 *   or the undo recipe; results are redacted before storing (`action-ledger.test.ts`).
 * - "Undo is a new action, from `done` + reversible only, guard re-checked right before the recipe runs,
 *   newest first, refusing a range that holds a failed or open undo": `undo` / `undoSince`.
 * - "A refused undo that ran nothing leaves the original `done`": a port answer `attempted: false`
 *   settles the `undo` row `failed` and skips `markUndone`; `undoSince` skips a deploy that a done
 *   `rollback` or `undo` already reversed. Pinned by `action-ledger-undo-attempted.test.ts`.
 * - "Only the owner redoes, and only through `redo`": `redo` refuses a non-owner actor
 *   (`owner_required`, `isOwnerActor`), and `record` refuses a caller-supplied `toolName: 'redo'`
 *   (`redo_reserved`), so the ONLY writer of a redo row is `redo` itself. A redo is a NEW row (class
 *   of the original, `toolName: 'redo'`, `parentActionId` = the undone row, its own undo recipe): the
 *   undone row stays final. It runs only from an `undone` row with a redo port, after the port's
 *   read-only `check` and the guard pass. Pinned by `action-ledger-redo.test.ts`.
 * - "A hold linked to an action follows it": `settle` settles the linked reservation as spent (unknown
 *   cost = reserved) on `done` and releases it on `failed` (`mission-reservations.test.ts`).
 * Limitation: an effect that throws is left as `intent` (outcome unknown) for reconcile.
 * Only this file names `recordActionIntent`, `settleAction`, `markUndone`, `bumpReconcile` and
 * `heartbeatAction` (`__tests__/single-owner.test.ts`).
 */

export type ProbeVerdict = 'done' | 'failed' | 'unknown';
export type ActionProbe = (action: MissionAction) => Promise<ProbeVerdict>;
export type ActionProbes = Partial<Record<MissionActionClass, ActionProbe>>;

/**
 * `attempted: false` on a failure says the port changed nothing (a stale or invalid request, a
 * refusal before any effect, a transient pre-effect error): the undo row settles `failed` but the
 * original stays `done`, so it can still be undone. Absent means attempted, which is the default.
 */
export type UndoResult =
  | { ok: true; result?: unknown }
  | { ok: false; error: string; attempted?: false };
/** Runs a class's undo recipe (parsed JSON from `undo_recipe_json`). Throwing counts as `{ ok: false }`. */
export type UndoPort = (recipe: unknown, action: MissionAction) => Promise<UndoResult>;
export type UndoPorts = Partial<Record<MissionActionClass, UndoPort>>;

/** A redo port's read-only answer: refuse with a code, or the recipe the redo row records (its own undo). */
export type RedoCheck = { ok: true; recipe: unknown } | { ok: false; code: string };
/**
 * Re-applies an undone action's recorded effect. `check` reads only (nothing is recorded when it
 * refuses); `apply` gets the recipe `check` returned and must itself be a compare-and-swap, since the
 * world may move between the two. Throwing from `apply` counts as `{ ok: false }`.
 */
export interface RedoPort {
  check(recipe: unknown, action: MissionAction): Promise<RedoCheck>;
  apply(recipe: unknown, action: MissionAction): Promise<UndoResult>;
}
export type RedoPorts = Partial<Record<MissionActionClass, RedoPort>>;

export type ActGuardResult = { ok: true } | { ok: false; code: string };

export interface ActionLedgerDeps {
  store: MissionLedgerStore;
  /** Built over the SAME raw store handle as `store` (`createMissionAuditView`), so `atomic` covers both. */
  audit: MissionAudit;
  /** Settles and releases the hold an action links with `reservationId`. Required to record such an action. */
  budget?: MissionBudget;
  probes?: ActionProbes;
  undoPorts?: UndoPorts;
  /** Owner-only re-apply of an undone action (`redo`). Absent for a class: its redo refuses `not_redoable`. */
  redoPorts?: RedoPorts;
  /** Pure-read Act guard (D-P2-2); required before an undo runs. Absent = undo refuses `no_guard`. */
  guard?: (missionId: string) => Promise<ActGuardResult>;
  now?: () => number;
  newId?: () => string;
  /** A heartbeat older than this makes an intent reconcilable (default 10 minutes). */
  leaseMs?: number;
  /** Unknown probe answers (spaced) before an intent settles `unresolved` (default 5). */
  maxReconcileAttempts?: number;
  /** First gap between reconcile attempts; doubles each attempt up to `reconcileBackoffMaxMs` (default 1 minute). */
  reconcileBackoffMs?: number;
  /** Largest gap between reconcile attempts (default 6 hours). */
  reconcileBackoffMaxMs?: number;
}

export const DEFAULT_LEASE_MS = 10 * 60 * 1000;
export const DEFAULT_MAX_RECONCILE = 5;
export const DEFAULT_BACKOFF_MS = 60 * 1000;
export const DEFAULT_BACKOFF_MAX_MS = 6 * 60 * 60 * 1000;

export interface RecordInput {
  missionId: string;
  actor: MissionActor;
  goalId?: string;
  attemptN?: number;
  toolCallId?: string;
  toolName: string;
  class: MissionActionClass;
  target: string;
  reversible: boolean;
  /** Required when `reversible`; JSON-serialised and stored as is, so it carries ids, never secrets (`secret_in_action`). */
  undoRecipe?: unknown;
  /** `<missionId>:<backlogItemId>:<class>:<target>`: the same effect reached twice records once. */
  idempotencyKey?: string;
  parentActionId?: string;
  /** The budget hold this action spends from (`MissionBudget.reserve`). */
  reservationId?: string;
}

export type RecordResult =
  /** A new intent: perform the effect, then `settle`. */
  | { status: 'recorded'; action: MissionAction }
  /** The effect already happened (`done`): skip it. */
  | { status: 'skip'; action: MissionAction }
  /** The effect happened and was undone (or its undo failed): skip it; the owner decides. */
  | { status: 'undone'; action: MissionAction }
  /** Another run holds a live intent for this key: refuse. */
  | { status: 'in_flight'; action: MissionAction }
  /** A previous attempt with this key failed: use a new key to retry. */
  | { status: 'failed'; action: MissionAction }
  /** The outcome of a previous attempt could not be confirmed: do NOT retry; the owner must decide. */
  | { status: 'unresolved'; action: MissionAction };

export interface SettleInput {
  state: 'done' | 'failed';
  actor: MissionActor;
  costUsd?: number;
  result?: unknown;
}

export interface EffectOutcome {
  state?: 'done' | 'failed';
  costUsd?: number;
  result?: unknown;
}

export type RunResult =
  | { status: 'ran'; action: MissionAction }
  /** The effect ran but its outcome could not be written (the row was no longer an `intent`): an fyi was appended. */
  | { status: 'settle_lost'; action: MissionAction }
  | Exclude<RecordResult, { status: 'recorded' }>;

export type ReconcileOutcome = 'done' | 'failed' | 'unknown' | 'unresolved' | 'raced';

export type UndoOutcome =
  | { ok: true; undo: MissionAction; original: MissionAction }
  | { ok: false; code: string };

export type RedoOutcome =
  | { ok: true; redo: MissionAction; original: MissionAction }
  | { ok: false; code: string };

/** The `toolName` of every redo row; `record` refuses it from any other caller. */
export const REDO_TOOL_NAME = 'redo';

export type UndoSinceOutcome = {
  undone: string[];
  skipped: string[];
  stoppedAt?: { id: string; code: string };
  /** The range was not touched: it holds an `undo_failed` or an open (`intent`, `unresolved`) action. */
  refused?: { code: string; ids: string[] };
};

/** JSON round-trip; a value JSON cannot hold (circular, BigInt) becomes `{ unserialisable: true }`. */
function plainJson(v: unknown): unknown {
  try {
    const text = JSON.stringify(v);
    return text === undefined ? null : (JSON.parse(text) as unknown);
  } catch {
    return { unserialisable: true };
  }
}

const redactedDiffers = (v: unknown): boolean =>
  JSON.stringify(redactJson({ v }).v) !== JSON.stringify(v);

export class MissionActionLedger {
  readonly #d: ActionLedgerDeps;
  /** Actions whose effect is running in THIS process right now: never reconciled. */
  readonly #running = new Set<string>();

  constructor(deps: ActionLedgerDeps) {
    this.#d = deps;
  }

  #now(): number {
    return (this.#d.now ?? Date.now)();
  }

  #lease(): number {
    return this.#d.leaseMs ?? DEFAULT_LEASE_MS;
  }

  async record(input: RecordInput): Promise<RecordResult> {
    // A redo row is written only by `redo` (owner-only); no tool can mint one.
    if (input.toolName === REDO_TOOL_NAME)
      throw new Error('redo_reserved: only MissionActionLedger.redo records a redo');
    return this.#record(input);
  }

  async #record(input: RecordInput): Promise<RecordResult> {
    if (input.reversible && input.undoRecipe === undefined)
      throw new Error('undo_recipe_required: a reversible action needs a recipe');
    if (input.reservationId !== undefined && this.#d.budget === undefined)
      throw new Error('reservation_requires_budget');
    const recipe = input.undoRecipe === undefined ? undefined : plainJson(input.undoRecipe);
    if (redactedDiffers(input.target) || (recipe !== undefined && redactedDiffers(recipe)))
      throw new Error('secret_in_action');
    const found = this.#d.store.atomic((): RecordResult => {
      const existing =
        input.idempotencyKey === undefined
          ? null
          : this.#d.store.findActionByKey(input.idempotencyKey);
      if (existing !== null) {
        if (
          existing.missionId !== input.missionId ||
          existing.actionClass !== input.class ||
          existing.target !== input.target
        )
          throw new Error('idempotency_key_conflict');
        return this.#classify(existing);
      }
      const id = (this.#d.newId ?? randomUUID)();
      const event = this.#d.audit.append({
        missionId: input.missionId,
        kind: 'action',
        actor: input.actor,
        payload: {
          phase: 'intent',
          actionId: id,
          title: `${input.class} ${input.target}`,
          class: input.class,
          target: input.target,
          toolName: input.toolName,
          reversible: input.reversible,
          idempotencyKey: input.idempotencyKey ?? null,
          reservationId: input.reservationId ?? null,
        },
      });
      const action = this.#d.store.recordActionIntent({
        id,
        missionId: input.missionId,
        toolName: input.toolName,
        actionClass: input.class,
        target: input.target,
        reversible: input.reversible,
        eventId: event.id,
        ...(input.goalId !== undefined ? { goalId: input.goalId } : {}),
        ...(input.attemptN !== undefined ? { attemptN: input.attemptN } : {}),
        ...(input.toolCallId !== undefined ? { toolCallId: input.toolCallId } : {}),
        ...(recipe !== undefined ? { undoRecipeJson: JSON.stringify(recipe) } : {}),
        ...(input.parentActionId !== undefined ? { parentActionId: input.parentActionId } : {}),
        ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
        ...(input.reservationId !== undefined ? { reservationId: input.reservationId } : {}),
      });
      return { status: 'recorded', action };
    });
    if (found.status !== 'in_flight' || !this.#reconcilable(found.action)) return found;
    // The holder is gone or silent: ask the target (one probe, no attempt counted) before refusing.
    await this.#reconcileOne(found.action, undefined, false);
    const fresh = this.#d.store.getAction(found.action.id);
    return fresh === null ? found : this.#classify(fresh);
  }

  #classify(a: MissionAction): RecordResult {
    switch (a.state) {
      case 'intent':
        return { status: 'in_flight', action: a };
      case 'failed':
        return { status: 'failed', action: a };
      case 'unresolved':
        return { status: 'unresolved', action: a };
      case 'undone':
      case 'undo_failed':
        return { status: 'undone', action: a };
      default:
        return { status: 'skip', action: a };
    }
  }

  #reconcilable(a: MissionAction): boolean {
    if (this.#running.has(a.id)) return false;
    if (!this.#d.store.isHolderAlive(a.holderPid, a.holderToken)) return true;
    return this.#now() - Date.parse(a.heartbeatAt ?? a.createdAt) > this.#lease();
  }

  #due(a: MissionAction): boolean {
    if (a.lastReconcileAt === null) return true;
    const base = this.#d.reconcileBackoffMs ?? DEFAULT_BACKOFF_MS;
    const gap = Math.min(
      base * 2 ** Math.max(0, a.reconcileAttempts - 1),
      this.#d.reconcileBackoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS,
    );
    return this.#now() >= Date.parse(a.lastReconcileAt) + gap;
  }

  /** Settles an `intent` atomically with its event. Null (nothing written) when the row is not an `intent`. */
  settle(id: string, outcome: SettleInput): MissionAction | null {
    return this.#settle(id, outcome);
  }

  #settle(
    id: string,
    outcome: {
      state: 'done' | 'failed' | 'unresolved';
      actor: MissionActor;
      costUsd?: number;
      result?: unknown;
    },
  ): MissionAction | null {
    // `store.settleAction` refuses a non-finite or negative cost (`invalid_cost`), rolling this back.
    return this.#d.store.atomic(() => {
      const resultJson =
        outcome.result === undefined
          ? undefined
          : JSON.stringify(redactJson({ v: plainJson(outcome.result) }).v ?? null);
      const action = this.#d.store.settleAction(id, {
        state: outcome.state,
        ...(outcome.costUsd !== undefined ? { costUsd: outcome.costUsd } : {}),
        ...(resultJson !== undefined ? { resultJson } : {}),
      });
      if (action === null) return null;
      this.#d.audit.append({
        missionId: action.missionId,
        kind: 'action',
        actor: outcome.actor,
        parentId: action.eventId,
        payload: {
          phase: outcome.state,
          actionId: action.id,
          title: `${action.actionClass} ${action.target}`,
          class: action.actionClass,
          target: action.target,
          costUsd: action.costUsd,
          ...(resultJson !== undefined ? { result: JSON.parse(resultJson) as unknown } : {}),
        },
      });
      this.#settleHold(action, outcome.state, outcome.costUsd, outcome.actor);
      return action;
    });
  }

  /** `done` spends the linked hold (cost, or the whole hold when the cost is unknown); `failed` frees it; `unresolved` keeps it. */
  #settleHold(
    action: MissionAction,
    state: 'done' | 'failed' | 'unresolved',
    costUsd: number | undefined,
    actor: MissionActor,
  ): void {
    const budget = this.#d.budget;
    if (action.reservationId === null || budget === undefined || state === 'unresolved') return;
    if (state === 'failed') {
      budget.release(action.reservationId, actor);
      return;
    }
    const held = this.#d.store.getReservation(action.reservationId);
    if (held === null) return;
    budget.settle(action.reservationId, costUsd ?? held.reservedUsd, actor);
  }

  /**
   * Record, run `effect`, settle. The effect runs only after the intent committed, with a heartbeat so a
   * slow effect is not reconciled away. An effect that throws leaves the intent for `reconcile` (its
   * outcome is unknown) and rethrows. When the settle finds the row no longer an `intent`, the result is
   * `settle_lost` and an `fyi` records it.
   */
  async run(
    input: RecordInput,
    effect: (action: MissionAction) => Promise<EffectOutcome>,
  ): Promise<RunResult> {
    const rec = await this.record(input);
    if (rec.status !== 'recorded') return rec;
    const id = rec.action.id;
    this.#running.add(id);
    const beat = setInterval(
      () => this.#d.store.heartbeatAction(id),
      Math.max(1000, Math.floor(this.#lease() / 3)),
    );
    beat.unref();
    let out: EffectOutcome;
    try {
      out = await effect(rec.action);
    } finally {
      clearInterval(beat);
      this.#running.delete(id);
    }
    const settled = this.#settle(id, {
      state: out.state ?? 'done',
      actor: input.actor,
      ...(out.costUsd !== undefined ? { costUsd: out.costUsd } : {}),
      ...(out.result !== undefined ? { result: out.result } : {}),
    });
    if (settled !== null) return { status: 'ran', action: settled };
    this.#d.audit.append({
      missionId: input.missionId,
      kind: 'fyi',
      actor: input.actor,
      parentId: rec.action.eventId,
      payload: {
        code: 'settle_lost',
        title: `outcome of ${input.class} ${input.target} could not be recorded`,
        actionId: id,
      },
    });
    return { status: 'settle_lost', action: this.#d.store.getAction(id) ?? rec.action };
  }

  async #reconcileOne(
    action: MissionAction,
    probes: ActionProbes | undefined,
    countAttempt: boolean,
  ): Promise<ReconcileOutcome> {
    const probe = probes?.[action.actionClass] ?? this.#d.probes?.[action.actionClass];
    let verdict: ProbeVerdict = 'unknown';
    if (probe !== undefined) {
      try {
        verdict = await probe(action);
      } catch {
        verdict = 'unknown';
      }
    }
    if (verdict === 'done' || verdict === 'failed') {
      const settled = this.#settleReconciled(action, verdict, { reconciled: true });
      return settled ? verdict : 'raced';
    }
    if (!countAttempt) return 'unknown';
    const attempts = this.#d.store.bumpReconcile(action.id);
    if (attempts === null) return 'raced';
    if (attempts < (this.#d.maxReconcileAttempts ?? DEFAULT_MAX_RECONCILE)) return 'unknown';
    const settled = this.#settleReconciled(action, 'unresolved', { reason: 'reconcile_gave_up' });
    return settled ? 'unresolved' : 'raced';
  }

  #settleReconciled(
    action: MissionAction,
    state: 'done' | 'failed' | 'unresolved',
    result: unknown,
  ): MissionAction | null {
    return this.#d.store.atomic(() => {
      const settled = this.#settle(action.id, { state, actor: 'system', result });
      if (settled === null) return null;
      // A crashed undo that did happen (or not) closes its original with it.
      if (action.actionClass === 'undo' && action.parentActionId !== null && state !== 'unresolved')
        this.#markUndone(
          action.parentActionId,
          state === 'done' ? 'undone' : 'undo_failed',
          'system',
        );
      if (state === 'unresolved')
        this.#d.audit.append({
          missionId: action.missionId,
          kind: 'fyi',
          actor: 'system',
          parentId: action.eventId,
          payload: {
            code: 'reconcile_unresolved',
            title: `could not confirm ${action.actionClass} ${action.target}; it may or may not have happened. It will not be retried: owner decision needed`,
            actionId: action.id,
          },
        });
      return settled;
    });
  }

  #markUndone(originalId: string, state: 'undone' | 'undo_failed', actor: MissionActor): void {
    const original = this.#d.store.markUndone(originalId, state);
    if (original === null) return;
    this.#d.audit.append({
      missionId: original.missionId,
      kind: 'action',
      actor,
      parentId: original.eventId,
      payload: {
        phase: state,
        actionId: original.id,
        title: `${original.actionClass} ${original.target} ${state === 'undone' ? 'undone' : 'undo failed'}`,
        class: original.actionClass,
        target: original.target,
      },
    });
  }

  /**
   * Reconciles every intent whose holder is gone or silent and whose backoff elapsed, using `probes`
   * (default: the constructor's). Counts one attempt per due intent per pass.
   */
  async reconcile(
    probes?: ActionProbes,
  ): Promise<Array<{ id: string; outcome: ReconcileOutcome }>> {
    const out: Array<{ id: string; outcome: ReconcileOutcome }> = [];
    for (const action of this.#d.store.listOpenIntents()) {
      if (!this.#reconcilable(action) || !this.#due(action)) continue;
      out.push({ id: action.id, outcome: await this.#reconcileOne(action, probes, true) });
    }
    return out;
  }

  async undo(actionId: string, actor: MissionActor, via?: { keyId: string }): Promise<UndoOutcome> {
    const viaField = via === undefined ? {} : { via };
    // Only an owner reverts an effect (pinned by `questions-binding.test.ts`, "undo is for owners").
    if (!isOwnerActor({ id: actor })) return { ok: false, code: 'owner_required' };
    const original = this.#d.store.getAction(actionId);
    if (original === null) return { ok: false, code: 'not_found' };
    // Pinned by `action-ledger-undo-codes.test.ts`; the web maps it to 409 `already_undone`.
    if (original.state === 'undone') return { ok: false, code: 'already_undone' };
    if (original.state !== 'done') return { ok: false, code: 'not_done' };
    if (!original.reversible || original.undoRecipeJson === null || original.actionClass === 'undo')
      return { ok: false, code: 'not_reversible' };
    const port = this.#d.undoPorts?.[original.actionClass];
    if (port === undefined) return { ok: false, code: 'no_undo_port' };
    const guard = this.#d.guard;
    if (guard === undefined) return { ok: false, code: 'no_guard' };
    const first = await guard(original.missionId);
    if (!first.ok) return { ok: false, code: `guard:${first.code}` };

    // One key per attempt: concurrent callers share it (exactly once); a retry after an attempt that
    // never ran (guard refused) gets the next key.
    const attemptNo = this.#d.store
      .listActions(original.missionId)
      .filter((a) => a.parentActionId === original.id && a.actionClass === 'undo').length;
    const rec = await this.record({
      missionId: original.missionId,
      actor,
      toolName: 'undo',
      class: 'undo',
      target: original.target,
      reversible: false,
      parentActionId: original.id,
      idempotencyKey: `undo:${original.id}:${attemptNo}`,
      ...(original.goalId !== null ? { goalId: original.goalId } : {}),
    });
    if (rec.status === 'in_flight') return { ok: false, code: 'undo_in_flight' };
    if (rec.status === 'unresolved') return { ok: false, code: 'undo_unresolved' };
    if (rec.status !== 'recorded') return { ok: false, code: 'undo_already_attempted' };

    // The guard is read again right before the recipe runs: the charter may have changed meanwhile.
    const second = await guard(original.missionId);
    if (!second.ok) {
      this.#settle(rec.action.id, {
        state: 'failed',
        actor,
        result: { undoOf: original.id, ran: false, error: `guard:${second.code}`, ...viaField },
      });
      return { ok: false, code: `guard:${second.code}` };
    }
    let result: UndoResult;
    try {
      result = await port(JSON.parse(original.undoRecipeJson) as unknown, original);
    } catch (e) {
      result = { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    const notAttempted = !result.ok && result.attempted === false;
    const undo = this.#d.store.atomic(() => {
      const settled = this.#settle(rec.action.id, {
        state: result.ok ? 'done' : 'failed',
        actor,
        result: result.ok
          ? { undoOf: original.id, result: result.result, ...viaField }
          : {
              undoOf: original.id,
              error: result.error,
              ...(notAttempted ? { ran: false } : {}),
              ...viaField,
            },
      });
      // A refusal that ran nothing must not make the original `undo_failed`: that state is final.
      if (!notAttempted) this.#markUndone(original.id, result.ok ? 'undone' : 'undo_failed', actor);
      return settled ?? rec.action;
    });
    const after = this.#d.store.getAction(original.id) ?? original;
    return result.ok ? { ok: true, undo, original: after } : { ok: false, code: 'undo_failed' };
  }

  /**
   * The owner re-applies an `undone` action exactly as recorded: a NEW row of the original's class
   * (`toolName: 'redo'`, `parentActionId` = `actionId`), whose recipe is what the port's `check`
   * returned, so the redo can itself be undone. The undone row is never touched (it is final).
   * Refusals before anything is recorded: `owner_required`, `not_found`, `not_undone`, `not_redoable`
   * (no port), `redo_in_flight` / `already_redone` (a redo of this row is open or done), `no_guard`,
   * `guard:<code>`, and the port's own `check` codes. Pinned by `action-ledger-redo.test.ts`.
   */
  async redo(actionId: string, actor: MissionActor, via?: { keyId: string }): Promise<RedoOutcome> {
    const viaField = via === undefined ? {} : { via };
    if (!isOwnerActor({ id: actor })) return { ok: false, code: 'owner_required' };
    const original = this.#d.store.getAction(actionId);
    if (original === null) return { ok: false, code: 'not_found' };
    if (original.state !== 'undone' || original.undoRecipeJson === null)
      return { ok: false, code: 'not_undone' };
    const port = this.#d.redoPorts?.[original.actionClass];
    if (port === undefined) return { ok: false, code: 'not_redoable' };
    const earlier = this.#d.store
      .listActions(original.missionId)
      .filter((a) => a.parentActionId === original.id && a.toolName === REDO_TOOL_NAME);
    if (earlier.some((a) => a.state === 'intent' || a.state === 'unresolved'))
      return { ok: false, code: 'redo_in_flight' };
    if (earlier.some((a) => a.state === 'done')) return { ok: false, code: 'already_redone' };
    const guard = this.#d.guard;
    if (guard === undefined) return { ok: false, code: 'no_guard' };
    const first = await guard(original.missionId);
    if (!first.ok) return { ok: false, code: `guard:${first.code}` };
    let checked: RedoCheck;
    try {
      checked = await port.check(JSON.parse(original.undoRecipeJson) as unknown, original);
    } catch {
      checked = { ok: false, code: 'redo_check_failed' };
    }
    if (!checked.ok) return { ok: false, code: checked.code };

    const rec = await this.#record({
      missionId: original.missionId,
      actor,
      toolName: REDO_TOOL_NAME,
      class: original.actionClass,
      target: original.target,
      reversible: true,
      undoRecipe: checked.recipe,
      parentActionId: original.id,
      idempotencyKey: `redo:${original.id}:${earlier.length}`,
      ...(original.goalId !== null ? { goalId: original.goalId } : {}),
    });
    if (rec.status === 'in_flight' || rec.status === 'unresolved')
      return { ok: false, code: 'redo_in_flight' };
    if (rec.status !== 'recorded') return { ok: false, code: 'already_redone' };
    const second = await guard(original.missionId);
    if (!second.ok) {
      this.#settle(rec.action.id, {
        state: 'failed',
        actor,
        result: { redoOf: original.id, ran: false, error: `guard:${second.code}`, ...viaField },
      });
      return { ok: false, code: `guard:${second.code}` };
    }
    let result: UndoResult;
    try {
      result = await port.apply(checked.recipe, original);
    } catch (e) {
      result = { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    const settled = this.#settle(rec.action.id, {
      state: result.ok ? 'done' : 'failed',
      actor,
      result: result.ok
        ? { redoOf: original.id, result: result.result, ...viaField }
        : { redoOf: original.id, error: result.error, ...viaField },
    });
    return result.ok
      ? { ok: true, redo: settled ?? rec.action, original }
      : { ok: false, code: 'redo_failed' };
  }

  /**
   * Undoes every reversible `done` action created at or after `sinceIso`, newest first; stops at the
   * first failure. Refuses the whole range (touching nothing) when it holds an `undo_failed` row or an
   * open (`intent`, `unresolved`) action: those need the owner first.
   */
  async undoSince(
    missionId: string,
    sinceIso: string,
    actor: MissionActor,
  ): Promise<UndoSinceOutcome> {
    const out: UndoSinceOutcome = { undone: [], skipped: [] };
    const since = Date.parse(sinceIso);
    if (!Number.isFinite(since)) return { ...out, refused: { code: 'invalid_since', ids: [] } };
    const all = this.#d.store.listActions(missionId);
    const inRange = all.filter((a) => Date.parse(a.createdAt) >= since);
    // A deploy that a done `rollback` (the tool, or the canary) or `undo` already reversed has
    // nothing left to undo; the rollback row itself is its own record.
    const reversed = new Set(
      all
        .filter(
          (a) => a.state === 'done' && (a.actionClass === 'rollback' || a.actionClass === 'undo'),
        )
        .map((a) => a.parentActionId),
    );
    const failedUndo = inRange.filter((a) => a.state === 'undo_failed').map((a) => a.id);
    if (failedUndo.length > 0)
      return { ...out, refused: { code: 'range_has_undo_failed', ids: failedUndo } };
    const open = inRange
      .filter((a) => a.state === 'intent' || a.state === 'unresolved')
      .map((a) => a.id);
    if (open.length > 0) return { ...out, refused: { code: 'range_has_open_actions', ids: open } };
    const rows = inRange.filter((a) => a.state === 'done' && a.actionClass !== 'undo').reverse();
    for (const row of rows) {
      if (!row.reversible || (row.actionClass === 'deploy' && reversed.has(row.id))) {
        out.skipped.push(row.id);
        continue;
      }
      const r = await this.undo(row.id, actor);
      if (!r.ok) return { ...out, stoppedAt: { id: row.id, code: r.code } };
      out.undone.push(row.id);
    }
    return out;
  }
}
