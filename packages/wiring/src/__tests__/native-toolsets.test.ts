import { anthropicFactory } from '@ethosagent/llm-anthropic';
import type { Logger } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { nativeToolsetsConfig } from '../native-toolsets';

const silentLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child: () => silentLogger,
};

describe('nativeToolsetsConfig (plan 08 Task 7.1)', () => {
  it('sends nothing by default', () => {
    expect(nativeToolsetsConfig('anthropic', undefined)).toEqual({});
    expect(nativeToolsetsConfig('anthropic', { enabled: true })).toEqual({});
    expect(nativeToolsetsConfig('anthropic', { enabled: true, native: 'off' })).toEqual({});
  });

  it('sends the desktop member map for anthropic when native is auto', () => {
    const cfg = nativeToolsetsConfig('anthropic', { enabled: true, native: 'auto' });
    expect(cfg.nativeToolsets).toHaveLength(1);
    expect(cfg.nativeToolsets?.[0]).toMatchObject({
      toolset: 'desktop',
      type: 'computer_toolset_20260801',
      disabled: ['cursor_position', 'hold_key', 'left_mouse_down', 'left_mouse_up'],
    });
  });

  it('sends nothing to any other provider', () => {
    expect(nativeToolsetsConfig('openai', { enabled: true, native: 'auto' })).toEqual({});
  });

  it('is accepted by the anthropic factory (the shape survives its validation)', async () => {
    const provider = await anthropicFactory({
      config: {
        apiKey: 'k',
        model: 'claude-sonnet-5-5',
        ...nativeToolsetsConfig('anthropic', { enabled: true, native: 'auto' }),
      },
      secrets: {
        get: async () => null,
        set: async () => {},
        delete: async () => {},
        list: async () => [],
      },
      logger: silentLogger,
    });
    expect(provider.model).toBe('claude-sonnet-5-5');
  });
});
