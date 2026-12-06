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
  checkCharterAgainstConstitution,
  describeWidening,
  EMPTY_BASELINE,
  parseCharter,
} from './charter';
import { type PreflightCheck, type PreflightProbes, preflightMission } from './preflight';

/** Who is saving. Only `owner` is an owner-identified surface (D16): web admin, terminal, owner tap. */
export type CharterActorKind = 'owner' | 'chat' | 'system';
export interface CharterActor {
  kind: CharterActorKind;
  /** The audit actor written on events. */
  id: MissionActor;
}

/**
 * Actor kinds allowed to widen a charter (a higher level, mode yolo, a wider grant) or confirm a
 * reassign. Enforcer: `MissionCharterService.save`. Test: `charter-widening-owner.test.ts`.
 */
export const WIDENING_REQUIRES_OWNER: readonly CharterActorKind[] = ['owner'];

export interface SaveCharterInput {
  yaml: string;
  actor: CharterActor;
  /** The owner confirms moving an existing mission to another personality. */
  confirmReassign?: boolean;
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

type ServiceStore = Pick<
  MissionStore,
  'insertMission' | 'getMission' | 'updateMission' | 'appendEvent'
>;

export interface MissionCharterServiceDeps {
  /** Compose-time Storage; the only writer of `missions/<id>/charter.yaml`. */
  storage: Storage;
  dataDir: string;
  store: ServiceStore;
  constitution: () => Promise<Constitution>;
  probes: PreflightProbes;
  defaultSandboxProvider: () => Promise<string | undefined>;
  newId?: () => string;
}

const refuse = (code: string, message: string, checks?: PreflightCheck[]): SaveCharterResult => ({
  ok: false,
  code,
  message,
  ...(checks ? { checks } : {}),
});

/**
 * The single writer of `~/.ethos/missions/<id>/charter.yaml` (Global constraints, single owners).
 * `save` validates (schema, ceilings, personality: the same `preflightMission` the CLI and web
 * "Check setup" use), refuses a widening that is not from the owner, writes through
 * `Storage.writeAtomic`, then updates the mission row and appends `grant_changed`,
 * `level_changed` and `mode_changed` events. `revalidate` is the load-time check the tick runs.
 * Limitation: events go through `MissionStore.appendEvent` directly until `MissionAudit.append`
 * exists (Task 1.4).
 * Pinned by `charter-schema`, `charter-yolo-gate`, `charter-widening-owner` and
 * `mission-preflight` tests.
 */
export class MissionCharterService {
  private readonly newId: () => string;

  constructor(private readonly deps: MissionCharterServiceDeps) {
    this.newId = deps.newId ?? randomUUID;
  }

  private path(id: string): string {
    return join(this.deps.dataDir, 'missions', id, 'charter.yaml');
  }

  async save(input: SaveCharterInput): Promise<SaveCharterResult> {
    const { storage, store } = this.deps;
    const pf = await preflightMission({
      yaml: input.yaml,
      constitution: await this.deps.constitution(),
      probes: this.deps.probes,
      environment: false,
      defaultSandboxProvider: await this.deps.defaultSandboxProvider(),
    });
    if (!pf.ok || pf.charter === undefined) {
      const failed = pf.checks.find((c) => c.status === 'fail');
      return refuse(failed?.code ?? 'invalid', failed?.message ?? 'charter is invalid', pf.checks);
    }
    const charter = pf.charter;
    const existing = store.getMission(charter.id);
    const path = this.path(charter.id);

    if (existing !== null && existing.personalityId !== charter.personality) {
      if (input.confirmReassign !== true) {
        if (existing.state === 'active') {
          store.updateMission(existing.id, { state: 'paused', pausedReason: 'reassign_pending' });
        }
        return refuse(
          'reassign_needs_confirmation',
          `moving "${charter.id}" to ${charter.personality} needs the owner to confirm; it is paused until then`,
        );
      }
      if (!WIDENING_REQUIRES_OWNER.includes(input.actor.kind)) {
        return refuse('owner_required', 'only the owner can confirm a reassign');
      }
    }

    let before = EMPTY_BASELINE;
    if (existing !== null) {
      const prev = parseCharter((await storage.read(path)) ?? '');
      before = prev.ok ? prev.charter : { level: existing.level, mode: existing.mode, grant: {} };
    }
    const widened = describeWidening(before, charter);
    if (widened.length > 0 && !WIDENING_REQUIRES_OWNER.includes(input.actor.kind)) {
      return refuse(
        'widening_requires_owner',
        `widening needs the owner on an owner-identified surface: ${widened.join(', ')}`,
      );
    }

    await storage.mkdir(join(this.deps.dataDir, 'missions', charter.id));
    await storage.writeAtomic(path, input.yaml);
    const charterSha256 = createHash('sha256').update(input.yaml).digest('hex');

    const grantChanged = JSON.stringify(before.grant) !== JSON.stringify(charter.grant);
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
    } else {
      const reassigned = existing.personalityId !== charter.personality;
      const resumed = reassigned && existing.pausedReason === 'reassign_pending';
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
    const emit = (kind: MissionEventKind, from: unknown, to: unknown) => {
      store.appendEvent({
        id: this.newId(),
        missionId: mission.id,
        traceId: mission.traceId,
        kind,
        actor: input.actor.id,
        payloadJson: JSON.stringify({ from, to }),
        redacted: false,
      });
      events.push(kind);
    };
    if (grantChanged) emit('grant_changed', before.grant, charter.grant);
    if (before.level !== charter.level) emit('level_changed', before.level, charter.level);
    if (before.mode !== charter.mode) emit('mode_changed', before.mode, charter.mode);

    return { ok: true, mission, charterSha256, created: existing === null, events };
  }

  /**
   * The load-time check (the tick calls it for each active mission). A charter that no longer
   * validates (the owner turned `allowYolo` off, the personality is gone, the file was hand-edited
   * into an invalid state) pauses the mission with the reason and appends an audit event; it never
   * runs on a stale validation.
   */
  async revalidate(missionId: string): Promise<RevalidateResult> {
    const { store, storage } = this.deps;
    const mission = store.getMission(missionId);
    if (mission === null) return { ok: false, code: 'mission_not_found', message: missionId };
    const text = await storage.read(mission.charterPath);
    let issues: CharterIssue[];
    let charter: MissionCharter | undefined;
    if (text === null) {
      issues = [{ path: '(root)', code: 'charter_missing', message: 'charter.yaml is missing' }];
    } else {
      const parsed = parseCharter(text);
      if (!parsed.ok) issues = parsed.issues;
      else {
        charter = parsed.charter;
        issues = checkCharterAgainstConstitution(charter, await this.deps.constitution(), {
          defaultSandboxProvider: await this.deps.defaultSandboxProvider(),
        });
        if (
          issues.length === 0 &&
          !(await this.deps.probes.personalityExists(charter.personality))
        ) {
          issues = [
            {
              path: 'personality',
              code: 'personality_unknown',
              message: `personality "${charter.personality}" is gone`,
            },
          ];
        }
      }
    }
    const first = issues[0];
    if (first === undefined && charter !== undefined) return { ok: true, charter };
    const code = first?.code ?? 'invalid';
    const message = issues.map((i) => `${i.code}: ${i.message}`).join('; ');
    if (mission.state === 'active') {
      store.updateMission(mission.id, { state: 'paused', pausedReason: message });
      const yoloOff = issues.some((i) => i.code === 'yolo_not_allowed');
      store.appendEvent({
        id: this.newId(),
        missionId: mission.id,
        traceId: mission.traceId,
        kind: yoloOff ? 'mode_changed' : 'fyi',
        actor: 'system',
        payloadJson: JSON.stringify({ paused: true, reasons: issues.map((i) => i.code) }),
        redacted: false,
      });
    }
    return { ok: false, code, message };
  }
}
