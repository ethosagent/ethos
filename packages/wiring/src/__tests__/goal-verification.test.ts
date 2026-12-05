import { join } from 'node:path';
import { ethosDir, readRawConfig } from '@ethosagent/config';
import { buildLockPayload, canonicalJson, sha256Hex } from '@ethosagent/goal-verifier';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import { describe, expect, it, vi } from 'vitest';
import {
  createGoalVerification,
  type GoalVerificationInput,
  lockedLiveGoal,
} from '../goal-verification';
import {
  baseConfig,
  IMG,
  input,
  LISTING,
  llmFor,
  lock,
  logs,
  metered,
  mkGoal,
  SPEC,
  sandbox,
  store,
  useGoalVerificationFixtures,
} from './goal-verification-fixtures';

// createGoalVerification, task D4: the kill switch and the judge panel. Each test names the guarantee it pins; the
// header of goal-verification.ts maps every guarantee to its test. Shared setup: goal-verification-fixtures.ts.
useGoalVerificationFixtures();

describe('mode and the kill switch', () => {
  it('mode off returns null', async () => {
    const v = await createGoalVerification(
      input({ config: baseConfig({ goals: { verifier: { mode: 'off', image: IMG } } }) }),
    );
    expect(v).toBeNull();
    expect(
      await createGoalVerification(input({ config: baseConfig({ goals: undefined }) })),
    ).toBeNull();
  });

  it('mode off with a non-terminal locked goal composes a finish-only verifier', async () => {
    const g = mkGoal();
    store.saveDraft({
      goalId: g.id,
      spec: SPEC,
      draftSha256: 'd'.repeat(64),
      draftedBy: 'creator',
      notes: null,
    });
    store.updateStatus(g.id, 'running');
    lock(g.id, 'running');
    const v = await createGoalVerification(
      input({ config: baseConfig({ goals: { verifier: { mode: 'off' } } }) }),
    );
    expect(v).not.toBeNull();
    expect(v?.finishOnly).toBe(true);
    expect(v?.mode).toBe('off');
    // The finish-only verifier never parks a new goal for approval, it only verifies locked ones.
    expect(v?.verifier.needsApproval(g)).toMatchObject({ outcome: 'skip' });
  });

  it('mode off with only terminal locked goals builds nothing', async () => {
    const g = mkGoal();
    store.saveDraft({
      goalId: g.id,
      spec: SPEC,
      draftSha256: 'd'.repeat(64),
      draftedBy: 'creator',
      notes: null,
    });
    store.updateStatus(g.id, 'running');
    lock(g.id, 'running');
    store.updateStatus(g.id, 'completed');
    const v = await createGoalVerification(
      input({ config: baseConfig({ goals: { verifier: { mode: 'off' } } }) }),
    );
    expect(v).toBeNull();
  });

  it('no image degrades: it composes with an unavailable sandbox and warns with the key to set', async () => {
    const v = await createGoalVerification(
      input({
        sandbox: undefined,
        config: baseConfig({ goals: { verifier: { mode: 'required' } } }),
      }),
    );
    expect(v?.mode).toBe('required');
    expect(await v?.dockerAvailable()).toBe(false);
    expect(logs.join('\n')).toContain('goals.verifier.image');
  });

  it('finish-only: a NEW goal is not parked, and verify still runs for the locked goal', async () => {
    const locked = mkGoal('x'); // the text `lock()` hashes
    store.saveDraft({
      goalId: locked.id,
      spec: SPEC,
      draftSha256: sha256Hex(canonicalJson(SPEC)),
      draftedBy: 'creator',
      notes: null,
    });
    store.updateStatus(locked.id, 'running');
    lock(locked.id, 'running');
    const run = vi.fn(async () => ({
      exitCode: 0,
      stdout: 'ok',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      setupFailed: false,
      setupCause: null,
      junit: null,
      junitCause: null,
      durationMs: 1,
    }));
    const v = await createGoalVerification(
      input({
        sandbox: { ...sandbox, run } as unknown as GoalVerificationInput['sandbox'],
        config: baseConfig({ goals: { verifier: { mode: 'off' } } }),
      }),
    );
    if (!v) throw new Error('composed nothing');

    // A new goal with a drafted spec: in optional mode this would park for approval.
    const fresh = mkGoal('another');
    store.saveDraft({
      goalId: fresh.id,
      spec: SPEC,
      draftSha256: 'e'.repeat(64),
      draftedBy: 'agent',
      notes: null,
    });
    expect(v.verifier.needsApproval(fresh)).toMatchObject({ outcome: 'skip' });

    await v.verifier.captureBaseline(locked);
    const verdict = await v.verifier.verify({
      goal: locked,
      attemptN: 1,
      output: 'done',
      signal: new AbortController().signal,
    });
    expect(run).toHaveBeenCalled();
    expect(verdict.decision).toBe('converged');
  });

  it('mode off composes a finish-only verifier while a goal is awaiting approval, so it can still be rejected', async () => {
    const g = mkGoal();
    store.saveDraft({
      goalId: g.id,
      spec: SPEC,
      draftSha256: 'd'.repeat(64),
      draftedBy: 'agent',
      notes: null,
    });
    store.updateStatus(g.id, 'awaiting_approval');
    const v = await createGoalVerification(
      input({ config: baseConfig({ goals: { verifier: { mode: 'off' } } }) }),
    );
    expect(v?.finishOnly).toBe(true);
    const rejected = await v?.review.rejectDraft({
      goalId: g.id,
      reason: 'no',
      runUnverified: false,
      actor: 'u',
      via: 'cli',
    });
    expect(rejected?.id).toBe(g.id);
  });

  it('mode off with no locked and no awaiting goal still builds nothing', async () => {
    mkGoal();
    expect(
      await createGoalVerification(
        input({ config: baseConfig({ goals: { verifier: { mode: 'off' } } }) }),
      ),
    ).toBeNull();
  });

  it('image without digest is a config error (the parser refuses a tag-only image)', async () => {
    const s = new InMemoryStorage();
    await s.mkdir(ethosDir());
    await s.write(
      join(ethosDir(), 'config.yaml'),
      'provider: anthropic\nmodel: m\napiKey: sk\ngoals.verifier.mode: optional\ngoals.verifier.image: node:22\n',
    );
    await expect(readRawConfig(s)).rejects.toThrow(/sha256/);
  });
});

describe('the judge panel', () => {
  it('judge pick fixed from config aliases', async () => {
    const v = await createGoalVerification(
      input({
        config: baseConfig({
          goals: { verifier: { mode: 'optional', image: IMG, judge: { models: ['sib', 'gpt'] } } },
        }),
      }),
    );
    // `sib` is claude (the worker's family) and is skipped; `gpt` is the first cross-family alias.
    expect(v?.judgeSlots.map((s) => [s.role, s.alias, s.family])).toEqual([
      ['cross', 'gpt', 'openai'],
      ['same', 'worker', 'anthropic'],
    ]);
    expect(llmFor).toHaveBeenCalledTimes(1);
    expect(llmFor).toHaveBeenCalledWith('gpt');
  });

  it('the judge pick is the FIRST cross-family alias in the configured order', async () => {
    const v = await createGoalVerification(
      input({
        config: baseConfig({
          goals: {
            verifier: { mode: 'optional', image: IMG, judge: { models: ['sib', 'gpt', 'gem'] } },
          },
        }),
      }),
    );
    // `gem` is cross-family too but listed after `gpt`: reversing the order would pick it.
    expect(v?.judgeSlots.find((s) => s.role === 'cross')?.alias).toBe('gpt');
    expect(llmFor).toHaveBeenCalledTimes(1);
    expect(llmFor).toHaveBeenCalledWith('gpt');
  });

  it('both judge slots are metered as goal_judge (the cross judge and the worker)', async () => {
    const v = await createGoalVerification(
      input({
        config: baseConfig({
          goals: { verifier: { mode: 'optional', image: IMG, judge: { models: ['gpt'] } } },
        }),
      }),
    );
    expect(v?.judgeSlots.map((s) => s.role).sort()).toEqual(['cross', 'same']);
    const kinds = metered.map(([, kind]) => kind);
    expect(kinds).toEqual(['goal_judge', 'goal_judge']);
    expect(metered.map(([p]) => (p as { name: string }).name).sort()).toEqual(['gpt', 'main']);
  });

  it('single provider + sameFamily review -> panel has no J1', async () => {
    const v = await createGoalVerification(
      input({
        config: baseConfig({
          goals: { verifier: { mode: 'optional', image: IMG, judge: { models: ['sib'] } } },
        }),
      }),
    );
    expect(v?.judgeSlots.some((s) => s.role === 'cross')).toBe(false);
    expect(llmFor).not.toHaveBeenCalled();
    expect(logs.join('\n')).toMatch(/no cross-family judge \(all_same_family\)/);
  });

  it('an alias the registry lacks is warned about and skipped, not guessed', async () => {
    await createGoalVerification(
      input({
        config: baseConfig({
          goals: {
            verifier: { mode: 'optional', image: IMG, judge: { models: ['ghost', 'gpt'] } },
          },
        }),
      }),
    );
    expect(logs.join('\n')).toMatch(/"ghost", which is not in the model registry/);
    expect(llmFor).toHaveBeenCalledWith('gpt');
  });

  it('an unknown worker family warns with the key to set', async () => {
    await createGoalVerification(
      input({
        workerModelFamilies: () => new Set(['unknown']),
        unknownWorkerAliases: () => ['mine'],
        primaryWorkerFamily: () => 'unknown',
        config: baseConfig({
          goals: { verifier: { mode: 'optional', image: IMG, judge: { models: ['gpt'] } } },
        }),
      }),
    );
    expect(logs.join('\n')).toMatch(/mine is unknown.*goals\.verifier\.families\.<alias>/);
  });

  it('panelWarnings carries every warning that is logged, for any worker alias (deep, declared, listed)', async () => {
    const v = await createGoalVerification(
      input({
        // The default personality is fine; the LISTED one declares an alias of unknown family.
        workerModelFamilies: () => new Set(['anthropic']),
        unknownWorkerAliases: (id) => (id === 'coder' ? ['deep-x'] : []),
        primaryWorkerFamily: () => 'anthropic',
        config: baseConfig({
          goals: {
            verifier: {
              mode: 'optional',
              image: IMG,
              personalities: ['coder'],
              judge: { models: ['ghost'] },
            },
          },
        }),
      }),
    );
    expect(v?.panelWarnings.map((w) => w.code)).toEqual([
      'worker_unknown',
      'judge_model_missing',
      'single_provider_review',
    ]);
    expect(v?.panelWarnings[0]?.message).toMatch(/deep-x is unknown.*goals\.verifier\.families/);
    // The log is the same list, so the status page cannot disagree with it.
    for (const w of v?.panelWarnings ?? []) expect(logs.join('\n')).toContain(w.message);
  });

  // F4 X2: with `sameFamily: allow` the warning code is the allow one (and `review` keeps its own).
  it('sameFamily allow with no cross-family judge warns single_provider_allow, not _review', async () => {
    const v = await createGoalVerification(
      input({
        workerModelFamilies: () => new Set(['anthropic']),
        config: baseConfig({
          goals: {
            verifier: {
              mode: 'optional',
              image: IMG,
              judge: { models: ['ghost'], sameFamily: 'allow' },
            },
          },
        }),
      }),
    );
    expect(v?.panelWarnings.map((w) => w.code)).toEqual([
      'judge_model_missing',
      'single_provider_allow',
    ]);
    expect(v?.panelWarnings[1]?.message).toMatch(/verified_host/);
  });

  it('panelWarnings is empty when a cross-family judge is found and every family is known', async () => {
    const v = await createGoalVerification(
      input({
        workerModelFamilies: () => new Set(['anthropic']),
        config: baseConfig({
          goals: { verifier: { mode: 'optional', image: IMG, judge: { models: ['gpt'] } } },
        }),
      }),
    );
    expect(v?.panelWarnings).toEqual([]);
  });

  it('the panel is built from the union of the default and the listed personalities', async () => {
    const seen: string[] = [];
    await createGoalVerification(
      input({
        workerModelFamilies: (id) => {
          seen.push(id);
          return new Set(id === 'coder' ? ['openai'] : ['anthropic']);
        },
        config: baseConfig({
          goals: {
            verifier: {
              mode: 'optional',
              image: IMG,
              personalities: ['coder'],
              judge: { models: ['gpt'] },
            },
          },
        }),
      }),
    );
    expect(seen.sort()).toEqual(['coder', 'p']);
    // gpt is openai = a worker family of `coder`, so no cross judge.
    expect(llmFor).not.toHaveBeenCalled();
  });
});

describe('lockedLiveGoal', () => {
  const lockWithImage = (
    goalId: string,
    image: string,
    status: 'running' | 'awaiting_approval',
  ) => {
    const built = buildLockPayload({
      goalId,
      goalTextSha256: sha256Hex('x'),
      spec: SPEC,
      lockedFiles: [],
      baseline: { gitHead: null, manifestSha256: sha256Hex(LISTING) },
      sandbox: { image, imagesByDriver: {} },
      judge: { panel: [] },
    });
    store.lockChecks(
      {
        goalId,
        payload: built.payload,
        payloadSha256: built.sha256,
        approvedBy: 'u',
        approvedVia: 'creator',
        tier: 'T0',
      },
      { requireStatus: status },
    );
  };

  it('lockedLiveGoal prefers running work over a parked goal approved earlier', () => {
    const parked = mkGoal('parked');
    store.updateStatus(parked.id, 'awaiting_approval');
    lockWithImage(parked.id, `a@sha256:${'a'.repeat(64)}`, 'awaiting_approval');
    store.updateStatus(parked.id, 'needs_review');
    const running = mkGoal('running');
    store.updateStatus(running.id, 'running');
    lockWithImage(running.id, `r@sha256:${'e'.repeat(64)}`, 'running');
    const picked = lockedLiveGoal(store);
    expect(picked?.id).toBe(running.id);
    expect(store.getLock(picked?.id ?? '')?.payload.sandbox.image).toBe(
      `r@sha256:${'e'.repeat(64)}`,
    );
  });
});
