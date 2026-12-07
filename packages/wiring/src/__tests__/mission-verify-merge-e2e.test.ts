// G-MSN-VERIFY end to end: a mission goal on a contained sandbox posture goes through the REAL
// `composeLoopGoalVerification` (createGoalVerification, withMissionWorkspace, the real verifier,
// review service and evidence store), is verified on a host checkout of the exact commit it
// committed in its box, and a sibling goal's `git_merge` lands that commit on a real bare repo.
// Fakes only at the edges: the CheckSandbox (sh -c in a copy of the verify dir), the box (the rig of
// mission-git-rig.ts) and the LLM (the spec has no rubric, so no judge is ever asked).
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type { GoalVerifierPort } from '@ethosagent/goal-runner';
import { ReviewGoalStore } from '@ethosagent/goal-store/review';
import {
  type CheckRunResult,
  type CheckSandbox,
  canonicalJson,
  compareListings,
  type ManifestEntry,
  serializeListing,
  sha256Hex,
} from '@ethosagent/goal-verifier';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type { ExecutionPosture, Goal, Tool, VerifierSpec } from '@ethosagent/types';
import { afterEach, describe, expect, it } from 'vitest';
import {
  composeLoopGoalVerification,
  type LoopGoalVerificationInput,
} from '../goal-verification-loop';
import { baseConfig, IMG, llm, logger, runnerStub } from './goal-verification-fixtures';
import { type ActRig, activate, actRig, charterYaml, seedBrief, toolCtx } from './mission-act-rig';
import { GIT_ENV, git, gitRig, installHook } from './mission-git-rig';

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
const CI_HOOK =
  'while read old new ref; do\n' +
  '  GIT_COMMITTER_NAME=ci GIT_COMMITTER_EMAIL=ci@example.com git notes --ref=ci add -f -m "$CI_NOTE" "$new"\n' +
  'done';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const walk = (root: string): ManifestEntry[] => {
  const out: ManifestEntry[] = [];
  const visit = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === '.git') continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) visit(p);
      else {
        const content = readFileSync(p);
        out.push({
          path: relative(root, p),
          type: 'f',
          mode: '644',
          size: String(content.length),
          digest: sha256Hex(content.toString('utf8')),
        });
      }
    }
  };
  visit(root);
  return out;
};

/** A CheckSandbox that runs `plan.run` with sh in a temp copy of the workspace it was handed. */
function fakeSandbox(hooks: { onRun?: () => void } = {}) {
  const ranIn: string[] = [];
  const sandbox: CheckSandbox = {
    isAvailable: async () => true,
    manifest: async (ws) => {
      const listing = serializeListing(walk(ws));
      let gitHead: string | null = null;
      try {
        gitHead = execFileSync('git', ['-C', ws, 'rev-parse', 'HEAD'], {
          encoding: 'utf8',
          env: GIT_ENV,
        }).trim();
      } catch {
        gitHead = null;
      }
      return { sha256: sha256Hex(listing), gitHead, listing };
    },
    diff: async ({ workspaceHostPath, baselineManifest }) => {
      const changed = compareListings(baselineManifest, serializeListing(walk(workspaceHostPath)));
      const changedPaths = changed.map((c) => c.path);
      return { text: changedPaths.join('\n'), changedPaths, truncated: false };
    },
    readFiles: async (ws, paths) =>
      paths.map((path) =>
        existsSync(join(ws, path))
          ? { path, content: readFileSync(join(ws, path), 'utf8') }
          : { path, error: 'missing' },
      ),
    run: async (plan): Promise<CheckRunResult> => {
      ranIn.push(plan.workspace.hostPath);
      const copy = mkdtempSync(join(tmpdir(), 'ethos-verify-copy-'));
      try {
        cpSync(plan.workspace.hostPath, copy, { recursive: true });
        hooks.onRun?.();
        let stdout = '';
        let exitCode = 0;
        try {
          stdout = execFileSync('sh', ['-c', plan.run], { cwd: copy, encoding: 'utf8' });
        } catch (e) {
          exitCode = (e as { status?: number }).status ?? 1;
        }
        return {
          exitCode,
          timedOut: false,
          setupFailed: false,
          setupCause: null,
          stdout,
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          junit: null,
          junitCause: null,
          durationMs: 1,
          attestation: null,
        };
      } finally {
        rmSync(copy, { recursive: true, force: true });
      }
    },
  };
  return { sandbox, ranIn };
}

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
  const { sandbox, ranIn } = fakeSandbox({ onRun: () => o.onRun?.(g.boxRepo) });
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
  const push = () => call('git_push', a, { remote: g.bare, branch: 'feat/x' });
  const merge = () => call('git_merge', b, { remote: g.bare, branch: 'feat/x' });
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
    verify,
    push,
    merge,
    box,
    verifyDir,
  };
}

describe('a mission goal is verified on the commit it stamps, and that commit merges (G-MSN-VERIFY)', () => {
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
