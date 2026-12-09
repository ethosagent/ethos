import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type {
  Constitution,
  Mission,
  MissionActor,
  MissionCharter,
  MissionEventKind,
  MissionLevel,
  MissionPauseCode,
  MissionStoreNoUpdate,
  Storage,
} from '@ethosagent/types';
import { type CharterActor, isOwnerActor } from './actor';
import {
  type CharterDiff,
  type CharterIssue,
  canonicalJson,
  changedOwnerOnlyFields,
  checkCharterAgainstConstitution,
  describeCharterDiff,
  describeWidening,
  EMPTY_BASELINE,
  parseCharter,
} from './charter';
import { type PreflightCheck, type PreflightProbes, preflightMission } from './preflight';
import { sha256 } from './sha256';
import type { MissionCharterPort, MissionStateMachine } from './state-machine';
import type { MissionAudit } from './tell/audit';

export interface SaveCharterInput {
  yaml: string;
  actor: CharterActor;
  /** The owner confirms moving an existing mission to another personality. */
  confirmReassign?: boolean;
  /**
   * The owner confirms a save that widens an EXISTING mission (D16). Without it the save is
   * refused `widening_needs_confirmation` and carries the diff; a new draft does not tick, so
   * creating one needs no confirm. Pinned by `charter-widen-confirm.test.ts`.
   */
  confirmWiden?: boolean;
  /**
   * Compare-and-set: refuse with `charter_conflict` when the file on disk has another SHA-256.
   * MANDATORY for a non-owner save of an existing mission (`expected_sha_required`).
   */
  expectedCharterSha256?: string;
}

export type SaveCharterResult =
  | {
      ok: true;
      mission: Mission;
      charterSha256: string;
      created: boolean;
      events: MissionEventKind[];
      /** What this save changed, for the owner's record. */
      diff: CharterDiff;
    }
  | { ok: false; code: string; message: string; checks?: PreflightCheck[]; diff?: CharterDiff };

/**
 * `charterSha256` is the SHA-256 of the file text this check validated; the runner acts only while
 * the row still carries it. `code: 'stale'` means a save landed during the check (nothing was paused).
 */
export type RevalidateResult =
  | { ok: true; charter: MissionCharter; charterSha256: string }
  | { ok: false; code: string; message: string };

type ServiceStore = Pick<MissionStoreNoUpdate, 'insertMission' | 'getMission'>;

export interface MissionCharterServiceDeps {
  /** Compose-time Storage; the only writer of `missions/<id>/charter.yaml`. */
  storage: Storage;
  dataDir: string;
  store: ServiceStore;
  /** The single writer of mission events; the service never appends to the store itself. */
  audit: Pick<MissionAudit, 'append'>;
  /** The single writer of mission state, level and mode; the service never updates a mission row itself. */
  machine: Pick<MissionStateMachine, 'transition'>;
  /** The charter write capability; handed to the service alone (`createMissionStateMachine`). */
  charterPort: MissionCharterPort;
  constitution: () => Promise<Constitution>;
  probes: PreflightProbes;
  defaultSandboxProvider: () => Promise<string | undefined>;
  newId?: () => string;
  /** Save-time clock for the `stop.ends_on` window. */
  now?: () => Date;
  /** Host zone for `stop.ends_on` when the charter has no `cadence.timezone`; default: the process zone. */
  timeZone?: () => string;
  /** Test seam for the level cap (`MAX_AVAILABLE_LEVEL`); production code leaves it unset. */
  maxAvailableLevel?: number;
}

const refuse = (
  code: string,
  message: string,
  checks?: PreflightCheck[],
  diff?: CharterDiff,
): SaveCharterResult => ({
  ok: false,
  code,
  message,
  ...(checks ? { checks } : {}),
  ...(diff ? { diff } : {}),
});

const OUTSIDE = 'charter_changed_outside_service';
const ROW_MISMATCH = 'charter_row_mismatch';
/** How many times `revalidate` re-reads when a save lands under it before it gives up as `stale`. */
const REVALIDATE_ATTEMPTS = 3;

/**
 * The single writer of `~/.ethos/missions/<id>/charter.yaml` (Global constraints, single owners).
 * `save` validates (schema, ceilings, personality: the same `preflightMission` the CLI and web
 * "Check setup" use), refuses a widening or an owner-only field change that is not from an owner
 * actor, writes through `Storage.writeAtomic`, appends reassign `fyi` events, then updates the
 * mission row in ONE `MissionCharterPort.applyCharter` call, which appends `grant_changed` (old and
 * new grant SHA-256), `level_changed` and `mode_changed` (a new mission's are appended here) (the
 * service never writes the row itself; `single-owner.test.ts`, `charter-port.test.ts`). Saves are
 * serialized per mission id (in process). The port is compare-and-set on the row's SHA-256 the save
 * read, and a non-owner save of an existing mission must carry `expectedCharterSha256`
 * (`expected_sha_required`, checked before any reassign pause); a refused save puts the old file back
 * only while the file is still the one this save wrote AND the row still carries the old file's
 * SHA-256 (`charter-cas.test.ts`, `secrev3-fixes.test.ts` SF-3).
 * `revalidate` is the load-time check the tick runs; it also pauses a mission whose file no longer
 * matches the row (`charter_changed_outside_service`).
 * Events go through `MissionAudit.append` (the single writer; payloads are redacted there).
 * Composed, every `save` runs under the cross-process `missions.write.lock` (`withWriteLock` in `composeMissions`); this mutex only orders saves per mission id, so a caller outside `composeMissions` relies on `expectedCharterSha256`.
 * Pinned by `charter-schema`, `charter-yolo-gate`, `charter-widening-owner`, `charter-review-fixes`
 * and `mission-preflight` tests.
 */
export class MissionCharterService {
  // ES-private (not TS `private`): the charter port in here is reachable by no property path.
  readonly #deps: MissionCharterServiceDeps;
  private readonly newId: () => string;
  private readonly now: () => Date;
  private readonly tails = new Map<string, Promise<void>>();

  constructor(deps: MissionCharterServiceDeps) {
    this.#deps = deps;
    this.newId = deps.newId ?? randomUUID;
    this.now = deps.now ?? (() => new Date());
  }

  private path(id: string): string {
    return join(this.#deps.dataDir, 'missions', id, 'charter.yaml');
  }

  private async withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(id) ?? Promise.resolve();
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const tail = prev.then(() => gate);
    this.tails.set(id, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(id) === tail) this.tails.delete(id);
    }
  }

  save(input: SaveCharterInput): Promise<SaveCharterResult> {
    const parsed = parseCharter(input.yaml);
    if (!parsed.ok) return this.saveLocked(input);
    return this.withLock(parsed.charter.id, () => this.saveLocked(input));
  }

  private async saveLocked(input: SaveCharterInput): Promise<SaveCharterResult> {
    const { storage, store } = this.#deps;
    const owner = isOwnerActor(input.actor);
    const constitution = await this.#deps.constitution();
    const pf = await preflightMission({
      yaml: input.yaml,
      constitution,
      probes: this.#deps.probes,
      environment: false,
      defaultSandboxProvider: await this.#deps.defaultSandboxProvider(),
      now: this.now(),
      ...(this.#deps.timeZone ? { timeZone: this.#deps.timeZone() } : {}),
      maxAvailableLevel: this.#deps.maxAvailableLevel,
    });
    if (!pf.ok || pf.charter === undefined) {
      const failed = pf.checks.find((c) => c.status === 'fail');
      return refuse(failed?.code ?? 'invalid', failed?.message ?? 'charter is invalid', pf.checks);
    }
    const charter = pf.charter;
    const existing = store.getMission(charter.id);
    if (existing !== null && (existing.state === 'stopped' || existing.state === 'ended')) {
      return refuse(
        'mission_terminal',
        `"${charter.id}" is ${existing.state}; it cannot be edited`,
      );
    }
    if (existing !== null && !owner && input.expectedCharterSha256 === undefined) {
      return refuse(
        'expected_sha_required',
        'a non-owner save of an existing mission must carry expectedCharterSha256',
      );
    }
    const path = this.path(charter.id);
    const currentText = existing === null ? null : await storage.read(path);

    if (input.expectedCharterSha256 !== undefined) {
      const current = currentText === null ? undefined : sha256(currentText);
      if (current !== input.expectedCharterSha256) {
        return refuse(
          'charter_conflict',
          `"${charter.id}" changed since it was read; reload and re-apply the edit`,
        );
      }
    }

    if (existing !== null && existing.personalityId !== charter.personality) {
      if (input.confirmReassign !== true) {
        if (existing.state === 'active') {
          this.#deps.machine.transition(
            existing.id,
            {
              state: 'paused',
              pausedReason: {
                code: 'reassign_pending',
                message: `reassign to ${charter.personality} needs the owner to confirm`,
              },
            },
            input.actor.id,
            {
              reassign_pending: true,
              personality_from: existing.personalityId,
              personality_to: charter.personality,
            },
          );
        }
        return refuse(
          'reassign_needs_confirmation',
          `moving "${charter.id}" to ${charter.personality} needs the owner to confirm; it is paused until then`,
        );
      }
      if (!owner) return refuse('owner_required', 'only the owner can confirm a reassign');
    }

    const outside =
      existing !== null && (currentText === null || sha256(currentText) !== existing.charterSha256);
    if (outside && !owner) {
      return refuse(
        'owner_required',
        'the charter changed outside the service; only the owner can re-save it',
      );
    }

    let prevCharter: MissionCharter | null = null;
    let before = EMPTY_BASELINE;
    if (existing !== null) {
      const prev = parseCharter(currentText ?? '');
      if (prev.ok) prevCharter = prev.charter;
      // The widening baseline is the LOWER of the file and the row: a system demote leaves the row
      // below the file, and raising it back is a widening only an owner may make.
      before = prev.ok
        ? {
            level: Math.min(prev.charter.level, existing.level) as MissionLevel,
            mode:
              prev.charter.mode === 'standard' || existing.mode === 'standard'
                ? 'standard'
                : 'yolo',
            grant: prev.charter.grant,
            ...(prev.charter.workspace !== undefined ? { workspace: prev.charter.workspace } : {}),
          }
        : { level: existing.level, mode: existing.mode, grant: {} };
    }
    if (!owner) {
      if (existing !== null && prevCharter === null) {
        return refuse(
          'owner_required',
          'the current charter is unreadable; only the owner can re-save it',
        );
      }
      const fields = changedOwnerOnlyFields(prevCharter, charter);
      if (fields.length > 0) {
        return refuse('owner_required', `only the owner can change: ${fields.join(', ')}`);
      }
    }
    const widened = describeWidening(before, charter);
    if (widened.length > 0 && !owner) {
      return refuse(
        'widening_requires_owner',
        `widening needs the owner on an owner-identified surface: ${widened.join(', ')}`,
      );
    }
    const diff = describeCharterDiff(before, charter);
    if (widened.length > 0 && existing !== null && input.confirmWiden !== true) {
      return refuse(
        'widening_needs_confirmation',
        `this widens what the mission may do (${widened.join(', ')}); the owner must confirm`,
        undefined,
        diff,
      );
    }
    const reassigned = existing !== null && existing.personalityId !== charter.personality;
    const clearsReassign =
      existing !== null &&
      !reassigned &&
      existing.state === 'paused' &&
      existing.pausedReasonCode === 'reassign_pending';
    const clearsOutside =
      existing !== null &&
      existing.state === 'paused' &&
      existing.pausedReasonCode === 'charter_changed_outside_service';

    // The mission may have been stopped since the first check; do not rewrite its file then.
    if (existing !== null && this.isTerminal(existing.id)) return this.terminalRefusal(existing.id);
    if (existing !== null) {
      // Another writer (a second process) may have saved since the first read: compare once more,
      // as close to the write as `Storage` allows, so a stale save never overwrites a newer file.
      const latest = await storage.read(path);
      const rowNow = store.getMission(existing.id);
      const fileMoved =
        (latest === null ? null : sha256(latest)) !==
        (currentText === null ? null : sha256(currentText));
      if (rowNow?.charterSha256 !== existing.charterSha256 || fileMoved) {
        return refuse(
          'charter_conflict',
          `"${charter.id}" changed since it was read; reload and re-apply the edit`,
        );
      }
    }
    await storage.mkdir(join(this.#deps.dataDir, 'missions', charter.id));
    await storage.writeAtomic(path, input.yaml);
    const charterSha256 = sha256(input.yaml);
    // ...or during the write. Nothing awaits between this check and the row update below.
    if (existing !== null && this.isTerminal(existing.id)) {
      await this.restoreIfOurs(path, currentText, charterSha256, existing.id);
      return this.terminalRefusal(existing.id);
    }

    const grantChanged = canonicalJson(before.grant) !== canonicalJson(charter.grant);
    const resumed =
      existing !== null &&
      ((reassigned && existing.pausedReasonCode === 'reassign_pending') ||
        ((clearsReassign || clearsOutside) && owner));

    const events: MissionEventKind[] = [];
    const emitAll = (target: Mission, levelAndMode: boolean) => {
      const emit = (kind: MissionEventKind, payload: unknown) => {
        this.append(target, input.actor.id, kind, payload);
        events.push(kind);
      };
      // A new mission has no row for the machine to change; an existing one gets its
      // `grant_changed`, `level_changed` and `mode_changed` from `MissionStateMachine.commit`.
      if (levelAndMode && grantChanged) {
        emit('grant_changed', {
          from: sha256(canonicalJson(before.grant)),
          to: sha256(canonicalJson(charter.grant)),
        });
      }
      if (levelAndMode && before.level !== charter.level) {
        emit('level_changed', { from: before.level, to: charter.level });
      }
      if (levelAndMode && before.mode !== charter.mode) {
        emit('mode_changed', { from: before.mode, to: charter.mode });
      }
      if (reassigned) {
        emit('fyi', {
          personality: { from: existing?.personalityId, to: charter.personality },
          resumed,
        });
      } else if (clearsReassign && resumed) {
        emit('fyi', { reassign_pending: false, cleared: true, resumed: true });
      }
    };

    let mission: Mission;
    if (existing === null) {
      mission = store.insertMission({
        id: charter.id,
        personalityId: charter.personality,
        title: charter.title,
        charterPath: path,
        charterSha256,
        level: charter.level,
        mode: charter.mode,
        traceId: this.newId(),
      });
      emitAll(mission, true);
    } else {
      // ONE row update through the port: the machine appends `grant_changed` or `fyi`,
      // `level_changed` and `mode_changed` in its transaction. The reassign `fyi` is ours and is
      // appended only after that update lands, so a refused save leaves no event behind.
      try {
        mission = this.#deps.charterPort.applyCharter(existing.id, {
          actor: input.actor.id,
          expectedRowSha: existing.charterSha256,
          grantHashes: {
            from: sha256(canonicalJson(before.grant)),
            to: sha256(canonicalJson(charter.grant)),
          },
          columns: {
            personalityId: charter.personality,
            title: charter.title,
            charterSha256,
            ...(grantChanged ? { grantVersion: existing.grantVersion + 1 } : {}),
          },
          level: charter.level,
          mode: charter.mode,
          resume: resumed,
          ...(resumed ? { maxActive: constitution.missions?.maxConcurrent } : {}),
        });
      } catch (err) {
        // Whatever the machine refused, the row is unchanged: put the old file back, but only while
        // the file on disk is still the one THIS save wrote (another writer may have replaced it).
        await this.restoreIfOurs(path, currentText, charterSha256, existing.id);
        const code =
          err instanceof Error
            ? /^(illegal_transition|owner_required|charter_conflict|max_concurrent_reached)/.exec(
                err.message,
              )
            : null;
        if (code === null) throw err;
        const message = err instanceof Error ? err.message : String(err);
        if (code[1] === 'owner_required') return refuse('owner_required', message);
        if (code[1] === 'charter_conflict') return refuse('charter_conflict', message);
        if (code[1] === 'max_concurrent_reached') return refuse('max_concurrent_reached', message);
        return refuse('mission_terminal', message);
      }
      emitAll(existing, false);
      if (grantChanged) events.unshift('grant_changed');
      if (existing.level !== charter.level) events.push('level_changed');
      if (existing.mode !== charter.mode) events.push('mode_changed');
    }

    return { ok: true, mission, charterSha256, created: existing === null, events, diff };
  }

  /**
   * Puts `previous` back only when (a) the file still has `ours` (the SHA-256 this save wrote) and
   * (b) the row's CURRENT `charterSha256` is the previous file's: a refusal because another writer
   * moved the row must not roll the file back over what that writer saved. Otherwise the file stays
   * and `revalidate` pauses the row/file mismatch (`secrev3-fixes.test.ts`, SF-3).
   */
  private async restoreIfOurs(
    path: string,
    previous: string | null,
    ours: string,
    missionId: string,
  ): Promise<void> {
    if (previous === null) return;
    if (this.#deps.store.getMission(missionId)?.charterSha256 !== sha256(previous)) return;
    const now = await this.#deps.storage.read(path);
    if (now !== null && sha256(now) === ours) await this.#deps.storage.writeAtomic(path, previous);
  }

  private isTerminal(id: string): boolean {
    const state = this.#deps.store.getMission(id)?.state;
    return state === 'stopped' || state === 'ended';
  }

  private terminalRefusal(id: string): SaveCharterResult {
    const state = this.#deps.store.getMission(id)?.state ?? 'ended';
    return refuse('mission_terminal', `"${id}" is ${state}; it cannot be edited`);
  }

  private append(
    mission: Mission,
    actor: MissionActor,
    kind: MissionEventKind,
    payload: unknown,
  ): void {
    this.#deps.audit.append({ missionId: mission.id, kind, actor, payload });
  }

  /**
   * The charter of a mission that is not active (paused, stopped, ended), for the report it still
   * owes. Read only: no pause, no constitution check. `null` unless the file parses and its SHA-256 is
   * the row's, so a file edited outside `save` never names a delivery channel
   * (`reporter-paused.test.ts`, "a tampered charter").
   */
  async load(missionId: string): Promise<MissionCharter | null> {
    const mission = this.#deps.store.getMission(missionId);
    if (mission === null) return null;
    const text = await this.#deps.storage.read(mission.charterPath);
    if (text === null || sha256(text) !== mission.charterSha256) return null;
    const parsed = parseCharter(text);
    return parsed.ok && parsed.charter.id === mission.id ? parsed.charter : null;
  }

  /**
   * The load-time check (the tick calls it for each active mission). A charter that no longer
   * validates (the owner turned `allowYolo` off, the personality is gone, the file was hand-edited
   * into an invalid state) pauses the mission with the reason and appends an audit event; it never
   * runs on a stale validation. A file whose SHA-256 differs from the row's, or whose id or
   * personality differs from the row's, was written outside `save`: it pauses with
   * `charter_changed_outside_service` until the owner re-saves through `save`.
   * A row whose level is above the charter's, or that is `yolo` under a `standard` charter, pauses with
   * `charter_row_mismatch`; a row below the charter (a system demote) keeps running.
   * `snapshot` is the tick's constitution read, so one tick judges every mission on one read.
   * The pause goes through `MissionStateMachine.transition` (event first, then the row).
   */
  async revalidate(missionId: string, snapshot?: Constitution): Promise<RevalidateResult> {
    const constitution = snapshot ?? (await this.#deps.constitution());
    for (let attempt = 0; attempt < REVALIDATE_ATTEMPTS; attempt++) {
      const result = await this.revalidateOnce(missionId, constitution);
      if (result !== null) return result;
    }
    return {
      ok: false,
      code: 'stale',
      message: `"${missionId}" kept changing while it was checked`,
    };
  }

  /** One check. `null` means the row moved under it (a save landed): nothing was paused, check again. */
  private async revalidateOnce(
    missionId: string,
    constitution: Constitution,
  ): Promise<RevalidateResult | null> {
    const { store, storage } = this.#deps;
    const mission = store.getMission(missionId);
    if (mission === null) return { ok: false, code: 'mission_not_found', message: missionId };
    const text = await storage.read(mission.charterPath);
    const issues: CharterIssue[] = [];
    let charter: MissionCharter | undefined;
    const newSha = text === null ? null : sha256(text);
    if (text === null) {
      issues.push({ path: '(root)', code: 'charter_missing', message: 'charter.yaml is missing' });
    } else {
      const parsed = parseCharter(text);
      const outside: string[] = [];
      if (newSha !== mission.charterSha256) outside.push('sha256 differs from the saved charter');
      if (parsed.ok) {
        if (parsed.charter.id !== mission.id) outside.push(`id is "${parsed.charter.id}"`);
        if (parsed.charter.personality !== mission.personalityId) {
          outside.push(`personality is "${parsed.charter.personality}"`);
        }
      }
      if (outside.length > 0) {
        issues.push({ path: '(root)', code: OUTSIDE, message: outside.join('; ') });
      }
      if (!parsed.ok) issues.push(...parsed.issues);
      else {
        charter = parsed.charter;
        issues.push(
          ...checkCharterAgainstConstitution(charter, constitution, {
            defaultSandboxProvider: await this.#deps.defaultSandboxProvider(),
            maxAvailableLevel: this.#deps.maxAvailableLevel,
          }),
        );
        // A row BELOW the charter is a brake (a system demote) and keeps running; a row above it
        // was raised without the charter and pauses.
        if (
          mission.level > charter.level ||
          (mission.mode === 'yolo' && charter.mode === 'standard')
        ) {
          issues.push({
            path: 'level',
            code: ROW_MISMATCH,
            message: `row is level ${mission.level} ${mission.mode}, charter is level ${charter.level} ${charter.mode}`,
          });
        }
        if (
          issues.length === 0 &&
          !(await this.#deps.probes.personalityExists(charter.personality))
        ) {
          issues.push({
            path: 'personality',
            code: 'personality_unknown',
            message: `personality "${charter.personality}" is gone`,
          });
        }
      }
    }
    // Re-read the row after the last await: a save that landed meanwhile means the file read above
    // may belong to a newer row, so pausing it as an outside edit would be wrong.
    const fresh = store.getMission(missionId);
    if (fresh === null) return { ok: false, code: 'mission_not_found', message: missionId };
    if (
      fresh.charterSha256 !== mission.charterSha256 ||
      fresh.personalityId !== mission.personalityId ||
      fresh.level !== mission.level ||
      fresh.mode !== mission.mode ||
      fresh.state !== mission.state
    ) {
      return null;
    }
    const first = issues[0];
    if (first === undefined && charter !== undefined && newSha !== null) {
      return { ok: true, charter, charterSha256: newSha };
    }
    const code = first?.code ?? 'invalid';
    const message = issues.map((i) => `${i.code}: ${i.message}`).join('; ');
    if (fresh.state === 'active') {
      const has = (c: string) => issues.some((i) => i.code === c);
      const pauseCode: MissionPauseCode = has(OUTSIDE)
        ? 'charter_changed_outside_service'
        : has('yolo_not_allowed')
          ? 'yolo_not_allowed'
          : has(ROW_MISMATCH)
            ? 'charter_row_mismatch'
            : 'charter_invalid';
      // The machine appends the event BEFORE it updates the row, so a crash between them leaves
      // the mission active and re-detected on the next call.
      this.#deps.machine.transition(
        mission.id,
        { state: 'paused', pausedReason: { code: pauseCode, message } },
        'system',
        {
          reasons: issues.map((i) => i.code),
          ...(has(OUTSIDE) ? { old_sha256: mission.charterSha256, new_sha256: newSha } : {}),
        },
      );
    }
    return { ok: false, code, message };
  }
}
