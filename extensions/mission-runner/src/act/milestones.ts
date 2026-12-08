import type {
  Constitution,
  Milestone,
  Mission,
  MissionCharter,
  MissionStoreNoUpdate,
} from '@ethosagent/types';
import type { MissionAudit } from '../tell/audit';
import type { MissionDecisionService } from '../tell/questions';
import { yoloActive } from '../yolo-active';
import { buildMilestoneMessage, renderFindings } from './milestone-context';
import {
  globProblem,
  type MilestoneEvidence,
  type MilestoneFinding,
  type MilestoneScope,
  parseScope,
  recordingChecksOf,
  validateMilestone,
} from './milestone-validator';
import { clipText } from './text-limits';

export type { MilestoneEvidence, MilestoneFinding, MilestoneScope };

/** A milestone gets its first run and one retry with the findings. */
export const MAX_MILESTONE_ATTEMPTS = 2;
/**
 * YOLO: how many times a parked milestone is tried again on the mission's own decision (each with a
 * fresh `MAX_MILESTONE_ATTEMPTS` and the last findings) before it is set aside.
 */
export const YOLO_MILESTONE_RETRIES = 2;
const MAX_SUMMARY_CHARS = 4000;

/**
 * Starts the goals of one milestone from the message it is given. Bound by the composition root.
 *
 * Contract for the binder (a limitation until one is bound; nothing enforces either rule yet):
 * - The goal must start a NEW session with no history. The fresh first message of
 *   `buildMilestoneMessage` is only fresh if the goal does not resume or fork an earlier session.
 * - `idempotencyKey` (`<milestoneId>:<attempt>`) is the same on every call for one attempt, so a
 *   rolled-back start (`MissionMilestones.start`) that is retried must not create a second goal:
 *   the binder deduplicates on it.
 */
export interface MilestoneGoalPort {
  start(input: {
    missionId: string;
    versionId: string;
    milestoneId: string;
    ordinal: number;
    /** 1 for the first run, 2 for the retry. */
    attempt: number;
    /** `<milestoneId>:<attempt>`; the binder deduplicates on it. */
    idempotencyKey: string;
    firstMessage: string;
  }): Promise<{ id: string }>;
}

/**
 * Reads what a milestone's goals did: the files changed, whether its checks passed, a summary.
 *
 * Limitation until a port is bound: `touched` must be computed from a VCS diff against a base
 * recorded when the milestone started, not from the worker's self-report. Nothing enforces that
 * yet; a binder that reports `touched` from what the worker says defeats the scope check
 * (`validateMilestone`).
 */
export interface MilestoneEvidencePort {
  collect(input: {
    missionId: string;
    versionId: string;
    milestoneId: string;
    specSha256: string;
  }): Promise<MilestoneEvidence>;
}

export interface MissionMilestonesDeps {
  store: Pick<
    MissionStoreNoUpdate,
    | 'listVersions'
    | 'listEvents'
    | 'listMilestones'
    | 'insertMilestone'
    | 'setMilestoneState'
    | 'setMilestoneResult'
  >;
  audit: Pick<MissionAudit, 'append'>;
  questions: Pick<MissionDecisionService, 'ask' | 'answerOf'>;
  constitution: () => Promise<Constitution>;
  /** One write transaction on the handle the audit appends to; absent, `fn` just runs. */
  atomic?: <T>(fn: () => T) => T;
  charter: (missionId: string) => Promise<MissionCharter | null>;
  goals: MilestoneGoalPort;
  evidence: MilestoneEvidencePort;
}

export type StartMilestoneResult =
  | { ok: true; milestoneId: string; ordinal: number; goalId: string }
  | {
      ok: false;
      code:
        | 'version_not_locked'
        | 'none'
        | 'done'
        | 'busy'
        | 'blocked'
        | 'bad_scope'
        | 'no_charter';
    };

export type ValidateMilestoneResult =
  /** `reopened`: YOLO only, parked and put straight back to `pending` by the mission (`#yoloParked`). */
  | { outcome: 'passed' | 'retried' | 'parked' | 'reopened' }
  | { outcome: 'not_validatable'; code?: 'no_charter' };

/** Audit codes (kind `milestone`) written in the same transaction as a park: one per park. */
const PARK_CODES: readonly string[] = ['parked', 'retry_start_failed'];
const FINDINGS_IN_ASK = 3;
const FINDING_ASK_CHARS = 200;

/**
 * One key per park, so an answer to an earlier park never reopens a later one. The count goes
 * first because `KEY_MAX` clips the tail of a key.
 */
const askKey = (milestoneId: string, park: number): string => `milestone:${park}:${milestoneId}`;

/** The first few findings, each worker string clipped: what an FYI, a question or a decision row shows. */
const clipFindings = (findings: readonly MilestoneFinding[]): MilestoneFinding[] =>
  findings
    .slice(0, FINDINGS_IN_ASK)
    .map(
      (f): MilestoneFinding =>
        f.kind === 'scope'
          ? { ...f, path: clipText(f.path, FINDING_ASK_CHARS) }
          : { ...f, text: clipText(f.text, FINDING_ASK_CHARS) },
    );

/**
 * The findings of a stored FAILING validator verdict (`validatorVerdictJson`), or none. Only
 * well-formed entries are kept; their strings are the worker's and `renderFindings` quotes them.
 */
function findingsOf(json: string | null): MilestoneFinding[] {
  if (json === null) return [];
  try {
    const v = JSON.parse(json) as { passed?: unknown; findings?: unknown };
    if (v?.passed !== false || !Array.isArray(v.findings)) return [];
    return v.findings.filter((f): f is MilestoneFinding => {
      if (f === null || typeof f !== 'object') return false;
      const x = f as Record<string, unknown>;
      if (x.kind === 'scope') return typeof x.path === 'string';
      return (x.kind === 'check' || x.kind === 'demo') && typeof x.text === 'string';
    });
  } catch {
    return [];
  }
}

/**
 * Milestones inside a locked version (plan D9, Task 4.3).
 *
 * - `start` is the gate: it takes no milestone id and can only start the lowest-ordinal milestone
 *   that has not passed, and only while it is `pending` and the version spec is locked. Milestone
 *   N+1 therefore gets no goals while N is running, validating, failed or parked.
 *   Pinned by `__tests__/milestone-gate.test.ts`.
 * - Its first message is `buildMilestoneMessage`: the charter, the locked spec and the last passed
 *   summary only (`__tests__/milestone-fresh-context.test.ts`).
 * - `validate` passes a milestone only through `validateMilestone`: checks passed and no touched file
 *   outside its scope (`__tests__/milestone-scope.test.ts`). The first failure retries once with the
 *   findings; the second parks the milestone and tells the owner through `MissionDecisionService.ask`
 *   (a question in standard mode, an FYI under YOLO). The mission and its other items carry on.
 * - `reopen` puts a parked milestone back to `pending` once the owner answered "Try it again".
 * - Under YOLO (`yoloActive`) a parked milestone is never a question: `#yoloParked` puts it back to
 *   `pending` itself, up to `YOLO_MILESTONE_RETRIES` times (decision `milestone_auto_retry`, policy
 *   `yolo.milestone.retry`, actor `mission:auto`, via `mission_yolo`, with the findings, plus an
 *   FYI), and `start` feeds the stored findings into the new first message. Past the cap it records
 *   `milestone_skipped` (policy `yolo.milestone.skip`) with the findings and sends an FYI through
 *   `ask` (an FYI under YOLO), where the owner may still choose "Try it again". `start` runs the same
 *   step for a milestone parked before YOLO was on. Pinned by `milestone-yolo.test.ts`.
 *
 * Limitations: no production caller binds `MilestoneGoalPort` and `MilestoneEvidencePort` yet
 * (nothing in `packages/wiring` constructs this class), so no live mission runs milestones. A crash
 * between a state write and `goals.start` leaves a `running` milestone with no goal (a throw is
 * rolled back or parked: `__tests__/milestone-review-fixes.test.ts`).
 */
export class MissionMilestones {
  readonly #deps: MissionMilestonesDeps;

  constructor(deps: MissionMilestonesDeps) {
    this.#deps = deps;
  }

  /**
   * Writes a version's milestones, once: a version that has any is left alone. A scope with a glob
   * `globProblem` refuses (absolute, `..`, allow-all) is refused first, and nothing is written
   * (`__tests__/milestone-scope-globs.test.ts`); `index` is the first bad scope.
   */
  plan(
    missionId: string,
    versionId: string,
    scopes: readonly MilestoneScope[],
  ): { ok: true } | { ok: false; code: 'bad_scope'; index: number } {
    const index = scopes.findIndex(
      (s) => s.paths.length === 0 || s.paths.some((g) => globProblem(g) !== null),
    );
    if (index >= 0) return { ok: false, code: 'bad_scope', index };
    this.#run(() => {
      if (this.#deps.store.listMilestones(missionId, versionId).length > 0) return;
      scopes.forEach((scope, ordinal) => {
        this.#deps.store.insertMilestone({
          id: `${missionId}:${versionId}:ms${ordinal}`,
          missionId,
          versionId,
          ordinal,
          scopeJson: JSON.stringify(scope),
        });
      });
    });
    return { ok: true };
  }

  async start(mission: Mission, versionId: string): Promise<StartMilestoneResult> {
    const { store } = this.#deps;
    const version = store.listVersions(mission.id).find((v) => v.versionId === versionId);
    if (
      version?.specJson == null ||
      version.specSha256 === null ||
      (version.state !== 'locked' && version.state !== 'in_progress')
    ) {
      return { ok: false, code: 'version_not_locked' };
    }
    const list = store.listMilestones(mission.id, versionId);
    if (list.length === 0) return { ok: false, code: 'none' };
    const first = list.find((m) => m.state !== 'passed');
    if (first === undefined) return { ok: false, code: 'done' };
    if (first.state === 'running' || first.state === 'validating') {
      return { ok: false, code: 'busy' };
    }
    const scope = parseScope(first.scopeJson);
    // Under YOLO a parked milestone (parked before YOLO was on, or a park whose reopen did not run)
    // is decided here, never left waiting for an answer.
    const reopened =
      first.state === 'parked' &&
      scope !== null &&
      (await this.#yolo(mission)) &&
      (await this.#yoloParked(mission, first, scope, findingsOf(first.validatorVerdictJson))) ===
        'reopened';
    const next = reopened
      ? (store.listMilestones(mission.id, versionId).find((m) => m.id === first.id) ?? first)
      : first;
    if (next.state !== 'pending') return { ok: false, code: 'blocked' };
    if (scope === null) return { ok: false, code: 'bad_scope' };
    // A reopened milestone (owner "Try it again" or a YOLO retry) keeps its last failing verdict:
    // the new first message carries those findings, like the in-place retry does.
    const retryFindings = next.attempts === 0 ? findingsOf(next.validatorVerdictJson) : [];
    const charter = await this.#deps.charter(mission.id);
    if (charter === null) return { ok: false, code: 'no_charter' };
    const lastPassed = list.filter((m) => m.state === 'passed' && m.ordinal < next.ordinal).at(-1);
    const claimed = this.#run((): 'claimed' | 'busy' | 'version_not_locked' => {
      // The version can be unlocked while `charter` was awaited: check again with the claim.
      const v = store.listVersions(mission.id).find((x) => x.versionId === versionId);
      if (v?.state !== 'locked' && v?.state !== 'in_progress') return 'version_not_locked';
      const fresh = store.listMilestones(mission.id, versionId).find((m) => m.id === next.id);
      if (fresh?.state !== 'pending') return 'busy';
      store.setMilestoneResult(next.id, { attempts: 1 });
      store.setMilestoneState(next.id, 'running');
      this.#deps.audit.append({
        missionId: mission.id,
        kind: 'milestone',
        actor: 'system',
        refStore: 'missions',
        refId: next.id,
        payload: { code: 'started', version_id: versionId, ordinal: next.ordinal, attempt: 1 },
      });
      return 'claimed';
    });
    if (claimed !== 'claimed') return { ok: false, code: claimed };
    try {
      const goal = await this.#deps.goals.start({
        missionId: mission.id,
        versionId,
        milestoneId: next.id,
        ordinal: next.ordinal,
        attempt: 1,
        idempotencyKey: `${next.id}:1`,
        firstMessage: buildMilestoneMessage({
          charter,
          specJson: version.specJson,
          scope,
          ordinal: next.ordinal,
          lastPassedSummary: lastPassed?.summaryMd ?? null,
          ...(retryFindings.length > 0 ? { findings: retryFindings } : {}),
        }),
      });
      return { ok: true, milestoneId: next.id, ordinal: next.ordinal, goalId: goal.id };
    } catch (err) {
      // Back to `pending` only from `running`, with the attempt reset and an audit row. The
      // binder deduplicates the next start on the same `idempotencyKey`.
      this.#run(() => {
        const fresh = store.listMilestones(mission.id, versionId).find((m) => m.id === next.id);
        if (fresh?.state !== 'running') return;
        store.setMilestoneResult(next.id, { attempts: 0 });
        store.setMilestoneState(next.id, 'pending');
        this.#deps.audit.append({
          missionId: mission.id,
          kind: 'milestone',
          actor: 'system',
          refStore: 'missions',
          refId: next.id,
          payload: { code: 'start_rolled_back', version_id: versionId, ordinal: next.ordinal },
        });
      });
      throw err;
    }
  }

  async validate(mission: Mission, milestoneId: string): Promise<ValidateMilestoneResult> {
    const { store } = this.#deps;
    const found = store.listMilestones(mission.id).find((m) => m.id === milestoneId);
    const scope = found === undefined ? null : parseScope(found.scopeJson);
    const version = store.listVersions(mission.id).find((v) => v.versionId === found?.versionId);
    if (
      found === undefined ||
      scope === null ||
      version?.specJson == null ||
      version.specSha256 === null
    ) {
      return { outcome: 'not_validatable' };
    }
    const specJson = version.specJson;
    const claimed = this.#run(() => {
      const fresh = store.listMilestones(mission.id).find((m) => m.id === milestoneId);
      if (fresh?.state !== 'running') return false;
      store.setMilestoneState(milestoneId, 'validating');
      return true;
    });
    if (!claimed) return { outcome: 'not_validatable' };
    let evidence: MilestoneEvidence;
    try {
      evidence = await this.#deps.evidence.collect({
        missionId: mission.id,
        versionId: found.versionId,
        milestoneId,
        specSha256: version.specSha256,
      });
    } catch {
      // A read failure is not the worker's failure: no attempt is counted.
      this.#backToRunning(mission.id, milestoneId, found.ordinal, 'evidence_unreadable');
      return { outcome: 'not_validatable' };
    }
    // The locked spec, not the evidence port, says which checks a recording must back.
    const verdict = validateMilestone(scope, evidence, recordingChecksOf(specJson));
    const verdictJson = JSON.stringify(verdict);
    if (verdict.passed) {
      this.#run(() => {
        store.setMilestoneResult(milestoneId, {
          attempts: found.attempts,
          summaryMd: clipText(evidence.summaryMd, MAX_SUMMARY_CHARS),
          validatorVerdictJson: verdictJson,
        });
        store.setMilestoneState(milestoneId, 'passed');
        this.#deps.audit.append({
          missionId: mission.id,
          kind: 'validator_passed',
          actor: 'system',
          refStore: 'missions',
          refId: milestoneId,
          payload: { milestone_id: milestoneId, ordinal: found.ordinal },
        });
      });
      return { outcome: 'passed' };
    }
    const retry = found.attempts < MAX_MILESTONE_ATTEMPTS;
    // The retry needs the charter, as `start` does: refuse before anything is written.
    const charter = retry ? await this.#deps.charter(mission.id) : null;
    if (retry && charter === null) {
      this.#backToRunning(mission.id, milestoneId, found.ordinal, 'no_charter');
      return { outcome: 'not_validatable', code: 'no_charter' };
    }
    this.#run(() => {
      store.setMilestoneResult(milestoneId, {
        attempts: retry ? found.attempts + 1 : found.attempts,
        validatorVerdictJson: verdictJson,
      });
      store.setMilestoneState(milestoneId, retry ? 'running' : 'parked');
      this.#deps.audit.append({
        missionId: mission.id,
        kind: 'validator_failed',
        actor: 'system',
        refStore: 'missions',
        refId: milestoneId,
        payload: {
          milestone_id: milestoneId,
          ordinal: found.ordinal,
          attempt: found.attempts,
          findings: verdict.findings,
          next: retry ? 'retry' : 'parked',
        },
      });
      if (!retry) this.#auditCode(mission.id, milestoneId, found.ordinal, 'parked');
    });
    if (charter !== null) {
      const siblings = store.listMilestones(mission.id, found.versionId);
      const lastPassed = siblings
        .filter((m) => m.state === 'passed' && m.ordinal < found.ordinal)
        .at(-1);
      try {
        await this.#deps.goals.start({
          missionId: mission.id,
          versionId: found.versionId,
          milestoneId,
          ordinal: found.ordinal,
          attempt: found.attempts + 1,
          idempotencyKey: `${milestoneId}:${found.attempts + 1}`,
          firstMessage: buildMilestoneMessage({
            charter,
            specJson,
            scope,
            ordinal: found.ordinal,
            lastPassedSummary: lastPassed?.summaryMd ?? null,
            findings: verdict.findings,
          }),
        });
      } catch (err) {
        // A retry that cannot start must not strand the milestone as `running` with no goal: park
        // it, from `running` only, and tell the owner; "Try it again" reopens it.
        const parked = this.#run(() => {
          const fresh = store.listMilestones(mission.id).find((m) => m.id === milestoneId);
          if (fresh?.state !== 'running') return false;
          store.setMilestoneState(milestoneId, 'parked');
          this.#auditCode(mission.id, milestoneId, found.ordinal, 'retry_start_failed');
          return true;
        });
        if (parked) {
          await this.#afterPark(mission, milestoneId, scope, verdict.findings, 'retry_start').catch(
            () => undefined,
          );
        }
        throw err;
      }
      return { outcome: 'retried' };
    }
    const after = await this.#afterPark(mission, milestoneId, scope, verdict.findings);
    return { outcome: after === 'reopened' ? 'reopened' : 'parked' };
  }

  /** After a park: the owner's question (standard), or the mission's own decision (YOLO). */
  async #afterPark(
    mission: Mission,
    milestoneId: string,
    scope: MilestoneScope,
    findings: readonly MilestoneFinding[],
    why: 'validation' | 'retry_start' = 'validation',
  ): Promise<'asked' | 'reopened' | 'skipped'> {
    const parked = this.#deps.store.listMilestones(mission.id).find((m) => m.id === milestoneId);
    if (parked === undefined) return 'skipped';
    if (await this.#yolo(mission)) return this.#yoloParked(mission, parked, scope, findings);
    await this.#tell(mission, parked.ordinal, scope, milestoneId, findings, why);
    return 'asked';
  }

  async #yolo(mission: Mission): Promise<boolean> {
    return yoloActive(mission.mode, await this.#deps.constitution());
  }

  /**
   * YOLO: a parked milestone is tried again by the mission itself, up to `YOLO_MILESTONE_RETRIES`
   * times (back to `pending` with a fresh attempt budget; `start` feeds the stored findings in),
   * each with a `milestone_auto_retry` decision and an FYI in one transaction. Past the cap it is
   * set aside once per park: a `milestone_skipped` decision with the findings, and the FYI through
   * `ask` (never a question under YOLO), on which the owner may still choose "Try it again".
   */
  async #yoloParked(
    mission: Mission,
    m: Milestone,
    scope: MilestoneScope,
    findings: readonly MilestoneFinding[],
  ): Promise<'reopened' | 'skipped'> {
    const { store, audit } = this.#deps;
    const park = this.#parks(mission.id, m.id);
    const shown = clipFindings(findings);
    const title = JSON.stringify(clipText(scope.title, FINDING_ASK_CHARS));
    const base = {
      via: 'mission_yolo',
      milestone_id: m.id,
      ordinal: m.ordinal,
      park,
      findings: shown,
    };
    const retries = this.#decisions(mission.id, m.id, 'milestone_auto_retry').length;
    if (retries < YOLO_MILESTONE_RETRIES) {
      const text = `Milestone ${m.ordinal} (${title}) failed validation and was parked. The mission is trying it again with the ${findings.length} finding${findings.length === 1 ? '' : 's'} (retry ${retries + 1} of ${YOLO_MILESTONE_RETRIES}).`;
      const done = this.#run(() => {
        const fresh = store.listMilestones(mission.id).find((x) => x.id === m.id);
        if (fresh?.state !== 'parked') return false;
        store.setMilestoneResult(m.id, { attempts: 0 });
        store.setMilestoneState(m.id, 'pending');
        const fyi = audit.append({
          missionId: mission.id,
          kind: 'fyi',
          actor: 'mission:auto',
          refStore: 'missions',
          refId: m.id,
          payload: {
            code: 'milestone_retried',
            text,
            options: [],
            decided: { index: 0, label: 'Tried again' },
          },
        });
        audit.append({
          missionId: mission.id,
          kind: 'decision',
          actor: 'mission:auto',
          parentId: fyi.id,
          refStore: 'missions',
          refId: m.id,
          payload: {
            ...base,
            code: 'milestone_auto_retry',
            policy: 'yolo.milestone.retry',
            retry: retries + 1,
            reasoning: `YOLO tries a parked milestone again with its findings, up to ${YOLO_MILESTONE_RETRIES} times, instead of asking the owner.`,
          },
        });
        return true;
      });
      return done ? 'reopened' : 'skipped';
    }
    // Once per park: a later `start` on the same parked milestone must not repeat the FYI.
    const skippedThisPark = this.#decisions(mission.id, m.id, 'milestone_skipped').some(
      (p) => p.park === park,
    );
    if (skippedThisPark) return 'skipped';
    audit.append({
      missionId: mission.id,
      kind: 'decision',
      actor: 'mission:auto',
      refStore: 'missions',
      refId: m.id,
      payload: {
        ...base,
        code: 'milestone_skipped',
        policy: 'yolo.milestone.skip',
        retries,
        reasoning: `The milestone failed validation after ${retries} automatic retries; the mission sets it aside instead of asking the owner. Later milestones wait for it.`,
      },
    });
    await this.#tell(mission, m.ordinal, scope, m.id, findings, 'yolo_skip');
    return 'skipped';
  }

  /** The payloads of this milestone's `decision` rows with `code`, oldest first. */
  #decisions(missionId: string, milestoneId: string, code: string): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    for (const e of this.#deps.store.listEvents(missionId)) {
      if (e.kind !== 'decision' || e.refId !== milestoneId || e.actor !== 'mission:auto') continue;
      try {
        const p = JSON.parse(e.payloadJson) as Record<string, unknown>;
        if (p !== null && typeof p === 'object' && p.code === code) out.push(p);
      } catch {
        // An unreadable row is not a decision of this kind.
      }
    }
    return out;
  }

  /** A parked milestone the owner said to try again goes back to `pending`, with a fresh retry budget. */
  reopen(mission: Mission, milestoneId: string): boolean {
    const { store } = this.#deps;
    return this.#run(() => {
      const m = store.listMilestones(mission.id).find((x) => x.id === milestoneId);
      if (m?.state !== 'parked') return false;
      // Only the current park's question counts (`askKey` carries the park count), read in the
      // same transaction as the state check. A park whose question is not written yet has no
      // answer, so a reopen in that window is refused (milestone-review-fixes.test.ts).
      const park = this.#parks(mission.id, milestoneId);
      if (park === 0) return false;
      if (this.#deps.questions.answerOf(mission.id, askKey(milestoneId, park)) !== 'approved') {
        return false;
      }
      store.setMilestoneResult(milestoneId, { attempts: 0 });
      store.setMilestoneState(milestoneId, 'pending');
      return true;
    });
  }

  /** How many times this milestone has been parked: the `milestone` audit rows written with a park. */
  #parks(missionId: string, milestoneId: string): number {
    return this.#deps.store.listEvents(missionId).filter((e) => {
      if (e.kind !== 'milestone' || e.refId !== milestoneId) return false;
      try {
        const code = (JSON.parse(e.payloadJson) as { code?: unknown }).code;
        return typeof code === 'string' && PARK_CODES.includes(code);
      } catch {
        return false;
      }
    }).length;
  }

  #auditCode(missionId: string, milestoneId: string, ordinal: number, code: string): void {
    this.#deps.audit.append({
      missionId,
      kind: 'milestone',
      actor: 'system',
      refStore: 'missions',
      refId: milestoneId,
      payload: { code, ordinal },
    });
  }

  /** `validating` back to `running` with nothing counted, and an audit row saying why. */
  #backToRunning(missionId: string, milestoneId: string, ordinal: number, code: string): void {
    this.#run(() => {
      const fresh = this.#deps.store.listMilestones(missionId).find((m) => m.id === milestoneId);
      if (fresh?.state !== 'validating') return;
      this.#deps.store.setMilestoneState(milestoneId, 'running');
      this.#auditCode(missionId, milestoneId, ordinal, code);
    });
  }

  /** One question in standard mode, one FYI under YOLO (`ask` decides which), keyed by the milestone. */
  async #tell(
    mission: Mission,
    ordinal: number,
    scope: MilestoneScope,
    milestoneId: string,
    findings: readonly MilestoneFinding[],
    why: 'validation' | 'retry_start' | 'yolo_skip' = 'validation',
  ): Promise<void> {
    // The text stays far under `STORED_TEXT_MAX` (tell/questions.ts `ask` strips `approve` from a
    // longer text, so "Try it again" could never be approved): a count, the first few findings
    // clipped and JSON-quoted. The full findings are in the milestone's stored validator verdict.
    // Later milestones wait in both modes: `start` refuses past a parked milestone.
    const shown = clipFindings(findings);
    const title = JSON.stringify(clipText(scope.title, FINDING_ASK_CHARS));
    const header = {
      validation: `Milestone ${ordinal} (${title}) failed validation twice and is parked. Later milestones wait for it.`,
      retry_start: `Milestone ${ordinal} (${title}) failed validation and its retry could not start, so it is parked. Later milestones wait for it.`,
      yolo_skip: `Milestone ${ordinal} (${title}) still failed validation after ${YOLO_MILESTONE_RETRIES} automatic retries, so the mission set it aside. Later milestones wait for it until you choose "Try it again".`,
    }[why];
    const more =
      findings.length > shown.length
        ? `\nShowing ${shown.length} of ${findings.length} findings; the full list is in the milestone's validator verdict.`
        : '';
    const n = findings.length;
    await this.#deps.questions.ask({
      missionId: mission.id,
      text:
        [`${header} ${n} finding${n === 1 ? '' : 's'}.`, renderFindings(shown)].join('\n') + more,
      options: [{ label: 'Leave it parked' }, { label: 'Try it again', approve: true }],
      recommended: 0,
      key: askKey(milestoneId, this.#parks(mission.id, milestoneId)),
    });
  }

  #run<T>(fn: () => T): T {
    return this.#deps.atomic === undefined ? fn() : this.#deps.atomic(fn);
  }
}
