// "Runs on" line, G-MSN-WSNET: a docker box says which network it has, last on the line. `(default)` when the
// charter does not say. Any other provider has no such part: `workspace.network` governs only the docker box.
import { describe, expect, it } from 'vitest';
import { type MissionRuntimePorts, renderRunsOnLine, resolveMissionRuntime } from '../tell/runtime';

const ports = (sandbox = 'e2b'): MissionRuntimePorts => ({
  personality: (id) => ({ id, name: 'Engineer', model: 'm', provider: 'p' }),
  machineModel: async () => undefined,
  defaultSandboxProvider: async () => sandbox,
  judge: async () => null,
});
const view = (workspace?: Record<string, unknown>, sandbox?: string) =>
  resolveMissionRuntime(ports(sandbox), {
    personalityId: 'engineer',
    charter: workspace === undefined ? {} : { workspace },
  });

describe('Runs on: Network', () => {
  it('a docker box with the field absent says open (default)', async () => {
    const v = await view({ provider: 'docker' });
    expect(v.network).toEqual({ value: 'open', source: 'default' });
    expect(v.line.endsWith(' · Network: open (default)')).toBe(true);
    expect(renderRunsOnLine(v)).toBe(v.line);
  });

  it('an explicit open and an explicit none say so, without (default)', async () => {
    const open = await view({ provider: 'docker', network: 'open' });
    expect(open.network).toEqual({ value: 'open', source: 'charter' });
    expect(open.line.endsWith(' · Network: open')).toBe(true);
    const none = await view({ provider: 'docker', network: 'none' });
    expect(none.network).toEqual({ value: 'none', source: 'charter' });
    expect(none.line.endsWith(' · Network: none')).toBe(true);
  });

  it.each([
    ['ceiling', "the operator's egress ceiling"],
    ['personality', "the personality's network policy"],
  ] as const)(
    'an open charter closed by the %s says none and why (review M1)',
    async (why, who) => {
      const v = await resolveMissionRuntime(
        { ...ports(), networkRestriction: async () => why },
        { personalityId: 'engineer', charter: { workspace: { provider: 'docker' } } },
      );
      expect(v.network).toEqual({ value: 'none', source: 'default', restrictedBy: why });
      expect(v.line.endsWith(` · Network: none (restricted by ${who})`)).toBe(true);
    },
  );

  it('a restriction shows nothing off docker, and an explicit none keeps its own line', async () => {
    const withRestriction = { ...ports(), networkRestriction: async () => 'ceiling' as const };
    const e2b = await resolveMissionRuntime(withRestriction, {
      personalityId: 'engineer',
      charter: { workspace: { provider: 'e2b' } },
    });
    expect(e2b.network).toBeNull();
    const none = await resolveMissionRuntime(withRestriction, {
      personalityId: 'engineer',
      charter: { workspace: { provider: 'docker', network: 'none' } },
    });
    expect(none.line.endsWith(' · Network: none')).toBe(true);
  });

  it('comes after the code part when there is one', async () => {
    const v = await resolveMissionRuntime(ports(), {
      personalityId: 'engineer',
      charter: {
        workspace: { provider: 'docker', folder: '~/w' },
        grant: { git: { remote: '/g' } },
      },
    });
    expect(v.line).toContain(' · Code: ~/w (live) · Network: open (default)');
  });

  it('the machine default provider counts when the charter names none', async () => {
    const v = await view({}, 'docker');
    expect(v.network).toEqual({ value: 'open', source: 'default' });
  });

  it('another provider, or none, has no network part', async () => {
    for (const w of [{ provider: 'e2b' }, { provider: 'e2b', network: 'open' }, undefined]) {
      const v = await view(w);
      expect(v.network).toBeNull();
      expect(v.line).not.toContain('Network');
    }
  });
});
