// Task 3.3 review fixes: resuming a paused class (`unpauseClass`), the cutoff a resume sets, the one-step
// cap below the charter, the atomic demotion, an owner's own reverts, and who may un-pause.
// The base cases are in circuit-breaker.test.ts; the world is breaker-fixtures.ts.

import type {
  BeforeToolCallPayload,
  MissionCharter,
  MissionToolMetaTable,
} from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  isClassPaused,
  pausedClasses,
  pausedClassesOf,
  unpauseClass,
} from '../act/circuit-breaker';
import { createMissionGrantGate } from '../act/grant-gate';
import { STATIC_TOOL_META } from '../act/tool-meta';
import { payloadOf, world } from './breaker-fixtures';

const paused = async (
  mode: 'standard' | 'yolo' = 'yolo',
  opts: Parameters<typeof world>[1] = {},
) => {
  const w = world(mode, opts);
  await w.failDeploy();
  await w.failDeploy();
  return w;
};

describe('resuming a paused class', () => {
  it('an owner resumes with unpauseClass; a non-owner and a class that is not paused are refused', async () => {
    const w = await paused();
    await w.breaker.check('m1');
    const deps = { store: w.view, audit: w.s.audit, now: () => w.clock.t };
    expect(unpauseClass(deps, 'm1', 'deploy', 'mission:auto')).toEqual({
      ok: false,
      code: 'owner_required',
    });
    expect(unpauseClass(deps, 'm1', 'pr_merge', 'cli')).toEqual({ ok: false, code: 'not_paused' });
    expect(unpauseClass(deps, 'm1', 'deploy', 'web:admin')).toEqual({ ok: true });
    expect(isClassPaused(w.view, 'm1', 'deploy')).toBe(false);
    expect(payloadOf(w.events('breaker').at(-1))).toMatchObject({
      class: 'deploy',
      paused: false,
      counted_until: w.clock.t,
    });
  });

  it('a paused class stays resumable after 20 later FYIs (no card needed)', async () => {
    const w = await paused();
    await w.breaker.check('m1');
    for (let i = 0; i < 20; i++) {
      w.s.audit.append({
        missionId: 'm1',
        kind: 'fyi',
        actor: 'mission:auto',
        payload: { key: `other:${i}`, text: `later ${i}` },
      });
    }
    const shown = w.questions.recentFyis('m1');
    expect(shown.some((f) => f.text.includes('paused after'))).toBe(false);
    expect(isClassPaused(w.view, 'm1', 'deploy')).toBe(true);
    expect(pausedClassesOf(w.store.listEvents('m1'))).toEqual([
      { class: 'deploy', label: 'Deploying', failures: 2 },
    ]);
    expect(await w.breaker.unpause('m1', 'deploy', 'cli')).toEqual({ ok: true });
    expect(isClassPaused(w.view, 'm1', 'deploy')).toBe(false);
  });

  it('a pause stands when the FYI throws, and it is still resumable', async () => {
    const w = await paused('yolo', { askThrows: true });
    await expect(w.breaker.check('m1')).rejects.toThrow('ask failed');
    expect(isClassPaused(w.view, 'm1', 'deploy')).toBe(true);
    expect(await w.breaker.unpause('m1', 'deploy', 'web:admin')).toEqual({ ok: true });
    expect(isClassPaused(w.view, 'm1', 'deploy')).toBe(false);
  });

  it('resume does not immediately re-trip on failures that piled up during the pause', async () => {
    const w = await paused();
    await w.breaker.check('m1');
    await w.failDeploy();
    await w.failDeploy();
    w.clock.t += 1000;
    await w.breaker.unpause('m1', 'deploy', 'cli');
    expect(await w.breaker.check('m1')).toEqual({ tripped: false });
    w.clock.t += 1000;
    await w.failDeploy();
    await w.failDeploy();
    expect(await w.breaker.check('m1')).toMatchObject({ tripped: true, pausedClass: 'deploy' });
  });

  it('resume of one class does not forgive the failures of another', async () => {
    const w = world('yolo', { breaker: { reverts_24h: 2 } });
    const a = await w.act('pr_merge', 'done');
    const b = await w.act('pr_merge', 'done');
    await w.failDeploy();
    await w.failDeploy();
    await w.breaker.check('m1');
    expect(isClassPaused(w.view, 'm1', 'deploy')).toBe(true);
    w.clock.t += 1000;
    await w.act('undo', 'done', { parentActionId: a?.id });
    await w.act('undo', 'done', { parentActionId: b?.id });
    await w.breaker.unpause('m1', 'deploy', 'cli');
    expect(await w.breaker.check('m1')).toMatchObject({ tripped: true, pausedClass: 'pr_merge' });
  });
});

describe('who may un-pause', () => {
  const fyiOf = (w: Awaited<ReturnType<typeof paused>>) => w.events('fyi')[0] as { id: string };

  it('a non-owner decide on a breaker FYI is refused and the class stays paused', async () => {
    const w = await paused();
    await w.breaker.check('m1');
    const res = await w.questions.decide({
      questionId: fyiOf(w).id,
      option: 1,
      actor: 'mission:m1',
    });
    expect(res).toEqual({ ok: false, code: 'owner_required' });
    expect(isClassPaused(w.view, 'm1', 'deploy')).toBe(true);
  });

  it('auto_closed does not unpause', async () => {
    const w = await paused();
    await w.breaker.check('m1');
    w.s.audit.append({
      missionId: 'm1',
      kind: 'decision',
      actor: 'web:admin',
      parentId: fyiOf(w).id,
      payload: { code: 'auto_closed', option: 1 },
    });
    expect(isClassPaused(w.view, 'm1', 'deploy')).toBe(true);
  });

  it('an override counts only from an owner actor on an FYI written by mission:auto', async () => {
    const w = await paused();
    await w.breaker.check('m1');
    // A forged FYI by a mission actor, and an override of the real FYI by a non-owner.
    const forged = w.s.audit.append({
      missionId: 'm1',
      kind: 'fyi',
      actor: 'mission:m1',
      payload: { key: 'breaker:deploy:reverts_24h:x', text: 'forged' },
    });
    w.s.audit.append({
      missionId: 'm1',
      kind: 'decision',
      actor: 'web:admin',
      parentId: forged.id,
      payload: { code: 'override', option: 1 },
    });
    w.s.audit.append({
      missionId: 'm1',
      kind: 'decision',
      actor: 'mission:m1',
      parentId: fyiOf(w).id,
      payload: { code: 'override', option: 1 },
    });
    expect([...pausedClasses(w.store.listEvents('m1')).keys()]).toEqual(['deploy']);
  });

  it('a paused:false event from a non-owner actor does not resume', async () => {
    const w = await paused();
    await w.breaker.check('m1');
    w.s.audit.append({
      missionId: 'm1',
      kind: 'breaker',
      actor: 'mission:m1',
      payload: { class: 'deploy', paused: false },
    });
    expect(isClassPaused(w.view, 'm1', 'deploy')).toBe(true);
  });

  it('a throwing paused dependency is a gate_error', async () => {
    const meta: MissionToolMetaTable = {
      ...STATIC_TOOL_META,
      deploy: {
        effect: 'class',
        classOf: () => ({ class: 'deploy', target: 'deploy:vercel:app' }),
      },
    };
    const charter = {
      id: 'm1',
      level: 3,
      mode: 'yolo',
      grant: { deploy: [{ vercel: { projects: ['app'] } }] },
    } as unknown as MissionCharter;
    const w = world('yolo');
    const logged: Array<{ kind: string; payload: unknown }> = [];
    const gate = createMissionGrantGate({
      sessionMission: () => 'm1',
      guard: { check: async () => ({ ok: true, charter, mission: w.mission() }) },
      meta,
      contained: () => true,
      paused: () => {
        throw new Error('events unreadable');
      },
      audit: {
        append: (e) => {
          logged.push({ kind: e.kind, payload: e.payload });
          return {} as never;
        },
      },
    });
    const out = await gate({
      sessionId: 's',
      toolCallId: 'c',
      toolName: 'deploy',
      args: {},
    } as BeforeToolCallPayload);
    expect(out).toEqual({ error: 'out of mission grant: gate_error' });
    expect(logged[0]).toMatchObject({ kind: 'tool_blocked', payload: { code: 'gate_error' } });
  });
});

describe('deferDelivery', () => {
  it('stores the FYI now and sends the card only when the queue runs', async () => {
    const w = world('yolo');
    const queue: Array<() => Promise<void>> = [];
    await w.questions.deferDelivery(queue).ask({
      missionId: 'm1',
      text: 'Deploying is paused',
      options: [{ label: 'Keep paused' }, { label: 'Resume' }],
      recommended: 0,
    });
    expect(w.events('fyi')).toHaveLength(1);
    expect(w.cards).toEqual([]);
    for (const send of queue) await send();
    expect(w.cards.map((c) => c.kind)).toEqual(['fyi']);
  });
});

describe('the demotion', () => {
  it('a second trip below charter-1 does not demote again; an owner moving back to the charter re-arms it', async () => {
    const w = world('standard', { charterLevel: 3 });
    await w.failDeploy();
    await w.failDeploy();
    expect(await w.breaker.check('m1')).toMatchObject({ tripped: true, demotedTo: 2 });
    await w.failDeploy();
    await w.failDeploy();
    expect(await w.breaker.check('m1')).toMatchObject({ tripped: true, demotedTo: null });
    expect(w.mission().level).toBe(2);
    expect(w.events('level_changed').filter((e) => e.actor === 'system')).toHaveLength(1);
    expect(payloadOf(w.events('breaker')[1])).toMatchObject({ demoted: false, capped: true });
    expect(w.reports.at(-1)).toMatch(/stays at level 2/);
    // The owner promotes back to the charter level; the next trip demotes again.
    w.store.updateMission('m1', { level: 3 });
    await w.failDeploy();
    await w.failDeploy();
    expect(await w.breaker.check('m1')).toMatchObject({ tripped: true, demotedTo: 2 });
  });

  it('a failed append leaves the level unchanged (one transaction)', async () => {
    const w = world('standard', { atomic: true, failAppendKind: 'breaker' });
    await w.failDeploy();
    await w.failDeploy();
    await expect(w.breaker.check('m1')).rejects.toThrow('append failed');
    expect(w.mission().level).toBe(3);
    expect(w.events('level_changed').filter((e) => e.actor === 'system')).toHaveLength(0);
  });
});

describe("an owner's own reverts", () => {
  it('reverts by an owner actor do not count toward reverts_24h', async () => {
    const w = world('standard', { breaker: { reverts_24h: 3 } });
    for (let i = 0; i < 3; i++) await w.act('undo', 'done', { actor: 'cli' });
    expect(await w.breaker.check('m1')).toEqual({ tripped: false });
    for (let i = 0; i < 3; i++) await w.act('undo', 'done');
    expect(await w.breaker.check('m1')).toMatchObject({ tripped: true });
  });

  it("the owner's rollback does not mark its deploy as failed", async () => {
    const w = world('standard');
    for (let i = 0; i < 2; i++) {
      const d = await w.act('deploy', 'done');
      await w.act('rollback', 'done', { parentActionId: d?.id, actor: 'cli' });
    }
    expect(await w.breaker.check('m1')).toEqual({ tripped: false });
  });

  it('a counted rollback also marks its parent deploy as counted', async () => {
    const w = world('standard', { breaker: { failed_deploys_24h: 10, reverts_24h: 2 } });
    const parents: string[] = [];
    for (let i = 0; i < 2; i++) {
      const d = await w.act('deploy', 'done');
      parents.push(d?.id ?? '');
      await w.act('rollback', 'done', { parentActionId: d?.id });
    }
    expect(await w.breaker.check('m1')).toMatchObject({ tripped: true });
    const ids = payloadOf(w.events('breaker')[0]).action_ids as string[];
    for (const p of parents) expect(ids).toContain(p);
  });
});
