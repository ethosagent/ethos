// G-MSN-VERIFY end to end: a mission goal on a contained sandbox posture goes through the REAL
// `composeLoopGoalVerification` (createGoalVerification, withMissionWorkspace, the real verifier,
// review service and evidence store), is verified on a host checkout of the exact commit it
// committed in its box, and a sibling goal's `git_merge` lands that commit on a real bare repo.
// Fakes only at the edges: the CheckSandbox (sh -c in a copy of the verify dir), the box (the rig of
// mission-git-rig.ts) and the LLM (the spec has no rubric, so no judge is ever asked).
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { DefaultHookRegistry } from '@ethosagent/core';
import { GoalRunner, type GoalVerifierPort } from '@ethosagent/goal-runner';
import { ReviewGoalStore } from '@ethosagent/goal-store/review';
import { canonicalJson, sha256Hex } from '@ethosagent/goal-verifier';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type { ExecutionPosture, Goal, Tool, VerifierSpec } from '@ethosagent/types';
import { afterEach, describe, expect, it } from 'vitest';
import {
  composeLoopGoalVerification,
  type LoopGoalVerificationInput,
} from '../goal-verification-loop';
import { baseConfig, IMG, llm, logger, runnerStub } from './goal-verification-fixtures';
import { type ActRig, activate, actRig, charterYaml, seedBrief, toolCtx } from './mission-act-rig';
import { git, gitRig, installHook } from './mission-git-rig';
import { fakeCheckSandbox } from './mission-verify-fixtures';

const IN_BOX = { backend: 'sandbox', sandboxProvider: 'e2b' } as ExecutionPosture;
const REFUSED_BOX = {
  backend: 'sandbox',
  sandboxProvider: 'e2b',
  sandboxRefused: { reason: 'credentials-missing' },
} as unknown as ExecutionPosture;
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
// A note commit needs author AND committer; the host env has no git config, a CI hostname no domain.
const CI_HOOK =
  'export GIT_AUTHOR_NAME=ci GIT_AUTHOR_EMAIL=ci@example.com GIT_COMMITTER_NAME=ci GIT_COMMITTER_EMAIL=ci@example.com\n' +
  'while read old new ref; do\n  git notes --ref=ci add -f -m "$CI_NOTE" "$new"\ndone';

/** The mission's host staging repo, as the rig's binding derives it (`mission-act-binding.ts` stagingDirOf). */
const stagingOf = (r: ActRig): string => join(r.dataDir, 'missions', 'm1', 'push-staging.git');

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function world(
  o: {
    posture?: ExecutionPosture;
    ci?: 'green' | 'red' | null;
    onRun?: (box: string) => void;
    /** A granted remote with no `main` (default: it has one). */
    emptyRemote?: boolean;
  } = {},
) {
  const g = gitRig({ bareMain: o.emptyRemote !== true });
  cleanups.push(() => g.dispose());
  const mainSha = o.emptyRemote === true ? '' : git(g.bare, 'rev-parse', 'refs/heads/main');
  // The box starts UNSEEDED (H2): nothing is cloned here. `lockAndBaseline` runs first, as the
  // runner does, and the binding's `materialize` must seed `/workspace/repo` before it reads it.
  if (o.ci !== null)
    installHook(g.bare, 'post-receive', CI_HOOK.replace('$CI_NOTE', o.ci ?? 'green'));

  const manager = await g.boxes.managerFor();
  const r: ActRig = actRig({
    posture: o.posture ?? IN_BOX,
    sandbox: { managerFor: () => manager as never },
  });
  cleanups.push(() => r.dispose());
  seedBrief(r.lazy);
  await activate(
    r,
    'm1',
    charterYaml('m1', {
      think: true,
      level: 2,
      grant: `{ git: { remote: ${g.bare} }, spend: { usd_per_day: 10 } }`,
    }),
  );
  await r.rt.tick();
  const [a] = r.goals.list() as Goal[];
  if (a === undefined) throw new Error('the tick created no goal');
  const rawItem = r.rawStore().findBacklogByGoalId(a.id);
  if (rawItem === null) throw new Error('no backlog link');

  // The sibling goal that merges: a second goal of the same mission with its own backlog link.
  const b = r.goals.create({
    userId: 'u',
    personalityId: 'engineer',
    origin: 'mission:m1',
    title: 'merge it',
    goalText: 'merge the verified branch',
  });
  r.rawStore().insertBacklogItem({
    id: 'bk-merge',
    missionId: 'm1',
    sourceKind: rawItem.sourceKind,
    title: 'merge it',
    bodyMd: 'merge',
    kind: 'code',
    rank: 99,
  });
  r.rawStore().setBacklogState('bk-merge', rawItem.state, undefined, b.id);

  const store = new ReviewGoalStore(`${r.dataDir}/goals.db`);
  cleanups.push(() => store.close());
  const { sandbox, ranIn } = fakeCheckSandbox({ onRun: () => o.onRun?.(g.boxRepo) });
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
      toolsResult: { executionPostureFor: () => o.posture ?? IN_BOX },
      infra: { personalities: { get: () => undefined }, missionAct: r.binding },
    },
    goalStore: store,
    activePerson: { id: 'engineer' },
    secrets: { resolve: async () => undefined },
    runner: () => runnerStub,
    sandbox,
  } as unknown as LoopGoalVerificationInput);
  const verifier: GoalVerifierPort | undefined = v.forRunner.verifier;
  if (verifier === undefined) throw new Error('no verifier composed');

  const box = (...args: string[]) => git(g.boxRepo, ...args);
  const goalA = (): Goal => {
    const got = store.get(a.id);
    if (got === null) throw new Error('goal gone');
    return got;
  };
  /** The runner's steps up to attempt 1: lock the creator's checks, capture the baseline. */
  const lockAndBaseline = async () => {
    store.saveDraft({
      goalId: a.id,
      spec: SPEC,
      draftSha256: sha256Hex(canonicalJson(SPEC)),
      draftedBy: 'creator',
      notes: null,
    });
    store.updateStatus(a.id, 'running');
    expect(await verifier.autoLock(goalA())).toBe(true);
    await verifier.captureBaseline(goalA());
  };
  /** The coder's work: a feature branch with one commit. */
  const commitFeature = () => {
    box('checkout', '-q', '-b', 'feat/x');
    writeFileSync(join(g.boxRepo, 'b.txt'), 'feature');
    box('add', '.');
    box('commit', '-q', '-m', 'feature');
    return box('rev-parse', 'HEAD');
  };
  const verify = async () => {
    const result = await verifier.verify({
      goal: goalA(),
      attemptN: 1,
      output: 'done',
      signal: new AbortController().signal,
    });
    // What `GoalRunner` records on a converged result (`verifiedStamp`, extensions/goal-runner).
    if (result.decision === 'converged') {
      store.updateStatus(a.id, 'completed', {
        verificationLevel: result.level ?? 'unverified',
        ...(result.level === 'verified' && result.verifiedSha
          ? { verifiedSha: result.verifiedSha }
          : {}),
      });
    }
    return result;
  };
  const call = async (name: string, goal: Goal, args: unknown) => {
    const sessionKey = `goal:${goal.id}:1`;
    r.sessions.set(`sid-${goal.id}`, sessionKey);
    const tool = r.tools.get(name) as Tool;
    return tool.execute(args, toolCtx({ sessionKey, sessionId: `sid-${goal.id}` }));
  };
  const push = (branch = 'feat/x') => call('git_push', a, { remote: g.bare, branch });
  const merge = (branch = 'feat/x') => call('git_merge', b, { remote: g.bare, branch });
  /** The coder's work on the branch the seed put the box on (no checkout): one commit. */
  const commitHere = () => {
    writeFileSync(join(g.boxRepo, 'b.txt'), 'feature');
    box('add', '.');
    box('commit', '-q', '-m', 'feature');
    return box('rev-parse', 'HEAD');
  };
  /**
   * Attempt 1's checks run and the verdict is `review`; a decider accepts it as the review service
   * does: `GoalRunner.finishReview` (the one status writer) then the review row. `sha` false: the
   * attempt recorded no commit.
   */
  const reviewAndAccept = async (actor: string, o: { recordSha?: boolean } = {}) => {
    const result = await verifier.verify({
      goal: goalA(),
      attemptN: 1,
      output: 'done',
      signal: new AbortController().signal,
    });
    store.updateStatus(a.id, 'needs_review');
    store.saveAttempt({
      goalId: a.id,
      n: 1,
      sessionKey: `goal:${a.id}:1`,
      outputMd: 'done',
      artifacts: null,
      verdict: null,
      strategyUsed: 'first',
      costUsd: null,
      traceId: null,
      startedAt: 1,
      completedAt: 2,
    });
    store.appendEvent(a.id, 'verify_done', {
      attemptN: 1,
      decision: 'review',
      ...(o.recordSha === false ? {} : { sha: result.checkedSha }),
    });
    const runner = new GoalRunner({
      store,
      hooks: new DefaultHookRegistry(),
      verifier,
      runAttempt: async function* () {},
    });
    expect(runner.finishReview(a.id, { kind: 'accept', note: '', actor })).toBe('completed');
    store.recordReviewDecision(
      a.id,
      1,
      { kind: 'accept', note: '', decidedBy: actor, via: 'web' },
      { kind: 'accept' },
    );
    return store.get(a.id);
  };
  const verifyDir = join(r.verifyRoot, 'm1', a.id);
  return {
    g,
    r,
    mainSha,
    a,
    b,
    ranIn,
    lockAndBaseline,
    commitFeature,
    commitHere,
    reviewAndAccept,
    verify,
    push,
    merge,
    call,
    box,
    verifyDir,
  };
}

describe('a mission goal is verified on the commit it stamps, and that commit merges (G-MSN-VERIFY)', {
  timeout: 60_000, // real git: the default 15s is too tight under full-suite load
}, () => {
  it('starts from an unseeded box: autoLock seeds it, the checkout is outside the state dir', async () => {
    const w = await world();
    expect(existsSync(join(w.g.boxRepo, '.git'))).toBe(false);
    await w.lockAndBaseline();
    expect(git(w.g.boxRepo, 'rev-parse', 'HEAD')).toBe(w.mainSha);
    expect(relative(w.r.dataDir, w.verifyDir).startsWith('..')).toBe(true);
  });

  it('an empty remote: the seed commits a README.md, so autoLock and the baseline both pass', async () => {
    const w = await world({ emptyRemote: true });
    // `captureBaseline` (extensions/goal-verifier/src/baseline.ts) refuses an empty tree; the seed's
    // first commit therefore holds a placeholder README.md (seedGoalWorkspace).
    await w.lockAndBaseline();
    expect(git(w.g.boxRepo, 'log', '-1', '--format=%s')).toBe('mission m1: start');
    expect(git(w.g.boxRepo, 'ls-tree', '-r', '--name-only', 'HEAD')).toBe('README.md');
  });

  it('verifies at the committed sha on a host checkout, then a sibling goal merges it', async () => {
    const w = await world();
    await w.lockAndBaseline();
    const sha = w.commitFeature();
    const result = await w.verify();
    expect(result).toMatchObject({ decision: 'converged', level: 'verified', verifiedSha: sha });
    expect(w.ranIn).toEqual([w.verifyDir]);
    expect(git(w.verifyDir, 'rev-parse', 'HEAD')).toBe(sha);
    expect(readFileSync(join(w.verifyDir, 'b.txt'), 'utf8')).toBe('feature');

    expect(await w.push()).toMatchObject({ ok: true });
    expect(git(w.g.bare, 'notes', '--ref=ci', 'show', sha)).toBe('green');
    expect(await w.merge()).toMatchObject({ ok: true });
    expect(git(w.g.bare, 'rev-parse', 'refs/heads/main')).toBe(sha);
  });

  it('a box commit on the seeded mission/<goalId> branch (no checkout) is found and lands on main', async () => {
    const w = await world();
    await w.lockAndBaseline();
    const branch = `mission/${w.a.id}`;
    const sha = w.commitHere();
    expect(git(w.g.boxRepo, 'symbolic-ref', '--short', 'HEAD')).toBe(branch);
    expect(await w.verify()).toMatchObject({ decision: 'converged', verifiedSha: sha });
    expect(await w.push(branch)).toMatchObject({ ok: true });
    expect(await w.merge(branch)).toMatchObject({ ok: true });
    expect(git(w.g.bare, 'rev-parse', 'refs/heads/main')).toBe(sha);
  });

  it('a person accepting the review of the attempt checked at the commit lands it', async () => {
    const w = await world();
    await w.lockAndBaseline();
    const branch = `mission/${w.a.id}`;
    const sha = w.commitHere();
    expect(await w.reviewAndAccept('alice')).toMatchObject({
      verificationLevel: 'human',
      verifiedSha: sha,
    });
    expect(await w.push(branch)).toMatchObject({ ok: true });
    expect(await w.merge(branch)).toMatchObject({ ok: true });
    expect(git(w.g.bare, 'rev-parse', 'refs/heads/main')).toBe(sha);
  });

  // Live failure: goal 1 accepted, its box gone, the lander said no_branch. Real git and gates; no box exec.
  it('an accepted goal lands from host staging with its box destroyed: main is the accepted sha', async () => {
    const w = await world();
    await w.lockAndBaseline();
    const branch = `mission/${w.a.id}`;
    const sha = w.commitHere();
    expect(await w.reviewAndAccept('alice')).toMatchObject({
      verificationLevel: 'human',
      verifiedSha: sha,
    });
    git(stagingOf(w.r), 'cat-file', '-e', `${sha}^{commit}`); // verification staged the commit
    rmSync(w.g.boxRepo, { recursive: true, force: true });
    rmSync(w.g.boxGitDir, { recursive: true, force: true });
    const boxCalls = w.g.boxCalls.length;
    const args = { remote: w.g.bare, branch, sha };
    expect(await w.call('git_push', w.a, args)).toMatchObject({ ok: true });
    expect(await w.call('git_merge', w.b, args)).toMatchObject({ ok: true });
    expect(git(w.g.bare, 'rev-parse', 'refs/heads/main')).toBe(sha);
    expect(git(w.g.bare, 'rev-parse', `refs/heads/${branch}`)).toBe(sha);
    expect(w.g.boxCalls.length).toBe(boxCalls); // nothing ran in the box
    // A sha the verifier never checked is refused by the same gate, even though it is in staging.
    expect(
      await w.call('git_push', w.a, { ...args, branch: 'mission/other', sha: 'f'.repeat(40) }),
    ).toMatchObject({
      ok: false,
    });
  });

  it.each([
    ['the mission itself accepts (mission:auto)', 'mission:auto', undefined],
    ['the attempt recorded no commit', 'alice', false],
  ])('%s: nothing is stamped and the merge is refused', async (_n, actor, recordSha) => {
    const w = await world();
    await w.lockAndBaseline();
    const branch = `mission/${w.a.id}`;
    w.commitHere();
    const after = await w.reviewAndAccept(actor, recordSha === false ? { recordSha } : {});
    expect(after).toMatchObject({ verificationLevel: 'human' });
    expect(after?.verifiedSha ?? null).toBeNull();
    expect(await w.push(branch)).toMatchObject({ ok: true });
    expect(await w.merge(branch)).toMatchObject({
      ok: false,
      error: expect.stringContaining('not_verified'),
    });
    expect(git(w.g.bare, 'rev-parse', 'refs/heads/main')).toBe(w.mainSha);
  });

  it('an uncommitted tree is a retry flagged workspace_not_committed, and nothing merges', async () => {
    const w = await world();
    await w.lockAndBaseline();
    const sha = w.commitFeature();
    writeFileSync(join(w.g.boxRepo, 'wip.txt'), 'not committed');
    const result = await w.verify();
    expect(result).toMatchObject({ decision: 'retry', flags: ['workspace_not_committed'] });
    expect(result).not.toHaveProperty('verifiedSha');
    expect(w.ranIn).toEqual([]);
    expect(w.r.goals.get(w.a.id)?.verifiedSha ?? null).toBeNull();
    expect(await w.push()).toMatchObject({ ok: true });
    expect(await w.merge()).toMatchObject({
      ok: false,
      error: expect.stringContaining('not_verified'),
    });
    expect(git(w.g.bare, 'rev-parse', 'refs/heads/main')).toBe(w.mainSha);
    expect(git(w.g.bare, 'rev-parse', 'refs/heads/feat/x')).toBe(sha);
  });

  it('a HEAD that advances during the checks stamps the old sha, and the new head is refused', async () => {
    let advanced = '';
    const w = await world({
      onRun: (box) => {
        writeFileSync(join(box, 'c.txt'), 'later');
        git(box, 'add', '.');
        git(box, 'commit', '-q', '-m', 'later');
        advanced = git(box, 'rev-parse', 'HEAD');
      },
    });
    await w.lockAndBaseline();
    const sha = w.commitFeature();
    expect(await w.verify()).toMatchObject({ decision: 'converged', verifiedSha: sha });
    expect(advanced).not.toBe('');
    expect(advanced).not.toBe(sha);
    expect(await w.push()).toMatchObject({ ok: true });
    expect(git(w.g.bare, 'rev-parse', 'refs/heads/feat/x')).toBe(advanced);
    expect(await w.merge()).toMatchObject({
      ok: false,
      error: expect.stringContaining('not_verified'),
    });
    expect(git(w.g.bare, 'rev-parse', 'refs/heads/main')).toBe(w.mainSha);
  });

  it.each([
    ['red', 'red' as const],
    ['no note', null],
  ])('CI %s refuses the merge, main unchanged', async (_name, ci) => {
    const w = await world({ ci });
    await w.lockAndBaseline();
    const sha = w.commitFeature();
    expect(await w.verify()).toMatchObject({ verifiedSha: sha });
    expect(await w.push()).toMatchObject({ ok: true });
    expect(await w.merge()).toMatchObject({
      ok: false,
      error: expect.stringContaining('ci_not_green'),
    });
    expect(git(w.g.bare, 'rev-parse', 'refs/heads/main')).toBe(w.mainSha);
  });

  it('verify, merge, undo: the undone commit is no longer verified, so merging it again is refused (L3)', async () => {
    const w = await world();
    await w.lockAndBaseline();
    const sha = w.commitFeature();
    expect(await w.verify()).toMatchObject({ verifiedSha: sha });
    expect(await w.push()).toMatchObject({ ok: true });
    expect(await w.merge()).toMatchObject({ ok: true });
    const row = w.r
      .rawStore()
      .listActions('m1')
      .find((a) => a.actionClass === 'git_merge');
    expect(await w.r.rt.undoAction(row?.id ?? '', 'cli')).toMatchObject({ ok: true });
    expect(git(w.g.bare, 'rev-parse', 'refs/heads/main')).toBe(w.mainSha);
    expect(await w.merge()).toMatchObject({
      ok: false,
      error: expect.stringContaining('not_verified'),
    });
    expect(git(w.g.bare, 'rev-parse', 'refs/heads/main')).toBe(w.mainSha);
  });

  it('a merge whose undo FAILED (undo_failed) is not verified either: merging it again is refused', async () => {
    const w = await world();
    await w.lockAndBaseline();
    const sha = w.commitFeature();
    expect(await w.verify()).toMatchObject({ verifiedSha: sha });
    expect(await w.push()).toMatchObject({ ok: true });
    expect(await w.merge()).toMatchObject({ ok: true });
    // Someone rewinds main by hand, so the undo's compare-and-swap fails and the row is `undo_failed`.
    git(w.g.bare, 'update-ref', 'refs/heads/main', w.mainSha);
    const row = w.r
      .rawStore()
      .listActions('m1')
      .find((a) => a.actionClass === 'git_merge');
    expect(await w.r.rt.undoAction(row?.id ?? '', 'cli')).toMatchObject({ ok: false });
    expect(
      w.r
        .rawStore()
        .listActions('m1')
        .find((a) => a.actionClass === 'git_merge')?.state,
    ).toBe('undo_failed');
    expect(await w.merge()).toMatchObject({
      ok: false,
      error: expect.stringContaining('not_verified'),
    });
    expect(git(w.g.bare, 'rev-parse', 'refs/heads/main')).toBe(w.mainSha);
  });

  it('a goal whose exec is not contained is verified_host, stamps nothing and cannot merge', async () => {
    const w = await world({ posture: REFUSED_BOX });
    await w.lockAndBaseline();
    w.commitFeature();
    const result = await w.verify();
    expect(result).toMatchObject({ decision: 'converged', level: 'verified_host' });
    expect(result).not.toHaveProperty('verifiedSha');
    expect(await w.push()).toMatchObject({ ok: true });
    expect(await w.merge()).toMatchObject({
      ok: false,
      error: expect.stringContaining('not_verified'),
    });
    expect(git(w.g.bare, 'rev-parse', 'refs/heads/main')).toBe(w.mainSha);
  });
});
