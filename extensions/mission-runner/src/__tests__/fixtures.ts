import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type {
  BacklogItem,
  Constitution,
  Mission,
  MissionCharter,
  MissionEvent,
  MissionStore,
} from '@ethosagent/types';
import { parse, stringify } from 'yaml';
import { MissionCharterService, type MissionCharterServiceDeps } from '../charter-service';
import type { PreflightProbes } from '../preflight';
import { createMissionStateMachine } from '../state-machine';
import { MissionAudit } from '../tell/audit';

export const DATA_DIR = '/home/.ethos';

export const OPEN_CONSTITUTION: Constitution = {
  missions: { enabled: true, allowYolo: true, maxLevel: 4, maxUsdPerDay: 100 },
};

export function acceptanceYaml(): string {
  return readFileSync(join(__dirname, 'fixtures', 'acceptance-charter.yaml'), 'utf8');
}

/** A valid charter as a plain object; override any key. */
export function charterDoc(over: Record<string, unknown> = {}): Record<string, unknown> {
  const base: MissionCharter = {
    id: 'habit-coach',
    title: 'Habit Coach',
    personality: 'engineer',
    outcome: 'A habit-coaching web app people pay for',
    level: 0,
    mode: 'standard',
    versions: [{ id: 'v0', done_when: 'sign-up works' }],
    grant: {},
    stop: { ends_on: '2027-03-01' },
  };
  return { ...base, ...over };
}

export const yamlOf = (doc: Record<string, unknown>): string => stringify(doc);

/** Parsed acceptance charter with overrides, as YAML. */
export function acceptanceWith(over: (doc: Record<string, unknown>) => void): string {
  const doc = parse(acceptanceYaml()) as Record<string, unknown>;
  over(doc);
  return stringify(doc);
}

export function fakeProbes(over: Partial<PreflightProbes> = {}): PreflightProbes & {
  calls: Record<string, number>;
} {
  const calls: Record<string, number> = {};
  const count =
    <A extends unknown[], R>(name: string, fn: (...a: A) => R) =>
    (...a: A): R => {
      calls[name] = (calls[name] ?? 0) + 1;
      return fn(...a);
    };
  return {
    calls,
    personalityExists: count('personalityExists', async (id: string) => id === 'engineer'),
    llmKeyPresent: count('llmKeyPresent', async () => true),
    hasCrossFamilyJudge: count('hasCrossFamilyJudge', async () => true),
    dockerRunning: count('dockerRunning', async () => true),
    portFree: count('portFree', async () => true),
    sandboxReachable: count('sandboxReachable', async () => true),
    codingAgentInstalled: count('codingAgentInstalled', async () => true),
    codingAgentRegistered: count('codingAgentRegistered', async () => true),
    personalityToolsInSandbox: count('personalityToolsInSandbox', async () => true),
    ownerChannelConfigured: count('ownerChannelConfigured', async () => true),
    setupSettings: count('setupSettings', async () => ({
      verifier: {
        mode: 'required' as const,
        personalities: [],
        image: `img@sha256:${'a'.repeat(64)}`,
      },
      goalsInSandbox: true,
      sandboxProviders: ['docker', 'sandbox-docker', 'e2b'],
    })),
    gitRemoteExists: count('gitRemoteExists', async () => true),
    initiativeSaved: count('initiativeSaved', async () => true),
    networkBlocked: count('networkBlocked', async () => []),
    ...over,
  };
}

/** The store methods the charter service and the audit use, in memory. */
export class FakeStore
  implements
    Pick<
      MissionStore,
      | 'insertMission'
      | 'getMission'
      | 'listMissions'
      | 'updateMission'
      | 'atomic'
      | 'listBacklog'
      | 'setBacklogState'
      | 'findBacklogByGoalId'
      | 'insertBacklogItem'
      | 'appendEvent'
      | 'listEvents'
      | 'lineage'
      | 'getEvent'
      | 'hasEvent'
    >
{
  missions = new Map<string, Mission>();
  events: MissionEvent[] = [];
  backlog: BacklogItem[] = [];

  /** Rolls back by snapshot on a throw (the real store does it by SQL transaction). */
  atomic<T>(fn: () => T): T {
    const missions = new Map(this.missions);
    const events = [...this.events];
    const backlog = [...this.backlog];
    try {
      return fn();
    } catch (err) {
      this.missions = missions;
      this.events = events;
      this.backlog = backlog;
      throw err;
    }
  }

  listMissions(filter: { state?: Mission['state'] } = {}): Mission[] {
    return [...this.missions.values()].filter(
      (m) => filter.state === undefined || m.state === filter.state,
    );
  }
  insertBacklogItem(i: Parameters<MissionStore['insertBacklogItem']>[0]): BacklogItem {
    const item: BacklogItem = {
      versionId: null,
      milestoneId: null,
      sourceRef: null,
      ...i,
      state: 'proposed',
      decisionEventId: null,
      goalId: null,
      createdAt: 't',
      updatedAt: 't',
    };
    this.backlog.push(item);
    return item;
  }
  setBacklogState(
    id: string,
    state: BacklogItem['state'],
    decisionEventId?: string,
    goalId?: string | null,
  ) {
    const i = this.backlog.findIndex((b) => b.id === id);
    const item = this.backlog[i];
    if (item === undefined) return null;
    const next = {
      ...item,
      state,
      decisionEventId: decisionEventId ?? item.decisionEventId,
      goalId: goalId === null ? null : (goalId ?? item.goalId),
    };
    this.backlog[i] = next;
    return next;
  }
  findBacklogByGoalId(goalId: string): BacklogItem | null {
    return this.backlog.find((b) => b.goalId === goalId) ?? null;
  }
  listBacklog(missionId: string, state?: BacklogItem['state']): BacklogItem[] {
    return this.backlog.filter(
      (b) => b.missionId === missionId && (state === undefined || b.state === state),
    );
  }

  insertMission(i: Parameters<MissionStore['insertMission']>[0]): Mission {
    const m: Mission = {
      id: i.id,
      personalityId: i.personalityId,
      title: i.title,
      charterPath: i.charterPath,
      charterSha256: i.charterSha256,
      grantVersion: i.grantVersion ?? 1,
      level: i.level,
      mode: i.mode,
      state: i.state ?? 'draft',
      traceId: i.traceId,
      pausedReason: null,
      pausedReasonCode: null,
      stopReason: null,
      stopReasonCode: null,
      createdAt: 't',
      updatedAt: 't',
    };
    this.missions.set(m.id, m);
    return m;
  }
  getMission(id: string): Mission | null {
    return this.missions.get(id) ?? null;
  }
  updateMission(
    id: string,
    patch: Parameters<MissionStore['updateMission']>[1],
    guard?: { charterSha256: string },
  ): Mission | null {
    const m = this.missions.get(id);
    if (!m) return null;
    if (guard !== undefined && m.charterSha256 !== guard.charterSha256) return null;
    const next = {
      ...m,
      ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)),
    };
    this.missions.set(id, next);
    return next;
  }
  appendEvent(i: Parameters<MissionStore['appendEvent']>[0]): MissionEvent {
    const e: MissionEvent = {
      id: i.id,
      missionId: i.missionId,
      traceId: i.traceId,
      parentId: i.parentId ?? null,
      kind: i.kind,
      actor: i.actor,
      refStore: i.refStore ?? null,
      refId: i.refId ?? null,
      payloadJson: i.payloadJson,
      redacted: i.redacted,
      at: 't',
    };
    this.events.push(e);
    return e;
  }
  listEvents(missionId: string, opts: { limit?: number } = {}): MissionEvent[] {
    const all = this.events.filter((e) => e.missionId === missionId);
    return opts.limit === undefined ? all : all.slice(-opts.limit);
  }
  getEvent(id: string): MissionEvent | null {
    return this.events.find((e) => e.id === id) ?? null;
  }
  hasEvent(missionId: string, kind: MissionEvent['kind'], refId: string): boolean {
    return this.events.some(
      (e) => e.missionId === missionId && e.kind === kind && e.refId === refId,
    );
  }
  /** The event, then its descendants through parentId, oldest first. */
  lineage(eventId: string): MissionEvent[] {
    const root = this.events.find((e) => e.id === eventId);
    if (!root) return [];
    const out = [root];
    for (let i = 0; i < out.length; i++) {
      for (const e of this.events) if (e.parentId === out[i]?.id && !out.includes(e)) out.push(e);
    }
    return out;
  }
}

export function makeService(
  opts: Omit<Partial<MissionCharterServiceDeps>, 'constitution'> & {
    constitution?: Constitution;
  } = {},
) {
  const { constitution: initial, ...over } = opts;
  const storage = new InMemoryStorage();
  const store = new FakeStore();
  const probes = fakeProbes();
  let n = 0;
  let constitution = initial ?? OPEN_CONSTITUTION;
  const newId = over.newId ?? (() => `evt-${++n}`);
  const audit = new MissionAudit(store, { newId });
  const { machine, charterPort } = createMissionStateMachine({ store, audit });
  const service = new MissionCharterService({
    storage,
    dataDir: DATA_DIR,
    store,
    audit,
    machine,
    charterPort,
    constitution: async () => constitution,
    probes,
    defaultSandboxProvider: async () => undefined,
    now: () => CLOCK,
    // P1 caps charters at level 0 (`MAX_AVAILABLE_LEVEL`); these suites exercise levels the machine still models.
    maxAvailableLevel: 4,
    ...over,
    newId,
  });
  return {
    service,
    machine,
    charterPort,
    audit,
    storage,
    store,
    probes,
    setConstitution: (c: Constitution) => {
      constitution = c;
    },
  };
}

export const OWNER = { id: 'web:admin' } as const;
export const CHAT = { id: 'mission:habit-coach' } as const;
export const CLOCK = new Date('2026-12-01T00:00:00Z');

/** The `draft` to `active` change for a mission, bound to the charter sha its row carries now. */
export const activation = (
  s: { store: { getMission(id: string): { charterSha256: string } | null } },
  id = 'm1',
): { state: 'active'; expectedCharterSha256: string | undefined } => ({
  state: 'active',
  expectedCharterSha256: s.store.getMission(id)?.charterSha256,
});

/** The `expectedCharterSha256` a non-owner save of an existing mission must carry: the row's sha now. */
export const shaOf = (
  s: { store: { getMission(id: string): { charterSha256: string } | null } },
  id = 'habit-coach',
): { expectedCharterSha256: string | undefined } => ({
  expectedCharterSha256: s.store.getMission(id)?.charterSha256,
});
