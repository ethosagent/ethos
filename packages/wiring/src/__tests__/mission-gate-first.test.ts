// Task 2.5 review nit: the mission grant gate is the FIRST `before_tool_call` handler, by
// construction: `createMissionActBinding` registers it at construction and `buildInfrastructure`
// builds the binding right after the hook registry, before anything else can register a handler.
// `fireModifying` keeps the first non-null `error`, so first position decides whose refusal text
// the model sees (the refusal itself can never be undone by a later handler).

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DefaultHookRegistry } from '@ethosagent/core';
import { describe, expect, it } from 'vitest';
import type { MissionActRuntime } from '../compose-missions-act';
import { createMissionActBinding } from '../mission-act-binding';

const here = dirname(fileURLToPath(import.meta.url));
const payload = { sessionId: 's', toolCallId: 'c', toolName: 'terminal', args: {} };

describe('the mission grant gate is the first before_tool_call handler', () => {
  it('its refusal text wins over a handler registered after it', async () => {
    const hooks = new DefaultHookRegistry();
    const binding = createMissionActBinding({
      sandbox: { managerFor: () => null as never },
      hooks,
    });
    hooks.registerModifying('before_tool_call', async () => ({ error: 'later handler' }));
    binding.bind(
      {
        gate: async () => ({ error: 'out of mission grant: test' }),
      } as unknown as MissionActRuntime,
      undefined,
    );
    expect(await hooks.fireModifying('before_tool_call', payload)).toMatchObject({
      error: 'out of mission grant: test',
    });
  });

  it('buildInfrastructure builds the binding straight after the registry, with no handler between', () => {
    const src = readFileSync(join(here, '..', 'build-infrastructure.ts'), 'utf8');
    const at = src.indexOf('const hooks = new DefaultHookRegistry();');
    const binding = src.indexOf('createMissionActBinding({', at);
    expect(at).toBeGreaterThan(0);
    expect(binding).toBeGreaterThan(at);
    expect(src.slice(at, binding)).not.toMatch(/registerModifying|registerVoid|registerClaiming/);
  });
});
