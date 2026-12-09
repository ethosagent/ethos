import type {
  BacklogItem,
  Constitution,
  Mission,
  MissionActor,
  MissionCharter,
  MissionEvent,
  MissionStoreNoUpdate,
  MissionVersion,
  VerificationLevel,
} from '@ethosagent/types';
import { missionActor } from '../actor';
import { canonicalJson, MAX_AVAILABLE_LEVEL } from '../charter';
import { currentVersion } from '../current-version';
import { payloadOf } from '../event-payload';
import { skippedByMission } from '../retry-item';
import { sha256 } from '../sha256';
import type { MissionAudit } from '../tell/audit';
import type { MissionDecisionService } from '../tell/questions';
import {
  describePremortem,
  ensurePremortem,
  isDemoOnly,
  type Premortem,
  type PremortemPort,
  type PremortemRecord,
  premortemsOf,
  unmappedRisks,
} from '../think/premortem';
import { isVersionVerifyItem } from '../think/version-plan';
import { yoloActive } from '../yolo-active';
import { type ActivationSignature, signedActivation } from './activation';
import type { ActBridgeResult } from './bridge';
import { reissuedFixes } from './ci-repair';

const DEAD: ReadonlyArray<BacklogItem['state']> = ['failed', 'parked', 'rejected'];

/** A plan item that ended without being done, as the blocked reason names it: the newest decision's reason, if any. */
export interface DeadItem {
  id: string;
  title: string;
  state: BacklogItem['state'];
  reason?: string;
}

function deadItem(events: readonly MissionEvent[], i: BacklogItem): DeadItem {
  const last = events.filter((e) => e.kind === 'decision' && e.refId === i.id).at(-1);
  const why = i.state === 'rejected' && last !== undefined ? payloadOf(last).reason : undefined;
  return {
    id: i.id,
    title: i.title,
    state: i.state,
    ...(typeof why === 'string' && why !== '' ? { reason: why } : {}),
  };
}

/** The verifier behind `achieve`: plan 03's goal verifier running the locked version suite in its sandbox. */
export interface VersionVerifierPort {
  verify(input: {
    missionId: string;
    versionId: string;
    specJson: string;
    specSha256: string;
    /** Plan items the mission skipped (`skippedByMission`): `rejected`, and they do not block the version. */
    skipped?: readonly string[];
  }): Promise<{ passed: boolean; level: VerificationLevel }>;
}

export interface MissionVersionsDeps {
  store: Pick<
    MissionStoreNoUpdate,
    | 'listVersions'
    | 'insertVersion'
    | 'lockVersionSpec'
    | 'setVersionState'
    | 'listBacklog'
    | 'listEvents'
    | 'getMission'
  >;
  audit: Pick<MissionAudit, 'append'>;
  questions: Pick<
    MissionDecisionService,
    'ask' | 'takeApproval' | 'answerOf' | 'closeOpenIfYolo' | 'open'
  >;
  /** Read per call, so turning `missions.allowYolo` off takes effect on the next tick. */
  constitution: () => Promise<Constitution>;
  /** One write transaction on the handle the audit appends to; absent, `fn` just runs. */
  atomic?: <T>(fn: () => T) => T;
  /** Writes the pre-mortem every version after v0 needs; absent, such a version never locks. */
  premortem?: PremortemPort | undefined;
  /** Runs a locked version's suite; absent, no version is ever achieved. */
  verifier?: VersionVerifierPort | undefined;
  /** The clock of the level-4 silence rule. Default: the system clock. */
  now?: () => Date;
  /** Test seam for the level cap (`MAX_AVAILABLE_LEVEL`); production code leaves it unset. */
  maxAvailableLevel?: number | undefined;
  /** `lost()`: the tick's write lock could not be taken again after the premortem call, so it writes nothing. */
  tickLock?: { lost(): boolean } | undefined;
}

export interface AdvanceResult {
  /** The version id locked this call. */
  locked?: string;
  /** The version id the owner was asked about this call. */
  asked?: string;
}

/**
 * Who approved a version's scope: the owner, 24 hours of silence at level 4, the mission under YOLO,
 * or (v0 only) the owner's activation sha.
 */
export type ScopeBy = 'owner' | 'silence' | 'auto' | 'activation';

/** A decided scope on its way to the lock. `actor` and `signedEventId` are set for `activation` only. */
interface Scope {
  by: ScopeBy;
  specSha256: string;
  actor?: MissionActor;
  signedEventId?: string;
}
export type ScopeCode =
  | 'not_found'
  | 'not_lockable'
  | 'premortem_missing'
  | 'premortem_unmapped'
  | 'demo_only_spec'
  | 'awaiting_owner'
  | 'declined';
export type ScopeResult =
  | { ok: true; by: ScopeBy; specSha256: string }
  | { ok: false; code: ScopeCode };
export type LockResult =
  | { ok: true; by: ScopeBy; specSha256: string }
  | { ok: false; code: ScopeCode | 'already_locked' | 'spec_changed' | 'approval_used' };
export type AchieveResult =
  | { ok: true }
  | {
      ok: false;
      code:
        | 'not_found'
        | 'not_achievable'
        | 'no_verifier'
        | 'spec_mismatch'
        | 'verifier_error'
        | 'suite_failed'
        | 'not_verified';
    };

/** Level-4 silence: an open scope question this old is consent. */
export const SILENCE_CONSENT_MS = 24 * 60 * 60 * 1000;

/**
 * What a lock freezes: the version id and its done-when and, after v0, the pre-mortem risks with
 * their checks (so a changed risk check is a changed hash), and the hash the owner is asked to approve.
 */
function specOf(
  v: MissionVersion,
  premortem: Premortem | null,
): { specJson: string; specSha256: string } {
  const specJson = canonicalJson({
    version: v.versionId,
    done_when: v.doneWhenMd,
    ...(premortem === null
      ? {}
      : { premortem: { risks: premortem.risks, checks: premortem.checks } }),
  });
  return { specJson, specSha256: sha256(specJson) };
}

/**
 * The question key of one version sign-off. The hash covers the version id AND its spec, so two
 * long ids that clip alike never share a key, and a changed done-when is a new question.
 */
export const versionKey = (versionId: string, specSha256: string): string =>
  `version:${versionId.slice(0, 24)}:${sha256(`${versionId}\n${specSha256}`).slice(0, 16)}`;

const lockable = (v: MissionVersion): boolean => v.state === 'draft' || v.state === 'scoped';

/** The `fyi` payload code of a version whose lock is stuck on its premortem. */
const STALL_CODE = 'premortem_stalled';

/**
 * Version progression (plan D9). The current version is the lowest-ordinal one not `achieved` or
 * `parked` (`scopeOpen` reads the same rule).
 *
 * - `scope(mission, versionId)` decides whether the version's scope is accepted, by level: the mission
 *   at once under YOLO (mission mode AND `missions.allowYolo`, actor `mission:auto`, with an FYI the
 *   owner may override); the owner at level 3 and below (ONE question per spec, `MissionDecisionService.ask`,
 *   key `versionKey`); at level 4, 24 hours of silence on that question is consent
 *   (`SILENCE_CONSENT_MS`; only when the level cap lets a mission reach 4, `maxAvailableLevel`, so it is
 *   unreachable while `MAX_AVAILABLE_LEVEL` is 1). It writes `version_scoped` and moves the version to
 *   `scoped`. After v0 it first ensures the pre-mortem (`think/premortem.ts`), whose risks and checks
 *   the owner sees in the question and which are part of the spec being approved.
 * - `lock(mission, versionId)` scopes, then freezes the spec: canonical JSON and its SHA-256 written once
 *   (`lockVersionSpec`; the store trigger refuses a second), the `locked` state and a `version_locked`
 *   event. v0 follows the same path, so it needs the owner in standard mode and is locked by
 *   `mission:auto` under YOLO. After v0 it refuses `premortem_missing` (no premortem event for the
 *   version) and `premortem_unmapped` (a risk with no check that exists), inside the same transaction
 *   that locks, so no caller can skip it. The question carries the spec hash (`spec_sha256`) and its
 *   full text; the lock happens only if the version's spec still hashes to the approved one, in the
 *   SAME transaction that records the approval as used, so a failed lock never strands an approval.
 *   Pinned by `version-lock.test.ts`, `version-premortem.test.ts`, `questions-binding.test.ts`.
 * - `achieve(mission, versionId)` marks a locked version `achieved` only when `VersionVerifierPort`
 *   reports its suite passed at level `verified` (`version-achieved.test.ts`).
 * - `advance`, run by `MissionRunner.tick` before the Act bridge, closes the open questions of a mission
 *   that is now in YOLO, makes sure a row exists for every charter version (idempotent) and locks the
 *   current one. v0 is signed by the owner's activation: the draft to active `state_changed` event
 *   (owner actor) carries the charter sha it activated (`signedActivation`), and while the row still
 *   carries that sha and v0's done-when is still the charter's, v0 locks with `by: 'activation'` and no
 *   question (actor the activating owner, `mission:auto` under YOLO; the event names the signing event
 *   as `signed_event_id`). A moved sha takes the question path (`version-v0-activation.test.ts`).
 *   An override to "Not yet" un-locks a version that has not started (`MissionDecisionService.decide`).
 *   `markStarted` moves a locked version to `in_progress` once one of its items has a goal.
 *
 * Not built here, and said plainly: the version suite is the spec's text, not yet a `VerifierSpec`; the level-4 "24 hours of silence is consent"
 * sender (`renderClockSentence`) is only the sentence; the silent consent leaves the question open on the
 * web page. The version row is written once from the charter (`#ensureRows`), so an edited charter
 * done-when does not reach an existing row. Pinned by `mission-yolo-never-waits.test.ts`.
 */
export class MissionVersions {
  readonly #deps: MissionVersionsDeps;

  constructor(deps: MissionVersionsDeps) {
    this.#deps = deps;
  }

  async advance(mission: Mission, charter: MissionCharter): Promise<AdvanceResult> {
    const { store, questions } = this.#deps;
    await questions.closeOpenIfYolo(mission.id);
    this.#ensureRows(mission, charter);
    const versions = [...store.listVersions(mission.id)].sort((a, b) => a.ordinal - b.ordinal);
    const current = versions.find((v) => v.state !== 'achieved' && v.state !== 'parked');
    if (current === undefined || !lockable(current)) return {};
    if (current === versions[0]) {
      // v0: the owner's activation sha signs it. A row that moved since (a charter saved after
      // activation) is not signed, so it takes the question path like any other version: standard
      // asks, YOLO decides itself. Never a silent stall (`version-v0-activation.test.ts`).
      const signed = this.#activation(mission, charter, current);
      if (signed !== null && signed !== 'spec_changed') {
        const yolo = yoloActive(mission.mode, await this.#deps.constitution());
        const result = await this.#finish(mission, current, {
          by: 'activation',
          specSha256: specOf(current, null).specSha256,
          actor: yolo ? 'mission:auto' : signed.actor,
          signedEventId: signed.eventId,
        });
        return result.ok ? { locked: current.versionId } : {};
      }
    }
    // One model call per tick: `#decideAndLock` decides once and reuses the decision.
    const { result, created } = await this.#decideAndLock(mission, current);
    if (result.ok) return { locked: current.versionId };
    return created ? { asked: current.versionId } : {};
  }

  /** Decides the version's scope (see the class comment) and records it: `scoped` plus a `version_scoped` event. */
  async scope(mission: Mission, versionId: string): Promise<ScopeResult> {
    const { result } = await this.#decide(mission, versionId);
    if (!result.ok) return result;
    return this.#run((): ScopeResult => {
      // Read again inside the transaction: the row may have moved while the decision awaited.
      const fresh = this.#find(mission.id, versionId);
      if (fresh === undefined || !lockable(fresh)) return { ok: false, code: 'not_lockable' };
      this.#markScoped(mission, fresh, result);
      return result;
    });
  }

  /** Scopes, then freezes the spec once. See the class comment for the refusals. */
  async lock(mission: Mission, versionId: string): Promise<LockResult> {
    const v = this.#find(mission.id, versionId);
    if (v === undefined) return { ok: false, code: 'not_found' };
    if (v.state === 'locked') return { ok: false, code: 'already_locked' };
    if (!lockable(v)) return { ok: false, code: 'not_lockable' };
    return (await this.#decideAndLock(mission, v)).result;
  }

  /**
   * Decides the scope, then locks on it, writing the stall FYI for either refusal. `created` is true
   * only when the decision asked the owner a new question (and the lock therefore did not happen).
   */
  async #decideAndLock(
    mission: Mission,
    v: MissionVersion,
  ): Promise<{ result: LockResult; created: boolean }> {
    const { result: scope, created } = await this.#decide(mission, v.versionId);
    const result: LockResult = scope.ok ? await this.#finish(mission, v, scope) : scope;
    if (!result.ok) this.#noteStall(mission, v.versionId, result.code);
    return { result, created };
  }

  /**
   * Locks on a decision, after reading YOLO again: a scope decided `auto` is only honoured while
   * `missions.allowYolo` is still on once the premortem and question awaits are done. Pinned by
   * `version-review-fixes.test.ts`, "allowYolo turned off during the scope step".
   */
  async #finish(mission: Mission, v: MissionVersion, scope: Scope): Promise<LockResult> {
    const auto = scope.by === 'auto' || scope.actor === 'mission:auto';
    if (auto && !yoloActive(mission.mode, await this.#deps.constitution())) {
      return { ok: false, code: 'awaiting_owner' };
    }
    return this.#lock(mission, v, scope);
  }

  /**
   * v0's signature: the owner's activation event whose sha the row still carries, and a v0 whose
   * done-when is still the charter's (`spec_changed` otherwise, so a rewritten done-when is never
   * locked under the old signature). Null when nothing signs it.
   */
  #activation(
    mission: Mission,
    charter: MissionCharter,
    v: MissionVersion,
  ): ActivationSignature | 'spec_changed' | null {
    const { store } = this.#deps;
    const row = store.getMission(mission.id) ?? mission;
    const signed = signedActivation(store.listEvents(mission.id), row.charterSha256);
    if (signed === null) return null;
    return charter.versions[0]?.done_when === v.doneWhenMd ? signed : 'spec_changed';
  }

  /** One `fyi` per version when a lock is refused for want of a mapped premortem; not repeated on later ticks. */
  #noteStall(mission: Mission, versionId: string, code: string): void {
    if (code !== 'premortem_missing' && code !== 'premortem_unmapped' && code !== 'demo_only_spec')
      return;
    // The lock is gone (a Think turn could not take it back): no store write. Pinned by `think-stale.test.ts`.
    if (this.#deps.tickLock?.lost() === true) return;
    const { store, audit } = this.#deps;
    const seen = store.listEvents(mission.id).some((e) => {
      if (e.kind !== 'fyi' || e.refId !== versionId) return false;
      try {
        return JSON.parse(e.payloadJson).code === STALL_CODE;
      } catch {
        return false;
      }
    });
    if (seen) return;
    audit.append({
      missionId: mission.id,
      kind: 'fyi',
      actor: 'system',
      refStore: 'missions',
      refId: versionId,
      payload: {
        code: STALL_CODE,
        version_id: versionId,
        reason: code,
        text: `${versionId} cannot lock: ${code === 'premortem_missing' ? 'no premortem was written' : code === 'demo_only_spec' ? 'every check needs the demo recording, and a recording alone cannot lock a version' : 'a premortem risk has no check'} (${code}).`,
        options: [],
      },
    });
  }

  /** Marks a locked version achieved once its suite passed at level `verified`; see the class comment. */
  async achieve(mission: Mission, versionId: string): Promise<AchieveResult> {
    const { store, audit, verifier } = this.#deps;
    const v = this.#find(mission.id, versionId);
    if (v === undefined) return { ok: false, code: 'not_found' };
    if (
      (v.state !== 'locked' && v.state !== 'in_progress') ||
      v.specJson === null ||
      v.specSha256 === null
    )
      return { ok: false, code: 'not_achievable' };
    if (verifier === undefined) return { ok: false, code: 'no_verifier' };
    const { specJson, specSha256 } = v;
    if (sha256(specJson) !== specSha256) return { ok: false, code: 'spec_mismatch' };
    let verdict: { passed: boolean; level: VerificationLevel };
    const skipped = this.#skipped(mission.id, versionId);
    try {
      verdict = await verifier.verify({
        missionId: mission.id,
        versionId,
        specJson,
        specSha256,
        ...(skipped.length > 0 ? { skipped } : {}),
      });
    } catch {
      return { ok: false, code: 'verifier_error' };
    }
    if (!verdict.passed) return { ok: false, code: 'suite_failed' };
    if (verdict.level !== 'verified') return { ok: false, code: 'not_verified' };
    return this.#run((): AchieveResult => {
      const fresh = this.#find(mission.id, versionId);
      if (
        fresh?.specSha256 !== specSha256 ||
        (fresh.state !== 'locked' && fresh.state !== 'in_progress')
      )
        return { ok: false, code: 'not_achievable' };
      store.setVersionState(mission.id, versionId, 'achieved');
      audit.append({
        missionId: mission.id,
        kind: 'version_achieved',
        actor: 'system',
        refStore: 'missions',
        refId: versionId,
        payload: {
          version_id: versionId,
          spec_sha256: specSha256,
          level: verdict.level,
          ...(skipped.length > 0 ? { skipped } : {}),
        },
      });
      return { ok: true };
    });
  }

  /**
   * The version's `rejected` plan items the mission itself left out, in backlog order: its own skip, split or
   * superseded fix (`skippedByMission`, retry-item.ts), or a turned-down CI fix it issued again (`reissuedFixes`,
   * whose re-issue is a plan item of the version and must itself be done). The verifier leaves out only these, so
   * the achieve step and the verifier count the same items (live auth-flow-local 2026-12-09: a re-issued fix left
   * out here but not named to the verifier refused v0 with `suite_failed` on every tick). Pinned by
   * `version-achieve-replaced.test.ts`.
   */
  #skipped(missionId: string, versionId: string): string[] {
    const { store } = this.#deps;
    const events = store.listEvents(missionId);
    const replaced = reissuedFixes(events);
    return store
      .listBacklog(missionId)
      .filter(
        (i) =>
          i.sourceKind === 'plan' &&
          i.versionId === versionId &&
          i.state === 'rejected' &&
          (replaced.has(i.id) || skippedByMission(events, i.id)),
      )
      .map((i) => i.id);
  }

  /**
   * The tick's achieve step: the CURRENT version, when it is locked or in progress and has plan
   * items, is achieved once every one of them is `done` and `achieve` (the aggregate verifier) says
   * so. An item still moving (`proposed`, `adopted`, `in_goal`; the verify item only once it runs)
   * waits and returns `{}`, even beside a dead one; once nothing moves, one that ended `failed`,
   * `parked` or `rejected` returns `{ blocked: 'item_not_done', dead }` (each dead item and why) and
   * the verifier is never asked, so a version never passes over a dead item. The one exemption (owner decision 3): a
   * `rejected` item the MISSION skipped (`skippedByMission`, its newest decision is `item_skip` by
   * `mission:auto`), or a turned-down CI fix it issued again (`#skipped`), is not dead; it is left out, passed to the verifier as `skipped` and listed in
   * `version_achieved`. A version with no plan item (brief items only), or whose items were all skipped,
   * is not achieved here. Enforcer of "achieved only when verified and merged" with
   * `createVersionVerifier`; pinned by `version-achieve-tick.test.ts`.
   */
  async achieveIfDone(
    mission: Mission,
  ): Promise<{ achieved?: string; blocked?: string; dead?: DeadItem[] }> {
    const { store } = this.#deps;
    const current = currentVersion(store.listVersions(mission.id));
    if (current === undefined || (current.state !== 'locked' && current.state !== 'in_progress'))
      return {};
    // Left out: the mission's own skips and the turned-down CI fixes it issued again (`#skipped`, which the verifier
    // is told, so both count the same items).
    const skipped = new Set(this.#skipped(mission.id, current.versionId));
    const events = store.listEvents(mission.id);
    const items = store
      .listBacklog(mission.id)
      .filter(
        (i) => i.sourceKind === 'plan' && i.versionId === current.versionId && !skipped.has(i.id),
      );
    if (items.length === 0) return {};
    // Work still moving waits, whatever else ended: a dead item blocks only once nothing else can move. The verify
    // item waiting to start is not moving: it starts only after every other item finished (`othersFinished`).
    const moving = items.some(
      (i) =>
        (i.state === 'in_goal' || i.state === 'adopted' || i.state === 'proposed') &&
        !(isVersionVerifyItem(i) && i.state !== 'in_goal'),
    );
    if (moving) return {};
    const dead = items.filter((i) => DEAD.includes(i.state));
    if (dead.length > 0) {
      return { blocked: 'item_not_done', dead: dead.map((i) => deadItem(events, i)) };
    }
    if (items.some((i) => i.state !== 'done')) return {};
    const result = await this.achieve(mission, current.versionId);
    return result.ok ? { achieved: current.versionId } : { blocked: result.code };
  }

  /** A locked version whose first item now has a goal becomes `in_progress`. */
  markStarted(mission: Mission, result: Pick<ActBridgeResult, 'goals'>): void {
    if (result.goals.length === 0) return;
    const { store } = this.#deps;
    const started = new Set(
      store
        .listBacklog(mission.id)
        .filter((i) => result.goals.some((g) => g.itemId === i.id))
        .map((i) => i.versionId),
    );
    for (const v of store.listVersions(mission.id)) {
      if (v.state === 'locked' && started.has(v.versionId)) {
        store.setVersionState(mission.id, v.versionId, 'in_progress');
      }
    }
  }

  #ensureRows(mission: Mission, charter: MissionCharter): void {
    const { store } = this.#deps;
    const rows = store.listVersions(mission.id);
    const have = new Set(rows.map((v) => v.versionId));
    // The first rows follow the charter order. A version added later goes LAST (max + 1), never at
    // ordinal 0, so it is not mistaken for the first version (`#isFirst`) and cannot skip its premortem.
    let next = rows.length === 0 ? 0 : Math.max(...rows.map((v) => v.ordinal)) + 1;
    charter.versions.forEach((v, index) => {
      if (have.has(v.id)) return;
      const ordinal = rows.length === 0 ? index : next++;
      try {
        store.insertVersion({
          missionId: mission.id,
          versionId: v.id,
          ordinal,
          title: v.id,
          doneWhenMd: v.done_when,
        });
      } catch {
        // Another host inserted the same version first: the primary key refused the second.
      }
    });
  }

  #run<T>(fn: () => T): T {
    return this.#deps.atomic === undefined ? fn() : this.#deps.atomic(fn);
  }

  #newestPremortemId(missionId: string, versionId: string): string | undefined {
    return premortemsOf(this.#deps.store.listEvents(missionId), versionId).at(-1)?.eventId;
  }

  #find(missionId: string, versionId: string): MissionVersion | undefined {
    return this.#deps.store.listVersions(missionId).find((v) => v.versionId === versionId);
  }

  /**
   * The first version of the mission: the head of `listVersions` (ordered by ordinal, then rowid, so the
   * earliest inserted). Never decided by `ordinal === 0` alone; the only version exempt from a premortem.
   */
  #isFirst(mission: Mission, v: MissionVersion): boolean {
    return this.#deps.store.listVersions(mission.id)[0]?.versionId === v.versionId;
  }

  /** The premortem a lock needs, from the events (sync, so it can run inside the lock transaction). */
  #premortemOf(
    mission: Mission,
    v: MissionVersion,
  ): { ok: true; record: PremortemRecord | null } | { ok: false; code: ScopeCode } {
    if (this.#isFirst(mission, v)) return { ok: true, record: null };
    const record = premortemsOf(this.#deps.store.listEvents(mission.id), v.versionId).at(-1);
    if (record === undefined) return { ok: false, code: 'premortem_missing' };
    if (unmappedRisks(record.premortem).length > 0)
      return { ok: false, code: 'premortem_unmapped' };
    // The enforcer of `demo_only_spec` (pinned by `demo-not-sufficient.test.ts`): `scope` and `lock` both read this.
    if (isDemoOnly(record.premortem)) return { ok: false, code: 'demo_only_spec' };
    return { ok: true, record };
  }

  /** `scope` without its write: ensures the premortem, then reads or asks for the approval. */
  async #decide(
    mission: Mission,
    versionId: string,
  ): Promise<{ result: ScopeResult; created: boolean }> {
    const fail = (code: ScopeCode, created = false) => ({
      result: { ok: false, code } as ScopeResult,
      created,
    });
    const { questions } = this.#deps;
    const version = this.#find(mission.id, versionId);
    if (version === undefined) return fail('not_found');
    if (!lockable(version)) return fail('not_lockable');
    const yolo = yoloActive(mission.mode, await this.#deps.constitution());
    if (!this.#isFirst(mission, version)) {
      const stateBefore = this.#deps.store.getMission(mission.id)?.state;
      const newestBefore = this.#newestPremortemId(mission.id, versionId);
      await ensurePremortem(
        {
          llm: this.#deps.premortem,
          store: this.#deps.store,
          audit: this.#deps.audit,
          // The draft may run with the caller's write lock given back: the mission or the version
          // may have moved meanwhile, and then the draft is dropped, not written: the lock was lost,
          // the state or the spec moved, or another process's tick wrote a premortem in that time.
          stillCurrent: () => {
            if (this.#deps.tickLock?.lost() === true) return false;
            const now = this.#find(mission.id, versionId);
            return (
              this.#newestPremortemId(mission.id, versionId) === newestBefore &&
              this.#deps.store.getMission(mission.id)?.state === stateBefore &&
              now !== undefined &&
              lockable(now) &&
              now.doneWhenMd === version.doneWhenMd
            );
          },
        },
        {
          missionId: mission.id,
          versionId,
          title: version.title,
          doneWhenMd: version.doneWhenMd,
        },
        yolo ? 'mission:auto' : missionActor(mission.id),
      );
    }
    const pm = this.#premortemOf(mission, version);
    if (!pm.ok) return fail(pm.code);
    const spec = specOf(version, pm.record?.premortem ?? null);
    const key = versionKey(versionId, spec.specSha256);
    const ok = (by: ScopeBy) => ({
      result: { ok: true, by, specSha256: spec.specSha256 } as ScopeResult,
      created: false,
    });
    const ask = () =>
      questions.ask({
        missionId: mission.id,
        text: [
          `Start ${version.title}? Done when: ${version.doneWhenMd}`,
          ...(pm.record === null ? [] : [describePremortem(pm.record.premortem)]),
          `Spec sha: ${spec.specSha256.slice(0, 12)}`,
        ].join('\n'),
        options: [{ label: 'Start it', approve: true }, { label: 'Not yet' }],
        recommended: 0,
        key,
        version: { id: versionId, specSha256: spec.specSha256 },
      });
    let state = questions.answerOf(mission.id, key);
    if (state === 'none') {
      const res = await ask();
      // The FYI is written once; a lock that did not happen is retried from it, not re-announced.
      if (yolo && res.kind === 'fyi') state = 'decided';
      else return fail('awaiting_owner', res.kind === 'asked' && res.created);
    }
    if (state === 'declined') return fail('declined');
    if (yolo) {
      return state === 'decided' || state === 'approved' ? ok('auto') : fail('awaiting_owner');
    }
    if (state === 'approved') return ok('owner');
    if (state === 'open' && this.#silent(mission, key)) return ok('silence');
    return fail('awaiting_owner');
  }

  /** Level 4 only, and only where the level cap lets a mission reach it: the scope question is a day old. */
  #silent(mission: Mission, key: string): boolean {
    if (mission.level < 4 || (this.#deps.maxAvailableLevel ?? MAX_AVAILABLE_LEVEL) < 4) {
      return false;
    }
    const asked = this.#deps.questions.open(mission.id).find((q) => q.key === key);
    if (asked === undefined) return false;
    const now = (this.#deps.now?.() ?? new Date()).getTime();
    return now - Date.parse(asked.at) >= SILENCE_CONSENT_MS;
  }

  /** `scoped` plus the `version_scoped` event, once (a version already `scoped` is left alone). */
  #markScoped(mission: Mission, v: MissionVersion, scope: Scope): void {
    if (v.state !== 'draft') return;
    this.#deps.store.setVersionState(mission.id, v.versionId, 'scoped', scope.by);
    const actor: MissionActor =
      scope.actor ??
      (scope.by === 'auto'
        ? 'mission:auto'
        : scope.by === 'silence'
          ? 'system'
          : missionActor(mission.id));
    this.#deps.audit.append({
      missionId: mission.id,
      kind: 'version_scoped',
      actor,
      refStore: 'missions',
      refId: v.versionId,
      payload: { version_id: v.versionId, spec_sha256: scope.specSha256, by: scope.by },
    });
  }

  /**
   * The scope write, the approval's use and the lock, in ONE transaction: if the lock throws, the
   * approval is not spent and the version is still `draft`. The version row and its pre-mortem are read
   * again inside it, so a spec that changed since the question was asked does not lock, and a version
   * after v0 without a fully mapped premortem never does (the enforcer of `premortem_unmapped`).
   */
  #lock(mission: Mission, asked: MissionVersion, scope: Scope): LockResult {
    const { store, audit, questions } = this.#deps;
    return this.#run((): LockResult => {
      const fresh = this.#find(mission.id, asked.versionId);
      if (fresh === undefined || !lockable(fresh)) return { ok: false, code: 'not_lockable' };
      // The enforcer of "v0 locks only on the owner's activation sha": the signature is read again in
      // the transaction that locks, so a charter saved after the first read cannot ride on it.
      if (scope.by === 'activation') {
        const row = store.getMission(mission.id) ?? mission;
        if (
          signedActivation(store.listEvents(mission.id), row.charterSha256)?.eventId !==
          scope.signedEventId
        ) {
          return { ok: false, code: 'spec_changed' };
        }
      }
      const pm = this.#premortemOf(mission, fresh);
      if (!pm.ok) return pm;
      const spec = specOf(fresh, pm.record?.premortem ?? null);
      if (spec.specSha256 !== scope.specSha256) return { ok: false, code: 'spec_changed' };
      const key = versionKey(fresh.versionId, spec.specSha256);
      if (
        scope.by === 'owner' &&
        !questions.takeApproval(mission.id, key, { specSha256: spec.specSha256 })
      ) {
        return { ok: false, code: 'approval_used' };
      }
      this.#markScoped(mission, fresh, scope);
      store.lockVersionSpec(mission.id, fresh.versionId, {
        ...spec,
        premortemEventId: pm.record?.eventId ?? null,
      });
      audit.append({
        missionId: mission.id,
        kind: 'version_locked',
        actor: scope.actor ?? (scope.by === 'auto' ? 'mission:auto' : missionActor(mission.id)),
        refStore: 'missions',
        refId: fresh.versionId,
        payload: {
          version_id: fresh.versionId,
          spec_sha256: spec.specSha256,
          by: scope.by,
          ...(scope.signedEventId === undefined ? {} : { signed_event_id: scope.signedEventId }),
          ...(pm.record === null ? {} : { premortem_event_id: pm.record.eventId }),
        },
      });
      return { ok: true, by: scope.by, specSha256: spec.specSha256 };
    });
  }
}
