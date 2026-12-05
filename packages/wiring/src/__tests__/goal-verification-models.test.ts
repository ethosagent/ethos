import type { ModelRegistry, ModelRegistryEntry } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  aliasLlmConfig,
  judgeCandidates,
  type ModelsConfig,
  providerJudgeCandidates,
  providerWiringConfig,
  workerFamilies,
} from '../goal-verification-models';
import type { WiringConfig } from '../index';

// Why this test exists: the judge panel must avoid the worker's families, and the worker's families are
// the families of the `default` AND `deep` roles (task D4 carry), not just config.model. An alias whose
// family cannot be classified must be reported by name so the operator can set
// `goals.verifier.families.<alias>`.

const entry = (alias: string, provider: string, modelId: string): ModelRegistryEntry => ({
  alias,
  provider,
  modelId,
});

function cfg(registry: ModelRegistry | undefined, over: Partial<ModelsConfig> = {}): ModelsConfig {
  return {
    provider: 'anthropic',
    apiKey: 'k',
    model: 'claude-sonnet-5',
    providers: [
      { id: 'anth', provider: 'anthropic', apiKey: 'a' },
      { id: 'oai', provider: 'openai', apiKey: 'b', baseUrl: 'https://o.example' },
      { id: 'loc', provider: 'openai-compat', apiKey: 'c' },
    ],
    ...(registry ? { modelRegistry: registry } : {}),
    ...over,
  };
}

describe('workerFamilies', () => {
  it('unions the default and deep role families', () => {
    const c = cfg({
      entries: {
        fast: entry('fast', 'anth', 'claude-haiku-5'),
        big: entry('big', 'oai', 'gpt-5'),
      },
      default: 'fast',
      roles: { deep: 'big' },
    });
    const r = workerFamilies(c, undefined, 'p', {});
    expect([...r.families].sort()).toEqual(['anthropic', 'openai']);
    expect(r.primary).toBe('anthropic');
    expect(r.unknown).toEqual([]);
  });

  it('a deep role that falls through to the default adds nothing new', () => {
    const c = cfg({
      entries: { fast: entry('fast', 'anth', 'claude-haiku-5') },
      default: 'fast',
      roles: {},
    });
    expect([...workerFamilies(c, undefined, 'p', {}).families]).toEqual(['anthropic']);
  });

  it("includes the personality's own declared alias", () => {
    const c = cfg({
      entries: {
        fast: entry('fast', 'anth', 'claude-haiku-5'),
        gpt: entry('gpt', 'oai', 'gpt-5'),
      },
      default: 'fast',
      roles: {},
    });
    const r = workerFamilies(c, { model: 'gpt' }, 'p', {});
    expect([...r.families].sort()).toEqual(['anthropic', 'openai']);
  });

  it('an unclassifiable alias is named so the operator can set goals.verifier.families.<alias>', () => {
    const c = cfg({
      entries: { mine: entry('mine', 'loc', 'my-finetune') },
      default: 'mine',
      roles: {},
    });
    const r = workerFamilies(c, undefined, 'p', {});
    expect(r.families.has('unknown')).toBe(true);
    expect(r.unknown).toEqual(['mine']);
    expect(r.primary).toBe('unknown');
  });

  it('a families override classifies the alias', () => {
    const c = cfg({
      entries: { mine: entry('mine', 'loc', 'my-finetune') },
      default: 'mine',
      roles: {},
    });
    const r = workerFamilies(c, undefined, 'p', { mine: 'llama' });
    expect([...r.families]).toEqual(['llama']);
    expect(r.unknown).toEqual([]);
  });

  it('with no registry the legacy model (or the personality routing) decides', () => {
    expect([...workerFamilies(cfg(undefined), undefined, 'p', {}).families]).toEqual(['anthropic']);
    const routed = cfg(undefined, { modelRouting: { p: 'gpt-5' }, provider: 'openai' });
    expect([...workerFamilies(routed, undefined, 'p', {}).families]).toEqual(['openai']);
  });
});

describe('judgeCandidates', () => {
  const c = cfg({
    entries: { j1: entry('j1', 'oai', 'gpt-5'), j2: entry('j2', 'anth', 'claude-opus-5') },
    default: 'j1',
    roles: {},
  });

  it('keeps config order and carries provider type and model id', () => {
    const r = judgeCandidates(c, ['j2', 'j1']);
    expect(r.candidates.map((x) => [x.alias, x.providerType, x.modelId])).toEqual([
      ['j2', 'anthropic', 'claude-opus-5'],
      ['j1', 'openai', 'gpt-5'],
    ]);
    expect(r.missing).toEqual([]);
  });

  it('reports an alias the registry lacks instead of guessing', () => {
    const r = judgeCandidates(c, ['ghost', 'j1']);
    expect(r.missing).toEqual(['ghost']);
    expect(r.candidates.map((x) => x.alias)).toEqual(['j1']);
  });
});

describe('aliasLlmConfig', () => {
  const c = cfg({
    entries: { j1: entry('j1', 'oai', 'gpt-5') },
    default: 'j1',
    roles: {},
  });

  it('builds the single-provider settings of the entry the alias names', () => {
    expect(aliasLlmConfig(c, 'j1')).toEqual({
      provider: 'openai',
      model: 'gpt-5',
      apiKey: 'b',
      baseUrl: 'https://o.example',
    });
  });

  it('refuses an unknown alias', () => {
    expect(() => aliasLlmConfig(c, 'nope')).toThrow(/not in the model registry/);
  });
});

// D7 fallback (task GAPS-2 / I3): with `goals.verifier.judge.models` empty, one candidate per provider entry
// that declares a default model, in chain order, labelled `provider:<key>`.
describe('providerJudgeCandidates', () => {
  it('providerJudgeCandidates lists every provider entry with a model, in chain order, labelled provider:<key>', () => {
    const c = cfg(undefined, {
      providers: [
        { id: 'anth', provider: 'anthropic', apiKey: 'a', model: 'claude-sonnet-5' },
        { provider: 'openai', apiKey: 'b', model: ' gpt-5 ' },
        { id: 'goog', provider: 'gemini', apiKey: 'c', model: 'gemini-3-pro' },
      ],
    });
    expect(providerJudgeCandidates(c)).toEqual([
      {
        alias: 'provider:anth',
        providerEntryId: 'anth',
        providerType: 'anthropic',
        modelId: 'claude-sonnet-5',
      },
      {
        alias: 'provider:openai-1',
        providerEntryId: 'openai-1',
        providerType: 'openai',
        modelId: 'gpt-5',
      },
      {
        alias: 'provider:goog',
        providerEntryId: 'goog',
        providerType: 'gemini',
        modelId: 'gemini-3-pro',
      },
    ]);
  });

  it('providerJudgeCandidates skips an entry with no model', () => {
    const c = cfg(undefined, {
      providers: [
        { id: 'anth', provider: 'anthropic', apiKey: 'a' },
        { id: 'oai', provider: 'openai', apiKey: 'b', model: '   ' },
        { id: 'goog', provider: 'gemini', apiKey: 'c', model: 'gemini-3-pro' },
      ],
    });
    expect(providerJudgeCandidates(c).map((x) => x.alias)).toEqual(['provider:goog']);
  });

  it('providerJudgeCandidates treats the top-level single provider as entry 0', () => {
    const c = cfg(undefined, { providers: undefined, provider: 'openai', model: 'gpt-5' });
    expect(providerJudgeCandidates(c)).toEqual([
      {
        alias: 'provider:openai',
        providerEntryId: 'openai',
        providerType: 'openai',
        modelId: 'gpt-5',
      },
    ]);
  });
});

describe('providerWiringConfig', () => {
  const wiring: WiringConfig = {
    provider: 'anthropic',
    model: 'claude-sonnet-5',
    apiKey: 'k',
    providers: [
      { id: 'anth', provider: 'anthropic', apiKey: 'a', model: 'claude-sonnet-5' },
      { id: 'oai', provider: 'openai', apiKey: 'b', model: 'gpt-5', baseUrl: 'https://o.example' },
    ],
    contextWindow: 1000,
  };

  it('providerWiringConfig narrows to one entry and throws on an unknown key', () => {
    const narrowed = providerWiringConfig(wiring, 'oai');
    expect(narrowed).toMatchObject({
      provider: 'openai',
      model: 'gpt-5',
      apiKey: 'b',
      baseUrl: 'https://o.example',
    });
    expect(narrowed.providers).toBeUndefined();
    expect(narrowed.rotationKeys).toBeUndefined();
    expect(narrowed.contextWindow).toBeUndefined();
    expect(() => providerWiringConfig(wiring, 'nope')).toThrow(/"nope"/);
  });
});
