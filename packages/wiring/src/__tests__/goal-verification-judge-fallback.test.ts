import { describe, expect, it } from 'vitest';
import { createGoalVerification } from '../goal-verification';
import {
  baseConfig,
  IMG,
  input,
  llmFor,
  llmForProvider,
  logs,
  metered,
  useGoalVerificationFixtures,
} from './goal-verification-fixtures';

// D7 fallback (task GAPS-2 / I3): with `goals.verifier.judge.models` empty the cross judge is the first
// `providers.<n>` entry whose default model is of another family. Pinned here; the guarantee is listed in
// the header of goal-verification.ts. Shared setup: goal-verification-fixtures.ts.
useGoalVerificationFixtures();

const providers = (...models: Array<[string, string, string]>) =>
  models.map(([id, provider, model]) => ({ id, provider, apiKey: 'k', model }));
const verifier = (judge: { models?: string[]; sameFamily?: 'review' | 'allow' } = {}) => ({
  mode: 'optional' as const,
  image: IMG,
  judge,
});

describe('judge fallback to providers.<n>', () => {
  it('no judge.models: the first providers entry of another family is the cross judge', async () => {
    const v = await createGoalVerification(
      input({
        config: baseConfig({
          providers: providers(
            ['anth', 'anthropic', 'claude-sonnet-5'],
            ['oai', 'openai', 'gpt-4o'],
            ['goog', 'gemini', 'gemini-3-pro'],
          ),
          goals: { verifier: verifier() },
        }),
      }),
    );
    expect(v?.judgeSlots.map((s) => [s.role, s.alias, s.family])).toEqual([
      ['cross', 'provider:oai', 'openai'],
      ['same', 'worker', 'anthropic'],
    ]);
    expect(llmForProvider).toHaveBeenCalledTimes(1);
    expect(llmForProvider).toHaveBeenCalledWith('oai');
    expect(llmFor).not.toHaveBeenCalled();
  });

  it('explicit judge.models wins and providers are not consulted', async () => {
    const v = await createGoalVerification(
      input({
        config: baseConfig({
          providers: providers(
            ['anth', 'anthropic', 'claude-sonnet-5'],
            ['goog', 'gemini', 'gemini-3-pro'],
          ),
          goals: { verifier: verifier({ models: ['gpt'] }) },
        }),
      }),
    );
    expect(v?.judgeSlots.find((s) => s.role === 'cross')?.alias).toBe('gpt');
    expect(llmFor).toHaveBeenCalledWith('gpt');
    expect(llmForProvider).not.toHaveBeenCalled();
  });

  it('an explicit judge.models that resolves to nothing does not fall back', async () => {
    const v = await createGoalVerification(
      input({
        config: baseConfig({
          providers: providers(
            ['anth', 'anthropic', 'claude-sonnet-5'],
            ['oai', 'openai', 'gpt-4o'],
          ),
          goals: { verifier: verifier({ models: ['ghost'] }) },
        }),
      }),
    );
    expect(v?.judgeSlots.some((s) => s.role === 'cross')).toBe(false);
    expect(v?.panelWarnings.map((w) => w.code)).toContain('judge_model_missing');
    expect(llmForProvider).not.toHaveBeenCalled();
  });

  it('no provider of another family: the warning names judge.models and providers', async () => {
    const v = await createGoalVerification(
      input({
        config: baseConfig({
          providers: providers(
            ['anth', 'anthropic', 'claude-sonnet-5'],
            ['anth2', 'anthropic', 'claude-opus-5'],
          ),
          goals: { verifier: verifier() },
        }),
      }),
    );
    expect(v?.judgeSlots.some((s) => s.role === 'cross')).toBe(false);
    const w = v?.panelWarnings.find((x) => x.code === 'single_provider_review');
    expect(w?.message).toMatch(/goals\.verifier\.judge\.models/);
    expect(w?.message).toMatch(/providers entry/);
    expect(logs.join('\n')).toContain(w?.message ?? 'missing');
    expect(llmForProvider).not.toHaveBeenCalled();
  });

  it('sameFamily allow: a fallback that finds no other family still warns, so the level drop is explained', async () => {
    const v = await createGoalVerification(
      input({
        config: baseConfig({
          providers: providers(
            ['anth', 'anthropic', 'claude-sonnet-5'],
            ['anth2', 'anthropic', 'claude-opus-5'],
          ),
          goals: { verifier: verifier({ sameFamily: 'allow' }) },
        }),
      }),
    );
    expect(v?.judgeSlots.some((s) => s.role === 'cross')).toBe(false);
    const w = v?.panelWarnings.find((x) => x.code === 'single_provider_allow');
    expect(w?.message).toMatch(/providers entry/);
    expect(w?.message).toMatch(/verified_host/);
    expect(logs.join('\n')).toContain(w?.message ?? 'missing');
  });

  it('worker_unknown still blocks the fallback', async () => {
    const v = await createGoalVerification(
      input({
        workerModelFamilies: () => new Set(['unknown']),
        unknownWorkerAliases: () => ['mine'],
        primaryWorkerFamily: () => 'unknown',
        config: baseConfig({
          providers: providers(['oai', 'openai', 'gpt-4o']),
          goals: { verifier: verifier() },
        }),
      }),
    );
    expect(v?.judgeSlots.some((s) => s.role === 'cross')).toBe(false);
    expect(v?.panelWarnings.map((w) => w.code)).toContain('worker_unknown');
    expect(llmForProvider).not.toHaveBeenCalled();
  });

  it('the fallback judge is metered as goal_judge', async () => {
    await createGoalVerification(
      input({
        config: baseConfig({
          providers: providers(
            ['anth', 'anthropic', 'claude-sonnet-5'],
            ['oai', 'openai', 'gpt-4o'],
          ),
          goals: { verifier: verifier() },
        }),
      }),
    );
    expect(metered.map(([, kind]) => kind)).toEqual(['goal_judge', 'goal_judge']);
    expect(metered.map(([p]) => (p as { name: string }).name).sort()).toEqual([
      'main',
      'provider:oai',
    ]);
  });
});

// `judgeCanVote` is the predicate behind `goal_propose_checks` keeping the rubric and the mission preflight
// `judge_model` check. The same-family slot is always in `judgeSlots`, but under `review` it never votes alone.
describe('judgeCanVote', () => {
  const anthOnly = providers(['anth', 'anthropic', 'claude-sonnet-5']);

  it('no cross judge and sameFamily review: false although the same slot is listed', async () => {
    const v = await createGoalVerification(
      input({ config: baseConfig({ providers: anthOnly, goals: { verifier: verifier() } }) }),
    );
    expect(v?.judgeSlots.length).toBeGreaterThan(0);
    expect(v?.judgeCanVote).toBe(false);
  });

  it('no cross judge and sameFamily allow: true', async () => {
    const v = await createGoalVerification(
      input({
        config: baseConfig({
          providers: anthOnly,
          goals: { verifier: verifier({ sameFamily: 'allow' }) },
        }),
      }),
    );
    expect(v?.judgeCanVote).toBe(true);
  });

  it('a cross judge exists: true', async () => {
    const v = await createGoalVerification(
      input({
        config: baseConfig({
          providers: providers(
            ['anth', 'anthropic', 'claude-sonnet-5'],
            ['oai', 'openai', 'gpt-4o'],
          ),
          goals: { verifier: verifier() },
        }),
      }),
    );
    expect(v?.judgeCanVote).toBe(true);
  });
});
