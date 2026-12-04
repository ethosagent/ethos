import { describe, expect, it } from 'vitest';
import {
  type JudgeCandidate,
  type ModelFamily,
  modelFamily,
  pickCrossFamilyJudge,
} from '../family';

const cand = (alias: string, modelId: string, providerType = 'openai-compat'): JudgeCandidate => ({
  alias,
  providerEntryId: `p-${alias}`,
  providerType,
  modelId,
});

describe('modelFamily', () => {
  const table: Array<[string, string, string]> = [
    ['claude-sonnet-5-5', 'anthropic', 'anthropic'],
    ['us.anthropic.claude-sonnet-5', 'bedrock', 'anthropic'],
    ['eu.anthropic.claude-opus-5-v1:0', 'bedrock', 'anthropic'],
    ['anthropic/claude-sonnet-5', 'openrouter', 'anthropic'],
    ['gpt-5', 'openai', 'openai'],
    ['openai/gpt-5', 'openrouter', 'openai'],
    ['o3-mini', 'openai', 'openai'],
    ['chatgpt-4o-latest', 'openai', 'openai'],
    ['codex-mini-latest', 'openai', 'openai'],
    ['gemini-2.5-pro', 'gemini', 'google'],
    ['models/gemini-2.5-flash', 'gemini', 'google'],
    ['google/gemma-3-27b', 'openrouter', 'google'],
    ['gemma-3', 'ollama', 'google'],
    ['grok-4', 'xai', 'xai'],
    ['llama-4-maverick', 'ollama', 'meta'],
    ['meta-llama/llama-4-scout', 'openrouter', 'meta'],
    ['us.meta.llama3-70b-instruct-v1:0', 'bedrock', 'meta'],
    ['mistral-large-latest', 'mistral', 'mistral'],
    ['mixtral-8x7b', 'ollama', 'mistral'],
    ['codestral-latest', 'mistral', 'mistral'],
    ['qwen3-coder', 'ollama', 'alibaba'],
    ['deepseek-v3', 'deepseek', 'deepseek'],
    ['command-r-plus', 'cohere', 'cohere'],
    ['CLAUDE-Sonnet-5', 'x', 'anthropic'],
    ['jp.anthropic.claude-sonnet-4-5-20250929-v1:0', 'bedrock', 'anthropic'],
    ['au.anthropic.claude-haiku-4-5', 'bedrock', 'anthropic'],
    ['openai.gpt-oss-120b-1:0', 'bedrock', 'openai'],
    [
      'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4-5-v1:0',
      'bedrock',
      'anthropic',
    ],
    ['ft:gpt-4o-mini:acme::abc', 'x', 'openai'],
    ['o1', 'openai', 'openai'],
    ['gemma-3', 'x', 'google'],
    ['meta.llama3-70b-instruct-v1:0', 'bedrock', 'meta'],
  ];

  it.each(table)('%s on %s -> %s', (id, provider, expected) => {
    expect(modelFamily(id, provider)).toBe(expected);
  });

  it('R10 bedrock claude is anthropic', () => {
    expect(modelFamily('us.anthropic.claude-sonnet-5', 'bedrock')).toBe('anthropic');
  });

  it('openrouter openai/gpt-5 is openai', () => {
    expect(modelFamily('openai/gpt-5', 'openrouter')).toBe('openai');
  });

  it('o-pattern does not swallow olmo or orca', () => {
    expect(modelFamily('olmo-2', 'ollama')).toBe('unknown');
    expect(modelFamily('orca-mini', 'ollama')).toBe('unknown');
  });

  it('model id wins over provider type', () => {
    expect(modelFamily('gpt-5', 'anthropic')).toBe('openai');
  });

  it('provider type is a last resort for unmatched ids', () => {
    expect(modelFamily('some-custom', 'anthropic')).toBe('anthropic');
    expect(modelFamily('some-custom', 'google')).toBe('google');
    expect(modelFamily('some-custom', 'ollama')).toBe('unknown');
    expect(modelFamily('some-custom', 'openai-compat')).toBe('unknown');
  });

  it('override names the family', () => {
    expect(modelFamily('internal-9b', 'ollama', { local: 'acme' }, 'local')).toBe('acme');
    expect(modelFamily('internal-9b', 'ollama', { local: 'acme' }, 'other')).toBe('unknown');
    expect(modelFamily('claude-x', 'anthropic', { local: 'acme' }, 'local')).toBe('acme');
  });
});

describe('pickCrossFamilyJudge', () => {
  const workers = (...f: ModelFamily[]) => new Set<ModelFamily>(f);

  it('picks the first candidate outside the worker families', () => {
    const r = pickCrossFamilyJudge(workers('anthropic'), [
      cand('a', 'claude-opus-5'),
      cand('b', 'gpt-5'),
      cand('c', 'gemini-2.5-pro'),
    ]);
    expect(r.pick?.alias).toBe('b');
    expect(r.pick?.family).toBe('openai');
  });

  it('worker default+deep both excluded', () => {
    const r = pickCrossFamilyJudge(workers('anthropic', 'openai'), [
      cand('a', 'claude-opus-5'),
      cand('b', 'gpt-5'),
      cand('c', 'gemini-2.5-pro'),
    ]);
    expect(r.pick?.alias).toBe('c');
  });

  it('unknown is never picked', () => {
    const r = pickCrossFamilyJudge(workers('anthropic'), [cand('x', 'olmo-2'), cand('y', 'gpt-5')]);
    expect(r.pick?.alias).toBe('y');
    const only = pickCrossFamilyJudge(workers('anthropic'), [cand('x', 'olmo-2')]);
    expect(only).toEqual({ pick: null, reason: 'only_unknown' });
  });

  it('override names the family', () => {
    const r = pickCrossFamilyJudge(workers('anthropic'), [cand('local', 'internal-9b', 'ollama')], {
      local: 'acme',
    });
    expect(r.pick?.family).toBe('acme');
  });

  it('override value is trimmed and lowercased', () => {
    expect(
      pickCrossFamilyJudge(workers('anthropic'), [cand('b', 'internal', 'ollama')], {
        b: 'Anthropic',
      }),
    ).toEqual({ pick: null, reason: 'all_same_family' });
    expect(modelFamily('internal', 'ollama', { b: ' Anthropic ' }, 'b')).toBe('anthropic');
    expect(modelFamily('internal', 'ollama', { b: '   ' }, 'b')).toBe('unknown');
  });

  it('worker unknown never picks', () => {
    expect(pickCrossFamilyJudge(workers('unknown'), [cand('a', 'claude-opus-5')])).toEqual({
      pick: null,
      reason: 'worker_unknown',
    });
  });

  it('reports no_candidate for an empty list', () => {
    expect(pickCrossFamilyJudge(workers('anthropic'), [])).toEqual({
      pick: null,
      reason: 'no_candidate',
    });
  });

  it('reports all_same_family when every candidate is a worker family', () => {
    expect(
      pickCrossFamilyJudge(workers('anthropic'), [cand('a', 'claude-a'), cand('b', 'claude-b')]),
    ).toEqual({ pick: null, reason: 'all_same_family' });
  });

  it('mix of same-family and unknown reports all_same_family', () => {
    expect(
      pickCrossFamilyJudge(workers('anthropic'), [cand('a', 'claude-a'), cand('x', 'olmo-2')]),
    ).toEqual({ pick: null, reason: 'all_same_family' });
  });
});
