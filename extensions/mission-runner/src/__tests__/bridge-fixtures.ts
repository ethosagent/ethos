import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLiteMissionStore } from '@ethosagent/mission-store';
import type {
  Constitution,
  Mission,
  MissionActor,
  MissionBudgetCaps,
  MissionCharter,
} from '@ethosagent/types';
import {
  ActBridge,
  type ActBridgeDeps,
  type MissionBriefAdoptPort,
  type MissionBriefDecision,
  type MissionGoalPort,
} from '../act/bridge';
import { MissionBudget } from '../act/budget';
import type { DiagnoseDeps } from '../act/diagnose-item';
import { createMissionStateMachine } from '../state-machine';
import { createMissionAuditView, createMissionStoreView } from '../store-view';
import { MissionAudit } from '../tell/audit';
import type { IntakeBrief } from '../think/brief-intake';
import { OPEN_CONSTITUTION } from './fixtures';

export const tmpFile = (): string =>
  join(mkdtempSync(join(tmpdir(), 'mission-bridge-')), 'missions.db');

export const CHARTER: MissionCharter = {
  id: 'm1',
  title: 'Habit Coach',
  personality: 'engineer',
  outcome: 'ship',
  level: 1,
  mode: 'standard',
  workspace: { provider: 'e2b', coding_agent: 'claude' },
  versions: [{ id: 'v0', done_when: 'works' }],
  grant: {
    github: { org: 'acme', repos: ['app'] },
    spend: { usd_per_day: 10, usd_total: 20, one_off_max_usd: 5 },
  },
  stop: { ends_on: '2027-03-01' },
};

export const CAPS: MissionBudgetCaps = {
  dayUsd: 10,
  totalUsd: 20,
  oneOffMaxUsd: 5,
  globalDayUsd: 100,
};

export const brief = (over: Partial<IntakeBrief> & { option?: string } = {}): IntakeBrief => {
  const option = over.option ?? 'Add a streak counter to the dashboard';
  return {
    id: 'brief-1',
    explorationId: 'EXP-1',
    version: 1,
    bodyMd: `# Brief\n\n## Options\n- ${option}\n- Do nothing\n`,
    recommendedOption: option,
    partial: false,
    decidable: true,
    ...over,
  };
};

/** A brief port over a shared map of exploration states, so two hosts see one decision. */
export function briefPort(initial: IntakeBrief[]) {
  const state = new Map(initial.map((b) => [b.explorationId, 'briefed']));
  const decisions: Array<{ d: MissionBriefDecision; decidedBy: string }> = [];
  const port: MissionBriefAdoptPort = {
    listBriefsForMission: () =>
      initial.map((b) => ({
        ...b,
        decidable: b.decidable === true && state.get(b.explorationId) === 'briefed',
      })),
    decide: async (d, ctx) => {
      if (state.get(d.target) !== 'briefed') {
        return { ok: false, kind: 'conflict', message: `${d.target} is not briefed` };
      }
      state.set(d.target, d.verdict === 'adopt' ? 'adopted' : 'parked');
      decisions.push({ d, decidedBy: ctx.decidedBy });
      return { ok: true };
    },
  };
  return { port, decisions, state };
}

export function goalPort(delayMs = 0) {
  const calls: Array<Parameters<MissionGoalPort['create']>[0]> = [];
  const byItem = new Map<string, string>();
  /** Goals that ended in the goal store: the port never hands one back for a start (`createMissionGoalPort`). */
  const ended = new Set<string>();
  const port: MissionGoalPort = {
    create: async (input) => {
      calls.push(input);
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      // The contract: dedupe on backlogItemId, and on the attempt of a retried item (a new goal each); a key
      // whose goal already ended is skipped for the next one.
      for (let n = input.attempt ?? 0; ; n++) {
        const key = `${input.backlogItemId}:${n}`;
        const known = byItem.get(key);
        if (known !== undefined && ended.has(known)) continue;
        if (known !== undefined) return { id: known };
        const id = `goal-${byItem.size + 1}`;
        byItem.set(key, id);
        return { id };
      }
    },
  };
  return { port, calls, ended };
}

/**
 * The default diagnosis reads: every goal ended with a failing check, so the rule table says `agent_code`
 * (`failing_checks`) and the mission retries, as it did before diagnoses existed. Tests of the diagnosis
 * itself pass their own through `over.diagnose`.
 */
export const FAILING_CHECKS_DIAGNOSE: DiagnoseDeps = {
  reads: {
    goal: () => ({ status: 'exhausted', errorText: null }),
    events: () => [
      {
        eventType: 'complete_rejected',
        payload: { score: 0.4, gaps: ['test: expected 2, got 1'] },
        createdAt: 1,
      },
    ],
  },
  ask: async () => undefined,
};

export interface BridgeSetup {
  store: SQLiteMissionStore;
  machine: ReturnType<typeof createMissionStateMachine>['machine'];
  audit: MissionAudit;
  bridge: ActBridge;
  mission: () => Mission;
  budget: MissionBudget;
  view: ReturnType<typeof createMissionStoreView>;
}

/** One host: a store handle on `file` (or memory), its machine, audit and bridge. */
export function hostSetup(opts: {
  file?: string;
  mode?: 'standard' | 'yolo';
  level?: 0 | 1 | 2;
  constitution?: Constitution;
  briefs: MissionBriefAdoptPort;
  goals: MissionGoalPort;
  over?: Partial<ActBridgeDeps>;
  idPrefix?: string;
  /** Who activates the draft mission (the activation sha signs v0). Default `web:admin`. */
  activator?: MissionActor;
}): BridgeSetup {
  const store = new SQLiteMissionStore(opts.file ?? ':memory:');
  let n = 0;
  const prefix = opts.idPrefix ?? 'e';
  const audit = new MissionAudit(createMissionAuditView(store), { newId: () => `${prefix}${++n}` });
  const { machine } = createMissionStateMachine({ store, audit });
  if (store.getMission('m1') === null) {
    const sha = 'a'.repeat(64);
    store.insertMission({
      id: 'm1',
      personalityId: 'engineer',
      title: 'Habit Coach',
      charterPath: 'missions/m1/charter.yaml',
      charterSha256: sha,
      level: opts.level ?? 1,
      mode: opts.mode ?? 'standard',
      traceId: 'trace-m1',
    });
    machine.transition(
      'm1',
      { state: 'active', expectedCharterSha256: sha },
      opts.activator ?? 'web:admin',
    );
  }
  const view = createMissionStoreView(store);
  const caps = opts.over?.caps ?? (async () => CAPS);
  const budget = new MissionBudget({ store, audit, caps });
  const bridge = new ActBridge({
    store: view,
    audit,
    machine,
    briefs: opts.briefs,
    goals: opts.goals,
    diagnose: FAILING_CHECKS_DIAGNOSE,
    constitution: async () => opts.constitution ?? OPEN_CONSTITUTION,
    caps,
    budget,
    estimateUsd: () => 1,
    codingAgents: { has: (name) => name === 'claude' },
    ownerUserId: () => 'owner-user',
    ...opts.over,
  });
  const mission = () => {
    const m = store.getMission('m1');
    if (m === null) throw new Error('missing');
    return m;
  };
  return { store, machine, audit, bridge, mission, budget, view };
}
