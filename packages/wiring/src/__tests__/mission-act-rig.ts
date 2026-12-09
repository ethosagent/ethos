// A small composed mission Act rig for the 2.5 review-fix tests: the real binding, the real
// composeLoopMissions and goal store, a real hook registry, fakes only at the edges (the box, the
// session lookup). The wider end-to-end rig lives in mission-act-e2e.test.ts.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SandboxConfig } from '@ethosagent/config';
import { type AgentLoop, DefaultHookRegistry } from '@ethosagent/core';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import { SQLiteMissionStore } from '@ethosagent/mission-store';
import { FsStorage } from '@ethosagent/storage-fs';
import type { GitHubTokenPort } from '@ethosagent/tools-missions';
import type {
  ExecutionPosture,
  Logger,
  PersonalityConfig,
  Tool,
  ToolContext,
} from '@ethosagent/types';
import { composeLoopMissions } from '../compose-loop-missions';
import type { MissionsRuntime } from '../compose-missions';
import { DisposerStack } from '../disposer-stack';
import { createLazyInitiativeStore, type LazyInitiativeStore } from '../initiatives';
import { createMissionActBinding } from '../mission-act-binding';
import type { MissionHostPorts } from '../mission-act-wiring';

const silent = { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger;

export interface ActRig {
  home: string;
  dataDir: string;
  /** Where verify checkouts live: outside `dataDir` (H1), under the rig's tmp home. */
  verifyRoot: string;
  rt: MissionsRuntime;
  hooks: DefaultHookRegistry;
  tools: Map<string, Tool>;
  sessions: Map<string, string>;
  goals: SQLiteGoalStore;
  lazy: LazyInitiativeStore;
  binding: ReturnType<typeof createMissionActBinding>;
  started: string[];
  /** Every session id the gate looked up in the session store, in order. */
  lookups: string[];
  /** A second handle on the rig's `missions.db` (WAL), for assertions the read view does not carry. */
  rawStore(): SQLiteMissionStore;
  dispose(): Promise<void>;
}

export interface ActRigOptions {
  /** `constitution.yaml` body; default: missions on, maxUsdPerDay 20. */
  constitution?: string;
  bare?: string;
  startGoal?: (id: string) => Promise<void>;
  /** The L2/L3 host ports (`ComposeMissionsDeps.ports`). */
  ports?: MissionHostPorts;
  /** `ComposeMissionsDeps.githubTokens`. */
  githubTokens?: GitHubTokenPort;
  /** The sandbox lifecycle seam the binding's boxes resolve through (default: no box). */
  sandbox?: Parameters<typeof createMissionActBinding>[0]['sandbox'];
  /** The personality's execution posture (`executionPostureFor`); default: a sandbox on e2b. */
  posture?: ExecutionPosture;
  /** Extra `execution.sandbox` settings (`workloads`, ...) beside `provider: e2b`. */
  executionSandbox?: Partial<SandboxConfig>;
  /** The loop the Think turns (pre-mortem, version plan) run on; default none (`{}`). */
  loop?: Pick<AgentLoop, 'run'>;
}

export function actRig(opts: ActRigOptions = {}): ActRig {
  const home = mkdtempSync(join(tmpdir(), 'ethos-mission-rig-'));
  const dataDir = join(home, '.ethos');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    join(dataDir, 'constitution.yaml'),
    opts.constitution ??
      'missions:\n  enabled: true\n  maxLevel: 4\n  allowYolo: true\n  maxUsdPerDay: 20\n',
  );
  const verifyRoot = join(home, 'cache', 'mission-verify');
  const stack = new DisposerStack();
  const hooks = new DefaultHookRegistry();
  const sessions = new Map<string, string>();
  const tools = new Map<string, Tool>();
  const started: string[] = [];
  const lookups: string[] = [];
  const raws: SQLiteMissionStore[] = [];
  const goals = new SQLiteGoalStore(join(dataDir, 'goals.db'));
  const lazy = createLazyInitiativeStore({ storage: new FsStorage(), dataDir });
  const binding = createMissionActBinding({
    sandbox: opts.sandbox ?? { managerFor: () => null as never },
    hooks,
    resolveGapMs: 1,
    hostGit: { stateDir: dataDir, verifyRoot },
  });
  binding.setCodingAgents(['claude']);
  const posture =
    opts.posture ?? ({ backend: 'sandbox', sandboxProvider: 'e2b' } as ExecutionPosture);
  const rt = composeLoopMissions(
    {
      storage: new FsStorage(),
      dataDir,
      log: silent,
      personalities: { get: (id) => (id === 'engineer' ? { id } : undefined) },
      goalStore: goals,
      disposers: stack,
      ...(opts.ports ? { ports: opts.ports } : {}),
      ...(opts.githubTokens ? { githubTokens: opts.githubTokens } : {}),
    },
    {
      // The loop's hook registry is where `composeLoopMissions` registers `goal_awaiting_human` (settleGoal).
      loop: { ...(opts.loop ?? {}), hooks } as unknown as AgentLoop,
      tools: {
        register: (t) => void tools.set(t.name, t),
        getAvailable: () => [...tools.values()],
      },
      outbox: undefined,
      initiatives: lazy,
      act: {
        binding,
        sessions: {
          getSession: async (id: string) => {
            lookups.push(id);
            const key = sessions.get(id);
            return key === undefined ? null : ({ key } as never);
          },
        },
        personalities: {
          get: (id) =>
            id === 'engineer' || id === 'other'
              ? ({ id, name: id === 'other' ? 'Other' : 'Engineer' } as PersonalityConfig)
              : undefined,
        },
        executionPostureFor: () => posture,
        executionSandbox: { provider: 'e2b', ...opts.executionSandbox } as SandboxConfig,
        jobs: undefined,
        startGoal:
          opts.startGoal ??
          (async (id) => {
            started.push(id);
          }),
      },
    },
  );
  return {
    home,
    dataDir,
    verifyRoot,
    rt,
    hooks,
    tools,
    sessions,
    goals,
    lazy,
    binding,
    started,
    lookups,
    rawStore: () => {
      const s = new SQLiteMissionStore(join(dataDir, 'missions.db'));
      raws.push(s);
      return s;
    },
    dispose: async () => {
      for (const s of raws) s.close();
      await stack.dispose();
      lazy.close();
      goals.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

export const endsOn = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);

export const charterYaml = (
  id: string,
  o: {
    level?: number;
    grant?: string;
    personality?: string;
    think?: boolean;
    codingAgent?: string;
    mode?: 'standard' | 'yolo';
    /** Versions after v0 (`done_when` each). */
    later?: Array<{ id: string; done_when: string }>;
  } = {},
): string =>
  [
    `id: ${id}`,
    `title: Mission ${id}`,
    `personality: ${o.personality ?? 'engineer'}`,
    'outcome: Ship the thing people use',
    `level: ${o.level ?? 1}`,
    `mode: ${o.mode ?? 'standard'}`,
    'versions:',
    '  - id: v0',
    '    done_when: it works',
    ...(o.later ?? []).flatMap((v) => [`  - id: ${v.id}`, `    done_when: ${v.done_when}`]),
    ...(o.think === true ? ['initiatives: [scan]'] : []),
    `grant: ${o.grant ?? '{ spend: { usd_per_day: 10 } }'}`,
    `workspace: { provider: e2b${o.codingAgent === undefined ? '' : `, coding_agent: ${o.codingAgent}`} }`,
    `stop: { ends_on: ${endsOn} }`,
    '',
  ].join('\n');

/** One brief Gate 2 can adopt: the recommended option names nothing outside the sandbox. */
export function seedBrief(lazy: LazyInitiativeStore, option = 'Add a streak counter'): void {
  lazy.store.upsertInitiative({
    id: 'scan',
    personalityId: 'engineer',
    origin: 'human',
    parentId: null,
    state: 'active',
    configPath: '/x/scan.yaml',
    configHash: 'h',
    version: 1,
  });
  const e = lazy.store.propose({
    initiativeId: 'scan',
    ideaId: null,
    question: 'what do users want',
    estimateUsd: 1,
    days: 1,
  });
  lazy.store.submitBrief({
    explorationId: e.id,
    bodyMd: `# Brief\n\n## Options\n\n- ${option}\n- Send a weekly recap\n`,
    recommendedOption: option,
    partial: false,
  });
  lazy.store.transitionExploration(e.id, 'exploring', 'test');
  lazy.store.transitionExploration(e.id, 'briefed', 'test');
}

/**
 * Marks v0 achieved before the first tick. Activation now locks v0 (`version-v0-activation.test.ts`),
 * and a locked version refuses a brief's auto-adopt (`scopeOpen`, `scope_locked`); the tests that use
 * this rig exercise the brief to goal path, not the scope lock, so they run in an unscoped mission.
 */
export function openScope(dataDir: string, missionId: string, doneWhen = 'it works'): void {
  const s = new SQLiteMissionStore(join(dataDir, 'missions.db'));
  try {
    s.insertVersion({ missionId, versionId: 'v0', ordinal: 0, title: 'v0', doneWhenMd: doneWhen });
    s.setVersionState(missionId, 'v0', 'achieved');
  } finally {
    s.close();
  }
}

export async function activate(r: ActRig, id: string, yaml: string): Promise<void> {
  const res = await r.rt.save({ yaml, actor: { id: 'cli' } });
  if (!res.ok) throw new Error(`save failed: ${res.code} ${res.message}`);
  await r.rt.transition(id, { state: 'active', expectedCharterSha256: res.charterSha256 }, 'cli');
  openScope(r.dataDir, id);
}

export const toolCtx = (over: Partial<ToolContext> = {}): ToolContext =>
  ({
    sessionId: 's1',
    sessionKey: 'telegram:-100123',
    platform: 'telegram',
    workingDir: '/tmp',
    personalityId: 'engineer',
    currentTurn: 1,
    messageCount: 1,
    abortSignal: new AbortController().signal,
    emit: () => {},
    resultBudgetChars: 10_000,
    ...over,
  }) as unknown as ToolContext;
