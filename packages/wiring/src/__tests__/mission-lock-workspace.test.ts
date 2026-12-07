// Review 2 L2: `buildLock` (the human-approval path) prepares a mission goal's verify checkout outside
// `withMissionWorkspace`. The registration it makes must not outlive that lock build: a second build
// after the box HEAD moved has to materialize again, not read the old checkout. Enforcer:
// `prepareForLock` (mission-verified-sha.ts), whose release `buildLock` runs in a `finally`
// (goal-verification.ts).
import { describe, expect, it } from 'vitest';
import { createMissionWorkspaces, prepareForLock } from '../mission-verified-sha';

const goal = { id: 'g1' };

function rig() {
  const heads: string[] = [];
  let head = 'a'.repeat(40);
  const ws = createMissionWorkspaces({
    materialize: async () => {
      heads.push(head);
      return { ok: true, sha: head, dir: `/verify/g1@${head.slice(0, 4)}` };
    },
    contained: () => true,
  });
  return {
    ws,
    heads,
    moveHead: () => {
      head = 'b'.repeat(40);
    },
  };
}

describe('prepareForLock', () => {
  it('two lock builds with HEAD moved in between both materialize, each on its own checkout', async () => {
    const r = rig();
    const releaseA = await prepareForLock(r.ws, goal);
    expect(r.ws.workdirOf(goal, '/host')).toBe('/verify/g1@aaaa');
    releaseA?.();
    expect(r.ws.workdirOf(goal, '/host')).toBe('/host');
    r.moveHead();
    const releaseB = await prepareForLock(r.ws, goal);
    expect(r.heads).toEqual(['a'.repeat(40), 'b'.repeat(40)]);
    expect(r.ws.workdirOf(goal, '/host')).toBe('/verify/g1@bbbb');
    releaseB?.();
  });

  it('inside a wrapped call (already materialized) it neither re-materializes nor releases', async () => {
    const r = rig();
    await r.ws.prepare(goal as never);
    expect(await prepareForLock(r.ws, goal)).toBeUndefined();
    expect(r.heads).toHaveLength(1);
    expect(r.ws.materialized(goal)).toBe(true);
  });

  it('a hard failure throws mission_workspace_<code> and leaves nothing registered', async () => {
    const ws = createMissionWorkspaces({
      materialize: async () => ({ ok: false, code: 'box_state' }),
      contained: () => true,
    });
    await expect(prepareForLock(ws, goal)).rejects.toThrow('mission_workspace_box_state');
    expect(ws.materialized(goal)).toBe(false);
  });
});
