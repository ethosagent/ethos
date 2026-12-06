import { randomUUID } from 'node:crypto';
import { redactJson } from '@ethosagent/safety-redact';
import type {
  MissionAction,
  MissionActionClass,
  MissionActor,
  MissionLedgerStore,
} from '@ethosagent/types';
import type { MissionAudit } from '../tell/audit';

/**
 * The action ledger: every external effect has an `intent` row, and its `action` audit event, committed
 * in ONE transaction BEFORE the effect runs; the outcome settles atomically with its own event.
 *
 * Guarantees and their enforcers:
 * - "Recorded before it happens, with its audit event, or neither": `MissionActionLedger.record` runs
 *   `audit.append` and `recordActionIntent` inside `store.atomic` on the one store handle
 *   (`__tests__/action-ledger.test.ts`, "intent and event commit together").
 * - "One intent per idempotency key, even across hosts and processes": the `idempotency_key UNIQUE`
 *   column and the `mission_actions_no_replace` trigger (`mission-store/__tests__/action-immutable.test.ts`).
 * - "Rows never change identity, are never deleted, and a failed or undone row is final": the v3
 *   triggers in `mission-store/src/schema.ts` (`ACTIONS_V3_OBJECTS`), pinned by the same test.
 * - "A crashed intent is settled by asking the target, never guessed": `reconcile`
 *   (`__tests__/action-ledger-reconcile.test.ts`); five unknown answers settle `failed` and write an FYI.
 * - "Undo is a new action, from `done` + reversible only, newest first, stopping at the first failure":
 *   `undo` / `undoSince` (`__tests__/action-ledger.test.ts`).
 * Limitation: an effect that throws is left as `intent` (outcome unknown) for reconcile; a class with
 * no probe stays unresolved until it gives up after `maxReconcileAttempts`.
 * Only this file names `recordActionIntent`, `settleAction` and `markUndone`
 * (`__tests__/single-owner.test.ts`).
 */

export type ProbeVerdict = 'done' | 'failed' | 'unknown';
export type ActionProbe = (action: MissionAction) => Promise<ProbeVerdict>;
export type ActionProbes = Partial<Record<MissionActionClass, ActionProbe>>;

export type UndoResult = { ok: true; result?: unknown } | { ok: false; error: string };
/** Runs a class's undo recipe (parsed JSON from `undo_recipe_json`). Throwing counts as `{ ok: false }`. */
export type UndoPort = (recipe: unknown, action: MissionAction) => Promise<UndoResult>;
export type UndoPorts = Partial<Record<MissionActionClass, UndoPort>>;

export type ActGuardResult = { ok: true } | { ok: false; code: string };

export interface ActionLedgerDeps {
  store: MissionLedgerStore;
  /** Built over the SAME raw store handle as `store` (`createMissionAuditView`), so `atomic` covers both. */
  audit: MissionAudit;
  probes?: ActionProbes;
  undoPorts?: UndoPorts;
  /** Pure-read Act guard (D-P2-2); required before an undo runs. Absent = undo refuses `no_guard`. */
  guard?: (missionId: string) => Promise<ActGuardResult>;
  now?: () => number;
  newId?: () => string;
  /** An intent younger than this is `in_flight`; older ones are reconciled (default 10 minutes). */
  leaseMs?: number;
  /** Unknown probe answers before an intent settles `failed` (default 5). */
  maxReconcileAttempts?: number;
}

export const DEFAULT_LEASE_MS = 10 * 60 * 1000;
export const DEFAULT_MAX_RECONCILE = 5;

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
  /** Required when `reversible`; JSON-serialised and stored raw, so it carries ids, never secrets. */
  undoRecipe?: unknown;
  /** `<missionId>:<backlogItemId>:<class>:<target>`: the same effect reached twice records once. */
  idempotencyKey?: string;
  parentActionId?: string;
}

export type RecordResult =
  /** A new intent: perform the effect, then `settle`. */
  | { status: 'recorded'; action: MissionAction }
  /** The effect already happened (done, undone or undo_failed): skip it. */
  | { status: 'skip'; action: MissionAction }
  /** Another run holds a live intent for this key: refuse. */
  | { status: 'in_flight'; action: MissionAction }
  /** A previous attempt with this key failed: use a new key to retry. */
  | { status: 'failed'; action: MissionAction };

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
  | Exclude<RecordResult, { status: 'recorded' }>;

export type ReconcileOutcome = 'done' | 'failed' | 'unknown' | 'gave_up' | 'raced';

export type UndoOutcome =
  | { ok: true; undo: MissionAction; original: MissionAction }
  | { ok: false; code: string };

export type UndoSinceOutcome = {
  undone: string[];
  skipped: string[];
  stoppedAt?: { id: string; code: string };
};

const toJson = (v: unknown): string => JSON.stringify(v) ?? 'null';

export class MissionActionLedger {
  readonly #d: ActionLedgerDeps;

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
    if (input.reversible && input.undoRecipe === undefined)
      throw new Error('undo_recipe_required: a reversible action needs a recipe');
    const found = this.#d.store.atomic((): RecordResult => {
      const existing =
        input.idempotencyKey === undefined
          ? null
          : this.#d.store.findActionByKey(input.idempotencyKey);
      if (existing !== null) return this.#classify(existing);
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
        ...(input.undoRecipe !== undefined ? { undoRecipeJson: toJson(input.undoRecipe) } : {}),
        ...(input.parentActionId !== undefined ? { parentActionId: input.parentActionId } : {}),
        ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
      });
      return { status: 'recorded', action };
    });
    if (found.status !== 'in_flight') return found;
    // A live-looking intent older than the lease is a crashed one: ask its target first.
    const age = this.#now() - Date.parse(found.action.createdAt);
    if (age <= this.#lease()) return found;
    await this.#reconcileOne(found.action);
    const fresh = this.#d.store.getAction(found.action.id);
    return fresh === null ? found : this.#classify(fresh);
  }

  #classify(a: MissionAction): RecordResult {
    if (a.state === 'intent') return { status: 'in_flight', action: a };
    if (a.state === 'failed') return { status: 'failed', action: a };
    return { status: 'skip', action: a };
  }

  /** Settles an `intent` atomically with its event. Null (nothing written) when the row is not an `intent`. */
  settle(id: string, outcome: SettleInput): MissionAction | null {
    return this.#d.store.atomic(() => {
      const resultJson =
        outcome.result === undefined
          ? undefined
          : JSON.stringify(
              redactJson({ v: JSON.parse(toJson(outcome.result)) as unknown }).v ?? null,
            );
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
      return action;
    });
  }

  /**
   * Record, run `effect`, settle. The effect runs only after the intent committed; an effect that
   * throws leaves the intent for `reconcile` (its outcome is unknown) and rethrows.
   */
  async run(
    input: RecordInput,
    effect: (action: MissionAction) => Promise<EffectOutcome>,
  ): Promise<RunResult> {
    const rec = await this.record(input);
    if (rec.status !== 'recorded') return rec;
    const out = await effect(rec.action);
    const settled = this.settle(rec.action.id, {
      state: out.state ?? 'done',
      actor: input.actor,
      ...(out.costUsd !== undefined ? { costUsd: out.costUsd } : {}),
      ...(out.result !== undefined ? { result: out.result } : {}),
    });
    return { status: 'ran', action: settled ?? rec.action };
  }

  async #reconcileOne(action: MissionAction, probes?: ActionProbes): Promise<ReconcileOutcome> {
    const probe = (probes ?? this.#d.probes ?? {})[action.actionClass];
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
    const attempts = this.#d.store.bumpReconcile(action.id);
    if (attempts === null) return 'raced';
    if (attempts < (this.#d.maxReconcileAttempts ?? DEFAULT_MAX_RECONCILE)) return 'unknown';
    this.#d.store.atomic(() => {
      const settled = this.#settleReconciled(action, 'failed', { reason: 'reconcile_gave_up' });
      if (!settled) return;
      this.#d.audit.append({
        missionId: action.missionId,
        kind: 'fyi',
        actor: 'system',
        parentId: action.eventId,
        payload: {
          title: `could not confirm ${action.actionClass} ${action.target}`,
          code: 'reconcile_gave_up',
          actionId: action.id,
        },
      });
    });
    return 'gave_up';
  }

  #settleReconciled(
    action: MissionAction,
    state: 'done' | 'failed',
    result: unknown,
  ): MissionAction | null {
    return this.#d.store.atomic(() => {
      const settled = this.settle(action.id, { state, actor: 'system', result });
      // A crashed undo that did happen (or not) closes its original with it.
      if (settled !== null && action.actionClass === 'undo' && action.parentActionId !== null)
        this.#d.store.markUndone(
          action.parentActionId,
          state === 'done' ? 'undone' : 'undo_failed',
        );
      return settled;
    });
  }

  /** Reconciles every intent older than the lease, using `probes` (default: the constructor's). */
  async reconcile(
    probes?: ActionProbes,
  ): Promise<Array<{ id: string; outcome: ReconcileOutcome }>> {
    const cutoff = new Date(this.#now() - this.#lease()).toISOString();
    const out: Array<{ id: string; outcome: ReconcileOutcome }> = [];
    for (const action of this.#d.store.listIntents(cutoff))
      out.push({ id: action.id, outcome: await this.#reconcileOne(action, probes) });
    return out;
  }

  async undo(actionId: string, actor: MissionActor): Promise<UndoOutcome> {
    const original = this.#d.store.getAction(actionId);
    if (original === null) return { ok: false, code: 'not_found' };
    if (original.state !== 'done') return { ok: false, code: 'not_done' };
    if (!original.reversible || original.undoRecipeJson === null)
      return { ok: false, code: 'not_reversible' };
    if (original.actionClass === 'undo') return { ok: false, code: 'not_reversible' };
    const port = this.#d.undoPorts?.[original.actionClass];
    if (port === undefined) return { ok: false, code: 'no_undo_port' };
    if (this.#d.guard === undefined) return { ok: false, code: 'no_guard' };
    const guard = await this.#d.guard(original.missionId);
    if (!guard.ok) return { ok: false, code: `guard:${guard.code}` };

    const rec = await this.record({
      missionId: original.missionId,
      actor,
      toolName: 'undo',
      class: 'undo',
      target: original.target,
      reversible: false,
      parentActionId: original.id,
      idempotencyKey: `undo:${original.id}`,
      ...(original.goalId !== null ? { goalId: original.goalId } : {}),
    });
    if (rec.status === 'in_flight') return { ok: false, code: 'undo_in_flight' };
    if (rec.status !== 'recorded') return { ok: false, code: 'undo_already_attempted' };

    let result: UndoResult;
    try {
      result = await port(JSON.parse(original.undoRecipeJson) as unknown, original);
    } catch (e) {
      result = { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    const undo = this.#d.store.atomic(() => {
      const settled = this.settle(rec.action.id, {
        state: result.ok ? 'done' : 'failed',
        actor,
        result: result.ok
          ? { undoOf: original.id, ...{ result: result.result } }
          : { undoOf: original.id, error: result.error },
      });
      this.#d.store.markUndone(original.id, result.ok ? 'undone' : 'undo_failed');
      return settled ?? rec.action;
    });
    const after = this.#d.store.getAction(original.id) ?? original;
    return result.ok ? { ok: true, undo, original: after } : { ok: false, code: 'undo_failed' };
  }

  /** Undoes every reversible `done` action created at or after `sinceIso`, newest first; stops at the first failure. */
  async undoSince(
    missionId: string,
    sinceIso: string,
    actor: MissionActor,
  ): Promise<UndoSinceOutcome> {
    const rows = this.#d.store
      .listActions(missionId)
      .filter((a) => a.createdAt >= sinceIso && a.state === 'done' && a.actionClass !== 'undo')
      .reverse();
    const out: UndoSinceOutcome = { undone: [], skipped: [] };
    for (const row of rows) {
      if (!row.reversible) {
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
