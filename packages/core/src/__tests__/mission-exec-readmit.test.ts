// `RunOptions.readmitContainedExec` — a typed re-admission of the four exec tools
// (`MISSION_CONTAINED_EXEC_TOOLS`, agent-loop/audience.ts) for ONE shape of turn: a native mission
// goal attempt whose exec the caller proved runs in the mission's box (ADR 0015, G-MSN-EXEC).
// Enforcers: `withSharedAudienceExclusions(…, readmitContainedExec)` and `admitsMissionContainedExec`
// (agent-loop/audience.ts), called once from `setupTurn` (stages/turn-setup.ts). Follows
// incognito-read-readmit.test.ts. Who may set the flag is pinned in
// packages/wiring/src/__tests__/mission-exec-census.test.ts.

import { describe, expect, it } from 'vitest';
import {
  admitsMissionContainedExec,
  MISSION_CONTAINED_EXEC_TOOLS,
  SHARED_AUDIENCE_EXCLUDED_TOOLS,
  withSharedAudienceExclusions,
} from '../agent-loop/audience';
import { build, drain } from './incognito-harness';

const EXEC = ['terminal', 'run_code', 'run_tests', 'lint'];
const GOAL_KEY = 'goal:g1:attempt-1';
const MISSION_TURN = {
  roomAudience: 'shared' as const,
  skipMemoryPrefetch: true,
  readmitContainedExec: 'mission-goal' as const,
};

describe('MISSION_CONTAINED_EXEC_TOOLS', () => {
  it('is exactly the four exec tools, all inside the shared list, no process_* tool', () => {
    expect([...MISSION_CONTAINED_EXEC_TOOLS].sort()).toEqual([...EXEC].sort());
    for (const name of MISSION_CONTAINED_EXEC_TOOLS) {
      expect(SHARED_AUDIENCE_EXCLUDED_TOOLS).toContain(name);
      expect(name).not.toMatch(/^process_/);
    }
  });
});

describe('withSharedAudienceExclusions(…, readmitContainedExec)', () => {
  it('drops only the four exec tools; memory, sessions and process_* stay excluded', () => {
    const out = withSharedAudienceExclusions('shared', undefined, false, false, true) ?? [];
    for (const name of EXEC) expect(out).not.toContain(name);
    for (const name of [
      'memory_read',
      'memory_write',
      'session_list_by_date',
      'process_start',
      'process_list',
      'process_logs',
      'process_stop',
      'process_wait',
      'process_watch',
    ]) {
      expect(out).toContain(name);
    }
  });

  it('without the flag all four stay excluded; a caller exclusion still wins', () => {
    const plain = withSharedAudienceExclusions('shared', undefined) ?? [];
    for (const name of EXEC) expect(plain).toContain(name);
    const named = withSharedAudienceExclusions('shared', ['terminal'], false, false, true) ?? [];
    expect(named).toContain('terminal');
    expect(named).not.toContain('run_code');
  });
});

describe('admitsMissionContainedExec', () => {
  const ok = {
    flag: 'mission-goal' as const,
    roomAudience: 'shared' as const,
    incognitoLineage: false,
    skipMemoryPrefetch: true,
    sessionKey: GOAL_KEY,
  };
  it('admits exactly the mission goal attempt shape', () => {
    expect(admitsMissionContainedExec(ok)).toBe(true);
  });
  it.each([
    ['no flag', { flag: undefined }],
    ['a private audience', { roomAudience: 'private' as const }],
    ['an incognito lineage', { incognitoLineage: true }],
    ['memory prefetch on', { skipMemoryPrefetch: false }],
    ['a sub key', { sessionKey: `${GOAL_KEY}:sub:abc` }],
    ['a job key', { sessionKey: `${GOAL_KEY}:job:abc` }],
    ['a non-goal key', { sessionKey: 'cli:x' }],
    ['a goal key with no attempt number', { sessionKey: 'goal:g1:attempt-' }],
    ['a plan key with a suffix', { sessionKey: 'goal:g1:plan-evil' }],
    ['a plan key with a letter appended', { sessionKey: 'goal:g1:planX' }],
    ['a plan key with a sub child', { sessionKey: 'goal:g1:plan:sub:abc' }],
    ['a plan key with a job child', { sessionKey: 'goal:g1:plan:job:abc' }],
    ['a plan key with no goal id', { sessionKey: 'goal::plan' }],
  ])('refuses %s', (_name, over) => {
    expect(admitsMissionContainedExec({ ...ok, ...over })).toBe(false);
  });

  it('admits a goal planning turn (goal:<id>:plan) with the same proofs, and only with them', () => {
    const plan = { ...ok, sessionKey: 'goal:g1:plan' };
    expect(admitsMissionContainedExec(plan)).toBe(true);
    expect(admitsMissionContainedExec({ ...plan, flag: undefined })).toBe(false);
    expect(admitsMissionContainedExec({ ...plan, roomAudience: 'private' })).toBe(false);
    expect(admitsMissionContainedExec({ ...plan, incognitoLineage: true })).toBe(false);
    expect(admitsMissionContainedExec({ ...plan, skipMemoryPrefetch: false })).toBe(false);
  });
});

describe('without readmitContainedExec nothing changes (shared-audience pin)', () => {
  it('a plain shared turn and a shared goal turn exclude all four exec tools', async () => {
    const plain = withSharedAudienceExclusions('shared', undefined) ?? [];
    for (const name of EXEC) expect(plain).toContain(name);
    const { loop, calls } = build();
    await drain(
      loop.run('hi', { sessionKey: GOAL_KEY, roomAudience: 'shared', skipMemoryPrefetch: true }),
    );
    for (const name of EXEC) expect(calls[0]?.tools).not.toContain(name);
  });
});

describe('RunOptions.readmitContainedExec in a real turn', () => {
  it('a mission goal turn gets terminal and run_code; memory and process tools stay out', async () => {
    const { loop, calls } = build();
    await drain(loop.run('hi', { sessionKey: GOAL_KEY, ...MISSION_TURN }));
    const names = calls[0]?.tools ?? [];
    expect(names).toContain('terminal');
    expect(names).toContain('run_code');
    for (const name of ['memory_read', 'memory_write', 'session_list_by_date', 'process_start']) {
      expect(names).not.toContain(name);
    }
  });

  it('a mission goal planning turn (goal:<id>:plan) gets terminal; without the flag it does not', async () => {
    const { loop, calls } = build();
    await drain(loop.run('plan', { sessionKey: 'goal:g1:plan', ...MISSION_TURN }));
    expect(calls[0]?.tools).toContain('terminal');
    await drain(
      loop.run('plan', {
        sessionKey: 'goal:g2:plan',
        roomAudience: 'shared',
        skipMemoryPrefetch: true,
      }),
    );
    for (const name of EXEC) expect(calls[1]?.tools).not.toContain(name);
  });

  it.each(['goal:g1:plan-evil', 'goal:g1:planX'])('%s still excludes terminal', async (key) => {
    const { loop, calls } = build();
    await drain(loop.run('plan', { sessionKey: key, ...MISSION_TURN }));
    for (const name of EXEC) expect(calls[0]?.tools).not.toContain(name);
  });

  it('the readmitted terminal executes', async () => {
    const { loop, runs } = build({ attempt: 'terminal' });
    await drain(loop.run('hi', { sessionKey: GOAL_KEY, ...MISSION_TURN }));
    expect(runs).toContain('terminal');
  });

  it.each([
    ['a sub key', { sessionKey: `${GOAL_KEY}:sub:abc` }],
    ['no skipMemoryPrefetch', { sessionKey: GOAL_KEY, skipMemoryPrefetch: false }],
    ['an incognito turn', { sessionKey: GOAL_KEY, incognito: true }],
    ['a non-goal key', { sessionKey: 'cli:mx1' }],
  ])('still excludes terminal with %s', async (_name, over) => {
    const { loop, calls } = build();
    await drain(loop.run('hi', { ...MISSION_TURN, ...over }));
    for (const name of EXEC) expect(calls[0]?.tools).not.toContain(name);
  });

  it('an incognito-stamped session never gets them', async () => {
    const { loop, calls } = build();
    await drain(loop.run('one', { sessionKey: GOAL_KEY, incognito: true }));
    await drain(loop.run('two', { sessionKey: GOAL_KEY, ...MISSION_TURN }));
    expect(calls[1]?.tools).not.toContain('terminal');
  });
});
