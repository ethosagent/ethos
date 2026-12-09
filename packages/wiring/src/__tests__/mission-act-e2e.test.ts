// Task 2.5c: the mission Act path, composed from the real pieces (composeLoopMissions, the binding,
// the grant gate on a real hook registry, the goal store, the action ledger, the mission tools)
// with fakes only at the edges: a fake sandbox box that runs `sh -c` in a temp directory, and no
// network. Enforcers pinned here: composeLoopMissions (tools, gate, ports), createMissionActBinding
// (gate first, late bind, onGoalEnded), createMissionSessionResolver (unresolved_session),
// and the missionAsk seam being set on the unattended gate only (source census at the bottom).

import { exec as execCb, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SandboxConfig } from '@ethosagent/config';
import { type AgentLoop, DefaultHookRegistry } from '@ethosagent/core';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import { SQLiteMissionStore } from '@ethosagent/mission-store';
import { FsStorage } from '@ethosagent/storage-fs';
import type {
  BeforeToolCallPayload,
  ExecChunk,
  ExecutionPosture,
  Goal,
  Logger,
  PersonalityConfig,
  Tool,
  ToolContext,
} from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { composeLoopMissions } from '../compose-loop-missions';
import type { MissionsRuntime } from '../compose-missions';
import { DisposerStack } from '../disposer-stack';
import { createLazyInitiativeStore, type LazyInitiativeStore } from '../initiatives';
import { createMissionActBinding } from '../mission-act-binding';
import { openScope } from './mission-act-rig';

let home: string;
let dataDir: string;
let repo: string;
let bare: string;
let lazy: LazyInitiativeStore;
let goals: SQLiteGoalStore;
const stacks: DisposerStack[] = [];

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ethos-mission-e2e-'));
  dataDir = join(home, '.ethos');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    join(dataDir, 'constitution.yaml'),
    'missions:\n  enabled: true\n  maxLevel: 4\n  allowYolo: true\n  maxUsdPerDay: 20\n',
  );
  lazy = createLazyInitiativeStore({ storage: new FsStorage(), dataDir });
  goals = new SQLiteGoalStore(join(dataDir, 'goals.db'));
  repo = join(home, 'work');
  bare = join(home, 'granted.git');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), 'a');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'branch', 'feat/x');
  execFileSync('git', ['init', '-q', '--bare', bare]);
});
afterEach(async () => {
  for (const s of stacks.splice(0)) await s.dispose();
  lazy.close();
  goals.close();
  rmSync(home, { recursive: true, force: true });
});

const silent = { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger;
const endsOn = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
const charter = (id: string, level = 1): string =>
  [
    `id: ${id}`,
    `title: Mission ${id}`,
    'personality: engineer',
    'outcome: Ship the thing people use',
    `level: ${level}`,
    'mode: standard',
    'versions:',
    '  - id: v0',
    '    done_when: it works',
    'initiatives: [scan]',
    `grant: { git: { remote: ${bare} }, spend: { usd_per_day: 10 } }`,
    'workspace: { provider: e2b }',
    `stop: { ends_on: ${endsOn} }`,
    '',
  ].join('\n');

/** A box that runs `sh -c` on the host in a temp directory: the worktree for a goal key, else `cwd`. */
const fakeBox = {
  capabilities: { stdin: false },
  async exec(_key: string, cmd: string, opts: { cwd?: string }) {
    const result = await new Promise<{ code: number; out: string; err: string }>((resolve) => {
      // `/workspace/repo` is the box's repo (MISSION_REPO_DIR): here the temp work dir.
      const cwd = opts.cwd === undefined || opts.cwd === '/workspace/repo' ? repo : opts.cwd;
      execCb(cmd, { cwd, env: GIT_ENV, shell: '/bin/sh' }, (e, out, err) =>
        resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, out, err }),
      );
    });
    async function* chunks(): AsyncIterable<ExecChunk> {
      if (result.out) yield { stream: 'stdout', data: result.out };
      if (result.err) yield { stream: 'stderr', data: result.err };
      yield { stream: 'exit', code: result.code };
    }
    return { chunks: chunks() };
  },
};

interface Rig {
  rt: MissionsRuntime;
  hooks: DefaultHookRegistry;
  tools: Map<string, Tool>;
  sessions: Map<string, string>;
  binding: ReturnType<typeof createMissionActBinding>;
  gate(sessionKey: string, toolName: string, args: unknown): Promise<unknown>;
}

function rig(opts: { inBox?: boolean } = {}): Rig {
  const stack = new DisposerStack();
  stacks.push(stack);
  const hooks = new DefaultHookRegistry();
  const sessions = new Map<string, string>();
  const tools = new Map<string, Tool>();
  const binding = createMissionActBinding({
    sandbox: { managerFor: () => fakeBox as never },
    hooks,
    resolveGapMs: 1,
    hostGit: { stateDir: dataDir, verifyRoot: join(dirname(dataDir), 'cache', 'mission-verify') },
  });
  // What `registerAcpJobRunners` returns for the mission deps in `buildAgentLoop`.
  binding.setCodingAgents(['claude']);
  const posture: ExecutionPosture = {
    backend: opts.inBox === false ? 'local' : 'sandbox',
    sandboxProvider: 'e2b',
  } as ExecutionPosture;
  const rt = composeLoopMissions(
    {
      storage: new FsStorage(),
      dataDir,
      log: silent,
      personalities: { get: (id) => (id === 'engineer' ? { id } : undefined) },
      goalStore: goals,
      disposers: stack,
    },
    {
      loop: { hooks } as unknown as AgentLoop,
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
            const key = sessions.get(id);
            return key === undefined ? null : ({ key } as never);
          },
        },
        personalities: {
          get: (id) =>
            id === 'engineer' ? ({ id, name: 'Engineer' } as PersonalityConfig) : undefined,
        },
        executionPostureFor: () => posture,
        executionSandbox: { provider: 'e2b' } as SandboxConfig,
        jobs: undefined,
        startGoal: async () => {},
      },
    },
  );
  return {
    rt,
    hooks,
    tools,
    sessions,
    binding,
    gate: async (sessionKey, toolName, args) => {
      sessions.set(`sid-${sessionKey}`, sessionKey);
      const payload: BeforeToolCallPayload = {
        sessionId: `sid-${sessionKey}`,
        toolCallId: `c-${Math.random()}`,
        toolName,
        args,
      };
      return hooks.fireModifying('before_tool_call', payload);
    },
  };
}

function seedThink(): void {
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
    bodyMd: '# Brief\n\n## Options\n\n- Add a streak counter\n- Send a weekly recap\n',
    recommendedOption: 'Add a streak counter',
    partial: false,
  });
  // The exploration waits for a decision (Gate 2): only then may the bridge decide it.
  lazy.store.transitionExploration(e.id, 'exploring', 'test');
  lazy.store.transitionExploration(e.id, 'briefed', 'test');
}

async function activate(r: Rig, id = 'm1', level = 1) {
  const res = await r.rt.save({ yaml: charter(id, level), actor: { id: 'cli' } });
  if (!res.ok) throw new Error(`save failed: ${res.code} ${res.message}`);
  await r.rt.transition(id, { state: 'active', expectedCharterSha256: res.charterSha256 }, 'cli');
  openScope(dataDir, id, 'it works');
}

const toolCtx = (sessionKey: string): ToolContext =>
  ({
    sessionId: `sid-${sessionKey}`,
    sessionKey,
    platform: 'cli',
    workingDir: repo,
    personalityId: 'engineer',
    currentTurn: 1,
    messageCount: 1,
    abortSignal: new AbortController().signal,
    emit: () => {},
    resultBudgetChars: 10_000,
  }) as unknown as ToolContext;

/** Ticks an L1 mission once so its brief is adopted into a goal; returns that goal. */
async function adoptedGoal(r: Rig): Promise<Goal> {
  seedThink();
  await activate(r);
  const tick = await r.rt.tick();
  expect(tick.result?.missions[0]?.outcome).toBe('acted');
  const [goal] = goals.list();
  if (goal === undefined) throw new Error('the tick created no goal');
  return goal;
}

describe('mission Act path, end to end', () => {
  it('(a) an L1 tick adopts an in-grant brief into a backlog item and a mission goal', async () => {
    const r = rig();
    const goal = await adoptedGoal(r);
    expect(goal).toMatchObject({
      origin: 'mission:m1',
      personalityId: 'engineer',
      title: 'Add a streak counter',
    });
    expect(goal.sourceSession).toMatch(/^backlog:/);
    const { view } = await r.rt.open();
    expect(view.listBacklog('m1').find((i) => i.goalId === goal.id)).toMatchObject({
      state: 'in_goal',
      missionId: 'm1',
    });
    // The attempt engine is derived from the item: a native item runs on the loop.
    expect(await r.rt.act.runnerFor(goal.id)).toEqual({ kind: 'native' });
    // A second tick makes no second goal.
    await r.rt.tick();
    expect(goals.list()).toHaveLength(1);
  });

  it('(a2) runnerFor answers a goal only when its own origin is mission:<the item mission>', async () => {
    const r = rig();
    const goal = await adoptedGoal(r);
    for (const origin of ['web', 'mission:other']) {
      const spy = vi.spyOn(goals, 'get').mockReturnValue({ ...goal, origin });
      expect(await r.rt.act.runnerFor(goal.id)).toBeNull();
      spy.mockRestore();
    }
    expect(await r.rt.act.runnerFor(goal.id)).toEqual({ kind: 'native' });
  });

  // A version's verify item never codes (mission-verify-goal.test.ts pins the attempt): runnerFor answers
  // `verify` for it whatever coding agent the charter names, and isVerifyGoal (the goal runner's
  // `verifyOnly`) names it and no other goal.
  it('(a3) a version verify item runs on the verify runner; isVerifyGoal names only it', async () => {
    const r = rig();
    const goal = await adoptedGoal(r);
    expect(r.rt.act.isVerifyGoal(goal.id)).toBe(false);
    const vv = goals.create({
      userId: 'u',
      personalityId: 'engineer',
      origin: 'mission:m1',
      title: 'Verify v0 on main',
      goalText: 'verify',
    });
    const raw = new SQLiteMissionStore(join(dataDir, 'missions.db'));
    try {
      raw.insertBacklogItem({
        id: 'vv-v0-000000000000',
        missionId: 'm1',
        versionId: 'v0',
        sourceKind: 'plan',
        title: 'Verify v0 on main',
        bodyMd: 'Verification only',
        kind: 'code',
        rank: 99,
      });
      raw.setBacklogState('vv-v0-000000000000', 'in_goal', undefined, vv.id);
    } finally {
      raw.close();
    }
    expect(await r.rt.act.runnerFor(vv.id)).toEqual({ kind: 'verify' });
    expect(r.rt.act.isVerifyGoal(vv.id)).toBe(true);
    expect(r.binding.verifyOnly(vv)).toBe(true);
    expect(r.binding.verifyOnly(goal)).toBe(false);
  });

  it('(b) a goal turn calling terminal `git push <url>` is refused use_mission_tool, one tool_blocked', async () => {
    const r = rig();
    const goal = await adoptedGoal(r);
    const out = await r.gate(`goal:${goal.id}:1`, 'terminal', {
      command: 'git push https://github.com/x/y',
    });
    expect(out).toEqual({ error: 'out of mission grant: use_mission_tool' });
    const { view } = await r.rt.open();
    expect(view.listEvents('m1').filter((e) => e.kind === 'tool_blocked')).toHaveLength(1);
    // A non-mission session is not touched by the gate.
    expect(
      await r.gate('web:chat1', 'terminal', { command: 'git push https://github.com/x/y' }),
    ).toEqual({});
  });

  it('(c) git_push to the granted bare repo records the action, then it is done', async () => {
    const r = rig();
    const goal = await adoptedGoal(r);
    const push = r.tools.get('git_push');
    expect(push).toBeDefined();
    const result = await push?.execute(
      { remote: bare, branch: 'feat/x' },
      toolCtx(`goal:${goal.id}:1`),
    );
    expect(result).toMatchObject({ ok: true });
    expect(git(bare, '--git-dir', bare, 'rev-parse', 'refs/heads/feat/x')).toMatch(
      /^[0-9a-f]{40}$/,
    );
    const { view } = await r.rt.open();
    expect(view.listActions('m1')).toMatchObject([
      { toolName: 'git_push', actionClass: 'git_push', state: 'done', goalId: goal.id },
    ]);
  });

  it('(c3) ledger.undo on a git_merge row reaches the git_merge undo port and moves main back', async () => {
    const r = rig();
    await adoptedGoal(r);
    const from = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'push', '-q', bare, `${from}:refs/heads/main`);
    git(repo, 'checkout', '-q', 'feat/x');
    writeFileSync(join(repo, 'b.txt'), 'b');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'feat');
    const to = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'push', '-q', bare, `${to}:refs/heads/main`);
    const out = await r.rt.act.ledger.run(
      {
        missionId: 'm1',
        actor: 'mission:m1',
        toolName: 'git_merge',
        class: 'git_merge',
        target: `git:${bare}`,
        reversible: true,
        undoRecipe: { remote: bare, branch: 'main', from, to },
        idempotencyKey: 'm1:-:git_merge:c3',
      },
      async () => ({ result: { remote: bare, from, to } }),
    );
    expect(out.status).toBe('ran');
    const undone = await r.rt.undoAction(out.action.id, 'cli');
    expect(undone).toMatchObject({ ok: true });
    expect(git(bare, '--git-dir', bare, 'rev-parse', 'refs/heads/main')).toBe(from);
  });

  it('(c2) git_push to a remote that is not the granted one is refused by the gate', async () => {
    const r = rig();
    const goal = await adoptedGoal(r);
    const out = await r.gate(`goal:${goal.id}:1`, 'git_push', {
      remote: join(home, 'other.git'),
      branch: 'feat/x',
    });
    expect(out).toMatchObject({ error: expect.stringContaining('out of mission grant') });
  });

  it('(d) pr_open answers no_github_credential and writes no ledger row', async () => {
    const r = rig();
    const goal = await adoptedGoal(r);
    const result = await r.tools
      .get('pr_open')
      ?.execute(
        { repo: 'acme/app', head: 'feat/x', base: 'main', title: 't', body: 'b' },
        toolCtx(`goal:${goal.id}:1`),
      );
    expect(result).toMatchObject({ ok: false, error: 'no_github_credential' });
    const { view } = await r.rt.open();
    expect(view.listActions('m1')).toEqual([]);
  });

  it('(e) an L1 mission with a local posture is refused at activate and paused at the tick', async () => {
    const local = rig({ inBox: false });
    const saved = await local.rt.save({ yaml: charter('m1'), actor: { id: 'cli' } });
    if (!saved.ok) throw new Error(`save failed: ${saved.code}`);
    await expect(
      local.rt.transition(
        'm1',
        { state: 'active', expectedCharterSha256: saved.charterSha256 },
        'cli',
      ),
    ).rejects.toThrow(/posture_local/);
    expect((await local.rt.open()).view.getMission('m1')?.state).toBe('draft');

    // Active while the box is right; a composition whose personality now runs on the host pauses it.
    const r = rig();
    await r.rt.transition(
      'm1',
      { state: 'active', expectedCharterSha256: saved.charterSha256 },
      'cli',
    );
    const host = rig({ inBox: false });
    const tick = await host.rt.tick();
    expect(tick.result?.missions[0]).toMatchObject({
      id: 'm1',
      outcome: 'paused_charter',
      code: 'posture_local',
    });
    expect((await host.rt.open()).view.getMission('m1')?.state).toBe('paused');
  });

  it('(f) a goal session whose origin names a mission but resolves to none is refused unresolved_session', async () => {
    const r = rig();
    seedThink();
    await activate(r);
    const orphan = goals.create({
      userId: 'owner',
      personalityId: 'engineer',
      origin: 'mission:m1',
      title: 'orphan',
      goalText: 'no backlog link',
    });
    const out = await r.gate(`goal:${orphan.id}:1`, 'read_file', { path: 'a.txt' });
    expect(out).toEqual({ error: 'out of mission grant: unresolved_session' });
  });

  it('(f2) every session a mission goal creates resolves to its mission', async () => {
    const r = rig();
    const goal = await adoptedGoal(r);
    for (const n of [1, 2, 3]) {
      expect(await r.rt.act.missionOfKey(`goal:${goal.id}:${n}`)).toBe('m1');
    }
    expect(await r.rt.act.missionOfKey('mission:m1:report')).toBe('m1');
    expect(await r.rt.act.missionOfKey('web:chat')).toBeNull();
  });

  it('(g) missionAsk is set only by the unattended gate of the mission loop', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (['node_modules', 'dist', '__tests__', '.git', '.claude'].includes(e.name)) continue;
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) {
          if (/\bmissionAsk\s*[:,]/.test(readFileSync(p, 'utf8')))
            hits.push(p.slice(root.length + 1));
        }
      }
    };
    for (const group of ['extensions', 'packages', 'apps']) walk(join(root, group));
    // Definitions and forwarding seams, plus the ONE call site that binds it (the gateway's system loop).
    expect(hits.filter((h) => h.startsWith('apps/'))).toEqual([
      'apps/ethos/src/commands/gateway.ts',
      'apps/ethos/src/unattended-approval-gate.ts',
    ]);
  });

  it('(h) onGoalEnded settles the backlog item of a mission goal and ignores any other goal', async () => {
    const r = rig();
    const goal = await adoptedGoal(r);
    r.binding.onGoalEnded(goal, 'completed', null);
    const { view } = await r.rt.open();
    expect(view.listBacklog('m1').find((i) => i.goalId === goal.id)).toMatchObject({
      state: 'done',
    });
    const other = goals.create({
      userId: 'u',
      personalityId: 'engineer',
      origin: 'web',
      title: 'plain',
      goalText: 'x',
    });
    expect(() => r.binding.onGoalEnded(other, 'completed', null)).not.toThrow();
  });
});
