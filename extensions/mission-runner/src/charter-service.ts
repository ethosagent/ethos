import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type {
  Constitution,
  Mission,
  MissionActor,
  MissionCharter,
  MissionEventKind,
  MissionStore,
  Storage,
} from '@ethosagent/types';
import {
  type CharterIssue,
  canonicalJson,
  changedOwnerOnlyFields,
  checkCharterAgainstConstitution,
  describeWidening,
  EMPTY_BASELINE,
  parseCharter,
} from './charter';
import { type PreflightCheck, type PreflightProbes, preflightMission } from './preflight';
import type { MissionAudit } from './tell/audit';

/** Who is saving: the audit actor written on events. Owner-ness is derived from the id alone. */
export interface CharterActor {
  id: MissionActor;
}

/**
 * Actor ids that are owner identities: `owner:<platform>:<id>`, `web:admin` and `cli`. Everything
 * else (`mission:*`, `reviewer`, `system`, chat ids) is not an owner and cannot widen a charter,
 * confirm a reassign, or change an owner-only field. Enforcer: `isOwnerActor`, called by
 * `MissionCharterService.save`. Test: `charter-widening-owner.test.ts`, `charter-review-fixes.test.ts`.
 * Limitation until Task 1.9: this service enforces the actor CLASS; that an actor id is genuine is
 * enforced by the calling surface (web admin session, terminal CLI, owner tap checked against the
 * channel owner; proposed `mission-wiring.test.ts`). A caller that lies about the id is not caught here.
 */
export const WIDENING_REQUIRES_OWNER: readonly string[] = ['owner:*', 'web:admin', 'cli'];

export function isOwnerActor(actor: CharterActor): boolean {
  return actor.id === 'web:admin' || actor.id === 'cli' || actor.id.startsWith('owner:');
}

export interface SaveCharterInput {
  yaml: string;
  actor: CharterActor;
  /** The owner confirms moving an existing mission to another personality. */
  confirmReassign?: boolean;
  /** Compare-and-set: refuse with `charter_conflict` when the file on disk has another SHA-256. */
  expectedCharterSha256?: string;
}

export type SaveCharterResult =
  | {
      ok: true;
      mission: Mission;
      charterSha256: string;
      created: boolean;
      events: MissionEventKind[];
    }
  | { ok: false; code: string; message: string; checks?: PreflightCheck[] };

export type RevalidateResult =
  | { ok: true; charter: MissionCharter }
  | { ok: false; code: string; message: string };

type ServiceStore = Pick<MissionStore, 'insertMission' | 'getMission' | 'updateMission'>;

export interface MissionCharterServiceDeps {
  /** Compose-time Storage; the only writer of `missions/<id>/charter.yaml`. */
  storage: Storage;
  dataDir: string;
  store: ServiceStore;
  /** The single writer of mission events; the service never appends to the store itself. */
  audit: Pick<MissionAudit, 'append'>;
  constitution: () => Promise<Constitution>;
  probes: PreflightProbes;
  defaultSandboxProvider: () => Promise<string | undefined>;
  newId?: () => string;
  /** Save-time clock for the `stop.ends_on` window. */
  now?: () => Date;
}

const refuse = (code: string, message: string, checks?: PreflightCheck[]): SaveCharterResult => ({
  ok: false,
  code,
  message,
  ...(checks ? { checks } : {}),
});

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

const OUTSIDE = 'charter_changed_outside_service';

/**
 * The single writer of `~/.ethos/missions/<id>/charter.yaml` (Global constraints, single owners).
 * `save` validates (schema, ceilings, personality: the same `preflightMission` the CLI and web
 * "Check setup" use), refuses a widening or an owner-only field change that is not from an owner
 * actor, writes through `Storage.writeAtomic`, then updates the mission row and appends
 * `grant_changed` (old and new grant SHA-256), `level_changed`, `mode_changed` and reassign `fyi`
 * events. Saves are serialized per mission id (in process) and may carry `expectedCharterSha256`.
 * `revalidate` is the load-time check the tick runs; it also pauses a mission whose file no longer
 * matches the row (`charter_changed_outside_service`).
 * Events go through `MissionAudit.append` (the single writer; payloads are redacted there).
 * Limitation: the mutex is per process, so two processes rely on `expectedCharterSha256`.
 * Pinned by `charter-schema`, `charter-yolo-gate`, `charter-widening-owner`, `charter-review-fixes`
 * and `mission-preflight` tests.
 */
export class MissionCharterService {
  private readonly newId: () => string;
  private readonly now: () => Date;
  private readonly tails = new Map<string, Promise<void>>();

  constructor(private readonly deps: MissionCharterServiceDeps) {
    this.newId = deps.newId ?? randomUUID;
    this.now = deps.now ?? (() => new Date());
  }

  private path(id: string): string {
    return join(this.deps.dataDir, 'missions', id, 'charter.yaml');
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
    const { storage, store } = this.deps;
    const owner = isOwnerActor(input.actor);
    const pf = await preflightMission({
      yaml: input.yaml,
      constitution: await this.deps.constitution(),
      probes: this.deps.probes,
      environment: false,
      defaultSandboxProvider: await this.deps.defaultSandboxProvider(),
      now: this.now(),
    });
    if (!pf.ok || pf.charter === undefined) {
      const failed = pf.checks.find((c) => c.status === 'fail');
      return refuse(failed?.code ?? 'invalid', failed?.message ?? 'charter is invalid', pf.checks);
    }
    const charter = pf.charter;
    const existing = store.getMission(charter.id);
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
          store.updateMission(existing.id, { state: 'paused', pausedReason: 'reassign_pending' });
          this.append(existing, input.actor.id, 'fyi', {
            reassign_pending: true,
            from: existing.personalityId,
            to: charter.personality,
          });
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
      before = prev.ok ? prev.charter : { level: existing.level, mode: existing.mode, grant: {} };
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
    const reassigned = existing !== null && existing.personalityId !== charter.personality;
    const clearsReassign =
      existing !== null &&
      !reassigned &&
      existing.state === 'paused' &&
      existing.pausedReason === 'reassign_pending';
    const clearsOutside =
      existing !== null &&
      existing.state === 'paused' &&
      (existing.pausedReason ?? '').startsWith(OUTSIDE);

    await storage.mkdir(join(this.deps.dataDir, 'missions', charter.id));
    await storage.writeAtomic(path, input.yaml);
    const charterSha256 = sha256(input.yaml);

    const grantChanged = canonicalJson(before.grant) !== canonicalJson(charter.grant);
    let mission: Mission;
    let resumed = false;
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
    } else {
      resumed =
        (reassigned && existing.pausedReason === 'reassign_pending') ||
        ((clearsReassign || clearsOutside) && owner);
      mission =
        store.updateMission(existing.id, {
          personalityId: charter.personality,
          title: charter.title,
          charterSha256,
          level: charter.level,
          mode: charter.mode,
          ...(grantChanged ? { grantVersion: existing.grantVersion + 1 } : {}),
          ...(resumed ? { state: 'active' as const, pausedReason: null } : {}),
        }) ?? existing;
    }

    const events: MissionEventKind[] = [];
    const emit = (kind: MissionEventKind, payload: unknown) => {
      this.append(mission, input.actor.id, kind, payload);
      events.push(kind);
    };
    if (grantChanged) {
      emit('grant_changed', {
        from: sha256(canonicalJson(before.grant)),
        to: sha256(canonicalJson(charter.grant)),
      });
    }
    if (before.level !== charter.level) {
      emit('level_changed', { from: before.level, to: charter.level });
    }
    if (before.mode !== charter.mode) emit('mode_changed', { from: before.mode, to: charter.mode });
    if (reassigned) {
      emit('fyi', {
        personality: { from: existing?.personalityId, to: charter.personality },
        resumed,
      });
    } else if (clearsReassign && resumed) {
      emit('fyi', { reassign_pending: false, cleared: true, resumed: true });
    }

    return { ok: true, mission, charterSha256, created: existing === null, events };
  }

  private append(
    mission: Mission,
    actor: MissionActor,
    kind: MissionEventKind,
    payload: unknown,
  ): void {
    this.deps.audit.append({ missionId: mission.id, kind, actor, payload });
  }

  /**
   * The load-time check (the tick calls it for each active mission). A charter that no longer
   * validates (the owner turned `allowYolo` off, the personality is gone, the file was hand-edited
   * into an invalid state) pauses the mission with the reason and appends an audit event; it never
   * runs on a stale validation. A file whose SHA-256 differs from the row's, or whose id or
   * personality differs from the row's, was written outside `save`: it pauses with
   * `charter_changed_outside_service` until the owner re-saves through `save`.
   * The audit event is appended BEFORE the pause, so a crash between them leaves the mission
   * active (and re-detected on the next call), never paused without an event.
   */
  async revalidate(missionId: string): Promise<RevalidateResult> {
    const { store, storage } = this.deps;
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
          ...checkCharterAgainstConstitution(charter, await this.deps.constitution(), {
            defaultSandboxProvider: await this.deps.defaultSandboxProvider(),
          }),
        );
        if (
          issues.length === 0 &&
          !(await this.deps.probes.personalityExists(charter.personality))
        ) {
          issues.push({
            path: 'personality',
            code: 'personality_unknown',
            message: `personality "${charter.personality}" is gone`,
          });
        }
      }
    }
    const first = issues[0];
    if (first === undefined && charter !== undefined) return { ok: true, charter };
    const code = first?.code ?? 'invalid';
    const message = issues.map((i) => `${i.code}: ${i.message}`).join('; ');
    if (mission.state === 'active') {
      const yoloOff = issues.some((i) => i.code === 'yolo_not_allowed');
      this.append(mission, 'system', yoloOff ? 'mode_changed' : 'fyi', {
        paused: true,
        reasons: issues.map((i) => i.code),
        ...(issues.some((i) => i.code === OUTSIDE)
          ? { old_sha256: mission.charterSha256, new_sha256: newSha }
          : {}),
      });
      store.updateMission(mission.id, { state: 'paused', pausedReason: message });
    }
    return { ok: false, code, message };
  }
}
