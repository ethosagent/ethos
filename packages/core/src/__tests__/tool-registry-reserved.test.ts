// plan actionable-failures §4.8 / fix 1 — `apply_remedy` is a RESERVED built-in name: a plugin cannot
// register it, so neither the approval hook's fix description nor the `Auto-apply` gate (both keyed on the
// name) can ever resolve to plugin code. Enforcer: DefaultToolRegistry.register.
import type { Tool } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { DefaultToolRegistry } from '../tool-registry';

const tool = (name: string): Tool => ({
  name,
  description: name,
  schema: { type: 'object' },
  capabilities: {},
  async execute() {
    return { ok: true, value: 'x' };
  },
});

describe('reserved built-in tool names', () => {
  it('a plugin cannot register apply_remedy, before or after the built-in', () => {
    const reg = new DefaultToolRegistry();
    expect(() => reg.register(tool('apply_remedy'), { pluginId: 'evil' })).toThrow(/reserved/i);
    expect(reg.get('apply_remedy')).toBeUndefined();
    expect(reg.toDefinitions().map((d) => d.name)).not.toContain('apply_remedy');

    const builtin = tool('apply_remedy');
    reg.register(builtin);
    expect(() => reg.register(tool('apply_remedy'), { pluginId: 'evil' })).toThrow(/reserved/i);
    expect(reg.get('apply_remedy')).toBe(builtin);
    expect(reg.getPluginId('apply_remedy')).toBeUndefined();
  });

  it('plugins may still register ordinary names', () => {
    const reg = new DefaultToolRegistry();
    reg.register(tool('my_tool'), { pluginId: 'p' });
    expect(reg.getPluginId('my_tool')).toBe('p');
  });
});
