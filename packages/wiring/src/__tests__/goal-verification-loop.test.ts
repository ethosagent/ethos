import { describe, expect, it } from 'vitest';
import {
  composeLoopGoalVerification,
  type LoopGoalVerificationInput,
} from '../goal-verification-loop';
import type { WiringConfig } from '../index';
import {
  baseConfig,
  dataDir,
  IMG,
  llm,
  logger,
  runnerStub,
  storage,
  store,
  useGoalVerificationFixtures,
} from './goal-verification-fixtures';

// The loop-level narrowing of a judge's LLM (goal-verification-loop.ts `llmFor` / `llmForProvider`): the cross-family judge
// must be built from ITS provider's config, never the worker's full one (D7). A regression would label a same-family judge
// "cross-family". Pinned here with a recording `llmForConfig`; the fakes-only pin is goal-verification-judge-fallback.test.ts.
useGoalVerificationFixtures();

function compose(config: WiringConfig, seen: WiringConfig[]) {
  const i = {
    wiringCtx: { dataDir, storage, workingDir: '/work', log: logger },
    config,
    deps: {
      llm: llm('main'),
      usageMeter: { meter: (p: unknown) => p },
      llmForConfig: async (c: WiringConfig) => {
        seen.push(c);
        return llm(`${c.provider}/${c.model}`);
      },
      toolsResult: { executionPostureFor: () => undefined },
      infra: { personalities: { get: () => undefined } },
    },
    goalStore: store,
    activePerson: { id: 'p' },
    secrets: { resolve: async () => undefined },
    runner: () => runnerStub,
  };
  return composeLoopGoalVerification(i as unknown as LoopGoalVerificationInput);
}

const verifier = (models?: string[]) => ({
  mode: 'optional' as const,
  image: IMG,
  ...(models ? { judge: { models } } : {}),
});

describe('composeLoopGoalVerification judge LLM narrowing', () => {
  it('the providers fallback judge is built from its own entry: single provider, no chain', async () => {
    const seen: WiringConfig[] = [];
    const config = baseConfig({
      modelRegistry: undefined,
      providers: [
        { id: 'anth', provider: 'anthropic', apiKey: 'a', model: 'claude-sonnet-5' },
        { id: 'oai', provider: 'openai', apiKey: 'b', model: 'gpt-4o' },
      ],
      goals: { verifier: verifier() },
    });
    await compose(config, seen);
    const cross = seen.find((c) => c.provider === 'openai');
    expect(cross).toMatchObject({ provider: 'openai', model: 'gpt-4o', apiKey: 'b' });
    expect(cross?.providers).toBeUndefined();
  });

  it('an explicit judge alias is built from its alias: single provider, no chain', async () => {
    const seen: WiringConfig[] = [];
    await compose(baseConfig({ goals: { verifier: verifier(['gpt']) } }), seen);
    const cross = seen.find((c) => c.provider === 'openai');
    expect(cross).toMatchObject({ provider: 'openai', model: 'gpt-5' });
    expect(cross?.providers).toBeUndefined();
  });
});
