// Shared world for the Task 2.6a tests: a real store, machine, audit and bridge, a
// `MissionDecisionService`, a `MissionAutoDecider` wired to it and a `MissionRunner` over all of it.

import type {
  BeforeToolCallPayload,
  Constitution,
  MissionActor,
  MissionCharter,
  MissionGrant,
  MissionToolMetaTable,
} from '@ethosagent/types';
import type { DiagnoseReads } from '../act/diagnose-evidence';
import type { DiagnoseDeps } from '../act/diagnose-item';
import type { DiagnoseModel, DiagnosePort } from '../act/diagnose-model';
import { STATIC_TOOL_META } from '../act/tool-meta';
import { MissionVersions, type MissionVersionsDeps } from '../act/versions';
import { MissionRunner, type MissionRunnerDeps } from '../runner';
import { type MissionDecisionDeps, MissionDecisionService } from '../tell/questions';
import type { PremortemPort } from '../think/premortem';
import { MissionPlanner, type VersionPlanPort } from '../think/version-plan';
import { MissionAutoDecider } from '../yolo';
import { type BridgeSetup, briefPort, goalPort, hostSetup } from './bridge-fixtures';
import { OPEN_CONSTITUTION } from './fixtures';

export const GRANT: MissionGrant = {
  github: { org: 'acme', repos: ['app'] },
  spend: { usd_per_day: 10, usd_total: 20, one_off_max_usd: 5 },
};

export const META: MissionToolMetaTable = {
  ...STATIC_TOOL_META,
  pr_open: {
    effect: 'class',
    classOf: (a) => ({ class: 'pr_open', target: `github:${String(a.repo)}` }),
  },
  spend_tool: {
    effect: 'class',
    classOf: (a) => ({ class: 'spend', target: 'service:x', usd: Number(a.usd) }),
  },
  pay: {
    effect: 'class',
    classOf: (a) => ({ class: 'payment', target: 'service:pay', usd: Number(a.usd) }),
  },
};

export const charterOf = (
  mode: 'yolo' | 'standard',
  versions: Array<{ id: string; done_when: string }> = [{ id: 'v0', done_when: 'works' }],
): MissionCharter => ({
  id: 'm1',
  title: 'Habit Coach',
  personality: 'engineer',
  outcome: 'ship',
  level: 1,
  mode,
  workspace: { provider: 'e2b', coding_agent: 'claude' },
  versions,
  grant: GRANT,
  stop: { ends_on: '2027-03-01' },
});

export interface WorldOptions {
  versions?: Array<{ id: string; done_when: string }>;
  undo?: MissionDecisionDeps['undo'];
  deliver?: MissionDecisionDeps['deliver'];
  /** The backlog item the call's session works on. */
  itemOf?: (sessionId: string) => Promise<string | null>;
  /** `false`: a yolo mission is treated as standard until `constitution.now` is replaced. */
  allowYolo?: boolean;
  /** Replaces or adds `MissionVersions` deps; `premortem` defaults to a fake that maps every risk. */
  versionsDeps?: Partial<MissionVersionsDeps>;
  /** The model behind the version planner the runner runs after `advance`; default no planner. */
  planLlm?: VersionPlanPort;
  /** Who activated the draft mission (default `web:admin`). */
  activator?: MissionActor;
  /** Extra `MissionRunner` deps (the lander of P4). */
  runnerDeps?: Partial<MissionRunnerDeps>;
  /** The goal reads the bridge's failure diagnosis uses; default every goal failed a check (`FAILING_CHECKS_DIAGNOSE`). */
  diagnoseReads?: DiagnoseReads;
  /** The diagnosis model fallback (plan D2; needs `diagnoseReads`); `budget` defaults to the world's own budget. */
  diagnoseModel?: { port: DiagnosePort; budget?: DiagnoseModel['budget'] };
  /** The bridge's per-goal estimate (its hold and `maxCostUsd`); default $1. */
  estimateUsd?: number;
}

const MAPPED_PREMORTEM: PremortemPort = {
  draft: async () => ({
    risks: [{ id: 'r1', text: 'the new version breaks the old one', checkIds: ['c1'] }],
    checks: [{ id: 'c1', text: 'the old version suite still passes' }],
  }),
};

export function world(mode: 'yolo' | 'standard', o: WorldOptions = {}) {
  const goals = goalPort();
  const briefs = briefPort([]);
  // The bridge's diagnosis alerts through the world's question service, bound once it exists.
  let ask: DiagnoseDeps['ask'] = async () => undefined;
  const h: BridgeSetup = hostSetup({
    mode,
    level: 1,
    briefs: briefs.port,
    goals: goals.port,
    ...(o.activator ? { activator: o.activator } : {}),
    ...(o.estimateUsd !== undefined ? { over: { estimateUsd: () => o.estimateUsd ?? 1 } } : {}),
    ...(o.diagnoseReads
      ? {
          over: {
            diagnose: {
              reads: o.diagnoseReads,
              ask: (input) => ask(input),
              model: () =>
                o.diagnoseModel && {
                  port: o.diagnoseModel.port,
                  budget: o.diagnoseModel.budget ?? h.budget,
                },
            },
          },
        }
      : {}),
  });
  const c = charterOf(mode, o.versions);
  /** The constitution every part reads; a test flips `allowYolo` to switch a yolo mission on. */
  const constitution: { now: Constitution } = {
    now:
      o.allowYolo === false
        ? { missions: { ...OPEN_CONSTITUTION.missions, allowYolo: false } }
        : OPEN_CONSTITUTION,
  };
  /** The service's clock; the store stamps events with the real one, so tests move this one forward. */
  const clock = { now: new Date() };
  const atomic = <T>(fn: () => T): T => h.store.atomic(fn);
  const questions = new MissionDecisionService({
    store: h.view,
    audit: h.audit,
    machine: h.machine,
    constitution: async () => constitution.now,
    atomic,
    now: () => clock.now,
    ...(o.undo ? { undo: o.undo } : {}),
    ...(o.deliver ? { deliver: o.deliver } : {}),
  });
  ask = (input) => questions.ask(input);
  const decider = new MissionAutoDecider({
    sessionMission: (id) => (id.startsWith('goal:') ? 'm1' : null),
    guard: { check: async () => ({ ok: true, charter: c, mission: h.mission() }) },
    meta: META,
    audit: h.audit,
    constitution: async () => constitution.now,
    questions,
    ...(o.itemOf ? { itemOf: o.itemOf } : {}),
  });
  const call = (toolName: string, args: Record<string, unknown> = {}): BeforeToolCallPayload =>
    ({ sessionId: 'goal:g1', toolName, args }) as unknown as BeforeToolCallPayload;
  const versions = new MissionVersions({
    store: h.view,
    audit: h.audit,
    questions,
    constitution: async () => constitution.now,
    atomic,
    now: () => clock.now,
    premortem: MAPPED_PREMORTEM,
    ...o.versionsDeps,
  });
  const runner = new MissionRunner({
    store: h.view,
    machine: h.machine,
    audit: h.audit,
    charters: {
      revalidate: async () => ({ ok: true, charter: c, charterSha256: 'a'.repeat(64) }),
    },
    constitution: async () => constitution.now,
    goals: { create: async () => ({ id: 'unused' }) },
    estimateUsd: () => 1,
    posture: async () => ({ ok: true }),
    act: h.bridge,
    versions,
    ...(o.planLlm
      ? {
          planner: new MissionPlanner({
            llm: o.planLlm,
            store: h.view,
            audit: h.audit,
            atomic,
          }),
        }
      : {}),
    ...o.runnerDeps,
    onError: (_id, err) => {
      throw err;
    },
  });
  const addAdopted = (id: string, versionId?: string) => {
    h.store.insertBacklogItem({
      id,
      missionId: 'm1',
      sourceKind: 'owner',
      title: id,
      bodyMd: '',
      kind: 'other',
      rank: 1,
      ...(versionId ? { versionId } : {}),
    });
    h.machine.adoptByMission('m1', id, 'mission:auto');
  };
  return {
    h,
    goals,
    questions,
    decider,
    call,
    runner,
    addAdopted,
    c,
    clock,
    constitution,
    versions,
  };
}

export type World = ReturnType<typeof world>;
