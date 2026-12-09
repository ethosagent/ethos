// Task 2.4b: a mission at level 1 or above acts only inside a sandbox (enforcer: assertMissionPosture,
// act/posture.ts). Called by MissionActGuard.check (every call), MissionRunner.tick (this file) and
// composeMissions.transition (packages/wiring/src/__tests__/compose-missions-posture.test.ts).

import { describe, expect, it } from 'vitest';
import { MissionActGuard } from '../act/guard';
import {
  assertMissionPosture,
  charterPostureRefusal,
  createMissionPosture,
  type MissionPosturePorts,
} from '../act/posture';
import { STATIC_TOOL_META } from '../act/tool-meta';
import { MissionRunner } from '../runner';
import { charterDoc, OPEN_CONSTITUTION, yamlOf } from './fixtures';
import { runnerSetup } from './runner-fixtures';

const ports = (over: Partial<MissionPosturePorts> = {}): MissionPosturePorts => ({
  defaultSandboxProvider: async () => 'e2b',
  toolsInSandbox: async () => true,
  ...over,
});
const subject = (over: Record<string, unknown> = {}) => ({
  level: 1,
  personalityId: 'engineer',
  workspace: { provider: 'e2b' },
  ...over,
});

describe('assertMissionPosture', () => {
  it('level 0 has no posture and reads no port', async () => {
    let reads = 0;
    const r = await assertMissionPosture(
      subject({ level: 0, workspace: { provider: 'local' } }),
      ports({
        defaultSandboxProvider: async () => {
          reads++;
          return undefined;
        },
      }),
    );
    expect(r).toEqual({ ok: true });
    expect(reads).toBe(0);
  });

  it('a cloud provider with the personality tools in the box passes', async () => {
    expect(await assertMissionPosture(subject(), ports())).toEqual({ ok: true });
    // sandbox-docker is allowed: it leaves the host untouched.
    expect(
      await assertMissionPosture(subject({ workspace: { provider: 'sandbox-docker' } }), ports()),
    ).toEqual({ ok: true });
  });

  it('the host shell is refused: provider local', async () => {
    expect(
      await assertMissionPosture(subject({ workspace: { provider: 'local' } }), ports()),
    ).toEqual({ ok: false, code: 'posture_local' });
  });

  it('the machine default decides when the charter names no provider', async () => {
    const none = { workspace: {} };
    expect(
      await assertMissionPosture(
        subject(none),
        ports({ defaultSandboxProvider: async () => 'local' }),
      ),
    ).toEqual({ ok: false, code: 'posture_local' });
    expect(
      await assertMissionPosture(
        subject(none),
        ports({ defaultSandboxProvider: async () => undefined }),
      ),
    ).toEqual({ ok: false, code: 'posture_no_sandbox' });
    expect(await assertMissionPosture(subject(none), ports())).toEqual({ ok: true });
  });

  it('personality tools that run on the host are refused even with a cloud provider', async () => {
    expect(
      await assertMissionPosture(subject(), ports({ toolsInSandbox: async () => false })),
    ).toEqual({ ok: false, code: 'posture_local' });
  });

  it('fails closed when the port cannot tell or throws', async () => {
    expect(
      await assertMissionPosture(subject(), ports({ toolsInSandbox: async () => null })),
    ).toEqual({ ok: false, code: 'posture_unknown' });
    expect(
      await assertMissionPosture(
        subject(),
        ports({
          toolsInSandbox: async () => {
            throw new Error('boom');
          },
        }),
      ),
    ).toEqual({ ok: false, code: 'posture_unknown' });
  });

  it('charterPostureRefusal is the charter-only part', () => {
    expect(charterPostureRefusal(0, { provider: 'local' }, undefined)).toBeNull();
    expect(charterPostureRefusal(1, { provider: 'local' }, 'e2b')).toBe('posture_local');
    expect(charterPostureRefusal(1, undefined, undefined)).toBe('posture_no_sandbox');
    expect(charterPostureRefusal(2, undefined, 'e2b')).toBeNull();
  });
});

describe('MissionActGuard with the real posture', () => {
  async function guardFor(p: MissionPosturePorts | 'throws') {
    const s = runnerSetup();
    const yaml = yamlOf(
      charterDoc({ id: 'm1', level: 1, grant: {}, workspace: { provider: 'e2b' } }),
    );
    await s.activate(yaml, 'm1');
    const stale: Array<[string, string]> = [];
    const guard = new MissionActGuard({
      store: s.store,
      charters: s.service,
      constitution: async () => OPEN_CONSTITUTION,
      posture:
        p === 'throws'
          ? async () => {
              throw new Error('probe broke');
            }
          : createMissionPosture(p),
      maxAvailableLevel: 4,
      onStale: (id, code) => stale.push([id, code]),
      now: () => new Date('2026-12-02T00:00:00Z'),
      timeZone: () => 'UTC',
    });
    return { guard, stale };
  }

  it('passes in a sandbox, refuses on the host, and tells onStale', async () => {
    const ok = await guardFor(ports());
    expect((await ok.guard.check('m1')).ok).toBe(true);
    const local = await guardFor(ports({ toolsInSandbox: async () => false }));
    expect(await local.guard.check('m1')).toEqual({ ok: false, code: 'posture_local' });
    expect(local.stale).toEqual([['m1', 'posture_local']]);
  });

  it('a posture port that throws refuses posture_unknown, never an allow', async () => {
    const { guard, stale } = await guardFor('throws');
    expect(await guard.check('m1')).toEqual({ ok: false, code: 'posture_unknown' });
    expect(stale).toEqual([['m1', 'posture_unknown']]);
  });
});

describe('MissionRunner.tick with a level 1 mission', () => {
  const l1 = (provider = 'e2b') =>
    yamlOf(charterDoc({ id: 'm1', level: 1, grant: {}, workspace: { provider } }));

  async function ticked(p: MissionPosturePorts | undefined, yaml = l1()) {
    const s = runnerSetup();
    await s.activate(yaml, 'm1');
    const runner = new MissionRunner({
      store: s.store,
      machine: s.machine,
      audit: s.audit,
      charters: s.service,
      constitution: async () => OPEN_CONSTITUTION,
      goals: { create: async () => ({ id: 'g' }) },
      estimateUsd: () => 1,
      onError: () => {},
      ...(p ? { posture: createMissionPosture(p) } : {}),
    });
    return { s, result: await runner.tick() };
  }

  it('a sandboxed mission stays active', async () => {
    const { s, result } = await ticked(ports());
    expect(s.store.getMission('m1')?.state).toBe('active');
    expect(result.missions[0]).toMatchObject({ id: 'm1', outcome: 'idle' });
  });

  it('a local posture pauses it with a reason and a state_changed event', async () => {
    const { s, result } = await ticked(ports({ toolsInSandbox: async () => false }));
    const row = s.store.getMission('m1');
    expect(row).toMatchObject({ state: 'paused', pausedReasonCode: 'charter_invalid' });
    expect(row?.pausedReason).toContain('posture_local');
    expect(result.missions[0]).toMatchObject({ outcome: 'paused_charter', code: 'posture_local' });
    const moved = s.store.events.filter((e) => e.kind === 'state_changed');
    expect(moved.at(-1)?.payloadJson).toContain('posture_local');
  });

  it('no posture port is wired: fail closed, paused posture_unchecked', async () => {
    const { s } = await ticked(undefined);
    expect(s.store.getMission('m1')?.pausedReason).toContain('posture_unchecked');
  });

  it('level 0 needs no posture port', async () => {
    const { s } = await ticked(undefined, yamlOf(charterDoc({ id: 'm1', level: 0 })));
    expect(s.store.getMission('m1')?.state).toBe('active');
  });
});

// MSN-002: the posture cannot read a box's egress (no port reports it before a box is open), so a
// mission never reads the owner's private memory or sessions: injected text could not then be
// leaked through a box with open egress. Enforcer: STATIC_TOOL_META (act/tool-meta.ts).
describe('private reads are refused for missions (MSN-002)', () => {
  it.each([
    'memory_read',
    'team_memory_read',
    'team_memory_search',
    'session_search',
    'session_list_by_date',
    'get_session_events',
    'get_observability',
    'get_error_log',
  ])('%s is refused private_read', (name) => {
    expect(STATIC_TOOL_META[name]).toEqual({ effect: 'refuse', code: 'private_read' });
  });
});
