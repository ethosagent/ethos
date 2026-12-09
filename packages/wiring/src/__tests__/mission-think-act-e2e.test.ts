// P5, the acceptance test of the Think to Act path. An activated mission on an EMPTY bare repo goes,
// tick by tick through the REAL composeLoopMissions / composeMissions / compose-missions-think wiring,
// from "nothing happens" to "the version is achieved and the next one is locked":
//   1 v0 locked by the activation   2 plan items written and adopted   3 a goal and its hold
//   4 verified on the committed sha  5 pushed and merged BY THE TICK through the real git_merge gate
//   6 v0 achieved   7 v1 pre-mortem and lock.
// Fakes only at the edges: the LLM (a scripted loop), the box (`gitRig`) and the CheckSandbox.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ReviewGoalStore } from '@ethosagent/goal-store/review';
import { canonicalJson, sha256Hex } from '@ethosagent/goal-verifier';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type {
  AgentEvent,
  ExecutionPosture,
  Goal,
  MissionEvent,
  VerifierSpec,
} from '@ethosagent/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  composeLoopGoalVerification,
  type LoopGoalVerificationInput,
} from '../goal-verification-loop';
import { baseConfig, IMG, llm, logger, runnerStub } from './goal-verification-fixtures';
import { type ActRig, actRig, charterYaml } from './mission-act-rig';
import { git, gitRig, installHook } from './mission-git-rig';
import { fakeCheckSandbox } from './mission-verify-fixtures';

const IN_BOX = { backend: 'sandbox', sandboxProvider: 'e2b' } as ExecutionPosture;
const SPEC: VerifierSpec = {
  version: 1,
  checks: [
    {
      id: 'c1',
      kind: 'command',
      description: 'the feature file is there',
      run: 'cat b.txt',
      stdout: { op: 'contains', value: 'feature' },
    },
  ],
  rubric: [],
  threshold: 0.8,
};
// The note is a commit on refs/notes/ci: it needs an author AND a committer. The host git env has no
// user config, and a host whose hostname has no domain (a CI runner) cannot auto-detect one.
const CI_HOOK =
  'export GIT_AUTHOR_NAME=ci GIT_AUTHOR_EMAIL=ci@example.com GIT_COMMITTER_NAME=ci GIT_COMMITTER_EMAIL=ci@example.com\n' +
  'while read old new ref; do\n' +
  '  git notes --ref=ci add -f -m "green" "$new"\n' +
  'done';

const PREMORTEM = {
  risks: [{ id: 'r1', text: 'the old version breaks', checkIds: ['c1'] }],
  checks: [{ id: 'c1', text: 'the first version still works' }],
};

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** The scripted model: a plan for whichever version is asked about, a pre-mortem on request. Every prompt is kept. */
function scriptedLoop() {
  const prompts: string[] = [];
  const reply = (json: unknown): AgentEvent[] => [
    { type: 'text_delta', text: `\`\`\`json\n${JSON.stringify(json)}\n\`\`\`` },
    { type: 'usage', inputTokens: 10, outputTokens: 10, estimatedCostUsd: 0.01 },
    { type: 'done', text: '', turnCount: 1 },
  ];
  const loop = {
    run: (text: string) => {
      prompts.push(text);
      const events = text.includes('pre-mortem step')
        ? reply(PREMORTEM)
        : reply({
            items: [
              {
                title: text.includes('"version":"v1"') ? 'Payments form' : 'Sign-up form',
                bodyMd: 'Add b.txt that says feature',
                check: 'cat b.txt prints feature',
                kind: 'code',
                covers: text.includes('"version":"v1"') ? ['c1'] : [],
              },
            ],
          });
      return (async function* () {
        yield* events;
      })();
    },
  };
  return { loop, prompts };
}

async function world(mode: 'yolo' | 'standard') {
  const g = gitRig({ bareMain: false }); // an EMPTY granted repo: no default branch yet
  cleanups.push(() => g.dispose());
  installHook(g.bare, 'post-receive', CI_HOOK);
  const manager = await g.boxes.managerFor();
  const script = scriptedLoop();
  const r: ActRig = actRig({
    posture: IN_BOX,
    sandbox: { managerFor: () => manager as never },
    loop: script.loop,
  });
  cleanups.push(() => r.dispose());
  const yaml = charterYaml('m1', {
    level: 2,
    mode,
    // The built-in engine: its goals work in the box repo (`seedGoalWorkspace`), which is the path
    // that verifies a commit on the host. An ACP coder works in its own box and is not seeded here.
    codingAgent: 'ethos',
    later: [{ id: 'v1', done_when: 'payments work' }],
    grant: `{ git: { remote: ${g.bare} }, spend: { usd_per_day: 10 } }`,
  });
  const saved = await r.rt.save({ yaml, actor: { id: 'cli' } });
  if (!saved.ok) throw new Error(`save failed: ${saved.code} ${saved.message}`);
  // The owner's activation: this is the ONLY thing that signs v0 (no `openScope` here).
  await r.rt.transition(
    'm1',
    { state: 'active', expectedCharterSha256: saved.charterSha256 },
    'cli',
  );
  const events = (kind: string): MissionEvent[] =>
    r
      .rawStore()
      .listEvents('m1')
      .filter((e) => e.kind === kind);
  const payload = (e: MissionEvent | undefined) => JSON.parse(e?.payloadJson ?? '{}');
  return { g, r, script, events, payload };
}

type World = Awaited<ReturnType<typeof world>>;

/**
 * The goal runner's part, in-process: lock the creator's checks, commit in the box, verify, finish. `itemId`
 * picks the goal (its `backlog:<item>` source session; absent: the only goal); `branch` and `file` are the
 * coder's commit.
 */
async function runTheGoal(
  w: World,
  o: { itemId?: string; branch: string; file: string } = { branch: 'feat/x', file: 'b.txt' },
) {
  const { r, g } = w;
  const goal = (r.goals.list() as Goal[]).find(
    (x) => o.itemId === undefined || x.sourceSession === `backlog:${o.itemId}`,
  );
  if (goal === undefined) throw new Error('the tick created no goal');
  const store = new ReviewGoalStore(`${r.dataDir}/goals.db`);
  cleanups.push(() => store.close());
  const { sandbox } = fakeCheckSandbox();
  const v = await composeLoopGoalVerification({
    wiringCtx: {
      dataDir: r.dataDir,
      storage: new InMemoryStorage(),
      workingDir: '/work',
      log: logger,
    },
    config: baseConfig({ goals: { verifier: { mode: 'optional', image: IMG } } }),
    deps: {
      llm: llm('main'),
      usageMeter: { meter: (p: unknown) => p },
      llmForConfig: async (c: { provider: string; model: string }) =>
        llm(`${c.provider}/${c.model}`),
      toolsResult: { executionPostureFor: () => IN_BOX },
      infra: { personalities: { get: () => undefined }, missionAct: r.binding },
    },
    goalStore: store,
    activePerson: { id: 'engineer' },
    secrets: { resolve: async () => undefined },
    runner: () => runnerStub,
    sandbox,
  } as unknown as LoopGoalVerificationInput);
  const verifier = v.forRunner.verifier;
  if (verifier === undefined) throw new Error('no verifier composed');
  const fresh = (): Goal => {
    const got = store.get(goal.id);
    if (got === null) throw new Error('goal gone');
    return got;
  };
  store.saveDraft({
    goalId: goal.id,
    spec: SPEC,
    draftSha256: sha256Hex(canonicalJson(SPEC)),
    draftedBy: 'creator',
    notes: null,
  });
  store.updateStatus(goal.id, 'running');
  expect(await verifier.autoLock(fresh())).toBe(true);
  await verifier.captureBaseline(fresh());
  // The coder's work: a feature branch with one commit, in the box.
  git(g.boxRepo, 'checkout', '-q', '-b', o.branch);
  writeFileSync(join(g.boxRepo, o.file), 'feature');
  git(g.boxRepo, 'add', '.');
  git(g.boxRepo, 'commit', '-q', '-m', 'feature');
  const sha = git(g.boxRepo, 'rev-parse', 'HEAD');
  const result = await verifier.verify({
    goal: fresh(),
    attemptN: 1,
    output: 'done',
    signal: new AbortController().signal,
  });
  expect(result).toMatchObject({ decision: 'converged', level: 'verified', verifiedSha: sha });
  // What `GoalRunner` records on a converged result, then the end-of-goal hook.
  store.updateStatus(goal.id, 'completed', { verificationLevel: 'verified', verifiedSha: sha });
  r.binding.onGoalEnded(fresh(), 'completed', 'verified');
  return { goal, sha };
}

describe('the Think to Act path, end to end (YOLO, level 2, empty bare repo)', () => {
  it('goes from an activated mission to an achieved version and the next one locked', async () => {
    const w = await world('yolo');
    const { r, g } = w;

    // Tick 1: v0 locked by the activation, planned, adopted, and its goal started under a hold.
    const first = await r.rt.tick();
    expect(first.result?.missions[0]?.outcome).toBe('acted');
    const locked = w.events('version_locked')[0];
    expect(locked?.actor).toBe('mission:auto');
    expect(w.payload(locked)).toMatchObject({ version_id: 'v0', by: 'activation' });
    expect(w.script.prompts).toHaveLength(1); // v0 needs no pre-mortem: one plan turn
    const store = r.rawStore();
    const [item, verifyItem] = [...store.listBacklog('m1')].sort((a, b) => a.rank - b.rank);
    expect(item).toMatchObject({
      sourceKind: 'plan',
      versionId: 'v0',
      state: 'in_goal',
      kind: 'code',
    });
    // The plan ends on the version's verify item (plan C1): adopted, waiting for the build item.
    expect(verifyItem).toMatchObject({ title: 'Verify v0 on main', state: 'adopted' });
    expect(verifyItem?.id.startsWith('vv-v0-')).toBe(true);
    expect(w.events('decision').some((e) => e.actor === 'mission:auto')).toBe(true);
    expect(r.started).toHaveLength(1);
    const holds = store.listReservations('m1').map((h) => h.id);
    expect(holds.some((id) => id.startsWith('think-m1-plan-v0-'))).toBe(true);
    expect(holds.some((id) => id.startsWith('goalhold:'))).toBe(true);

    // The goal runs outside the tick: verified at the commit the coder made.
    const { sha, goal } = await runTheGoal(w, {
      itemId: item?.id ?? '',
      branch: 'feat/x',
      file: 'b.txt',
    });
    const stateOf = (id: string | undefined) =>
      store.listBacklog('m1').find((i) => i.id === id)?.state;
    expect(stateOf(item?.id)).toBe('done');

    // A3: the goal's end lands it with NO tick (`onGoalEnded(completed)` → `MissionsRuntime.landNow`): the
    // branch is pushed and merged through the real git_merge gate.
    await vi.waitFor(() => expect(git(g.bare, 'rev-parse', 'refs/heads/main')).toBe(sha), {
      timeout: 10_000,
      interval: 50,
    });
    expect(git(g.bare, 'rev-parse', `refs/heads/mission/${goal.id}`)).toBe(sha);
    expect(store.getVersion('m1', 'v0')?.state).not.toBe('achieved');

    // Tick 2: the build item landed, so the verify item starts on the integrated main, with one attempt.
    await vi.waitFor(
      async () => {
        await r.rt.tick();
        expect(stateOf(verifyItem?.id)).toBe('in_goal');
      },
      { timeout: 10_000, interval: 50 },
    );
    const verifyGoal = (r.goals.list() as Goal[]).find(
      (x) => x.sourceSession === `backlog:${verifyItem?.id}`,
    );
    expect(verifyGoal?.maxAttempts).toBe(1);
    expect(verifyGoal?.goalText).toContain('verification only');
    expect(store.getVersion('m1', 'v0')?.state).not.toBe('achieved');

    // The verify goal checks the integrated head (its commit sits on the build item's) and lands too. Each
    // goal has its own box (`goal:<id>`); the rig maps every key to one dir, so the new box starts empty.
    rmSync(g.boxRepo, { recursive: true, force: true });
    mkdirSync(g.boxRepo, { recursive: true });
    const verified = await runTheGoal(w, {
      itemId: verifyItem?.id ?? '',
      branch: 'verify/v0',
      file: 'verify.txt',
    });
    expect(stateOf(verifyItem?.id)).toBe('done');
    await vi.waitFor(() => expect(git(g.bare, 'rev-parse', 'refs/heads/main')).toBe(verified.sha), {
      timeout: 10_000,
      interval: 50,
    });

    // Tick 3: nothing left to land; it achieves v0.
    const second = await vi.waitFor(
      async () => {
        const t = await r.rt.tick();
        expect(t.result?.missions[0]?.outcome).toBe('acted');
        return t;
      },
      { timeout: 10_000, interval: 50 },
    );
    expect(second.result?.missions[0]?.outcome).toBe('acted');
    const classes = store
      .listActions('m1')
      .filter((a) => a.state === 'done')
      .map((a) => a.actionClass);
    expect(classes.indexOf('git_push')).toBeGreaterThanOrEqual(0);
    expect(classes.indexOf('git_push')).toBeLessThan(classes.indexOf('git_merge'));
    expect(store.getVersion('m1', 'v0')?.state).toBe('achieved');
    expect(w.events('version_achieved')).toHaveLength(1);

    // Tick 3: v1 gets its pre-mortem and is locked (YOLO), then planned.
    const third = await r.rt.tick();
    expect(third.result?.missions[0]?.outcome).toBe('acted');
    // Locked, planned and adopted in the one tick, so its first goal has already started.
    expect(store.getVersion('m1', 'v1')?.state).toBe('in_progress');
    const lockedV1 = w.events('version_locked').find((e) => w.payload(e).version_id === 'v1');
    expect(lockedV1?.actor).toBe('mission:auto');
    expect(w.payload(lockedV1).by).not.toBe('activation');
    expect(w.script.prompts.some((p) => p.includes('pre-mortem step'))).toBe(true);
    expect(store.listBacklog('m1').some((i) => i.versionId === 'v1')).toBe(true);
    // Real git end to end: two goals, each ~1.1s autoLock + ~0.5s baseline + ~1.5s verify, plus two
    // ~0.8s landings, so ~8s alone (the same at 9bfb4faa3, before the landing wait) and ~2x under the
    // full gate's parallel workers. The 15s default sat on that edge; 45s is ~5x the solo time.
  }, 45_000);
});

describe('the Think to Act path in standard mode', () => {
  it('v0 is locked by the owner activation (cli) with zero questions, and the plan is adopted as the mission', async () => {
    const w = await world('standard');
    await w.r.rt.tick();
    const locked = w.events('version_locked')[0];
    expect(locked?.actor).toBe('cli');
    expect(w.payload(locked)).toMatchObject({ version_id: 'v0', by: 'activation' });
    expect(await w.r.rt.openQuestions('m1')).toEqual([]);
    const items = [...w.r.rawStore().listBacklog('m1')].sort((a, b) => a.rank - b.rank);
    // The build item and the version's verify item (plan C1), which waits for it.
    expect(items).toHaveLength(2);
    // An in-grant, in-budget item of the locked version is adopted as the mission itself (D4), not as
    // `mission:auto`: standard mode never writes a YOLO decision.
    expect(items[0]?.state).toBe('in_goal');
    expect(items[1]?.state).toBe('adopted');
    expect(w.events('decision').some((e) => e.actor === 'mission:auto')).toBe(false);
    expect(w.r.started).toHaveLength(1);
  });
});
