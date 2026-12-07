// Task 3.3: the circuit breaker. Real store, machine, ledger, audit and decision service; the clock is injected.
// Enforcers pinned here: `MissionCircuitBreaker.check` (standard: demote one level as `system`;
// YOLO: pause the class, send an FYI, never ask), `isClassPaused` (read by the grant gate through
// `DecideMissionCallDeps.paused`), `MissionCircuitBreaker.unpause` and the owner override of the FYI.

import type {
  BeforeToolCallPayload,
  Mission,
  MissionActionClass,
  MissionCharter,
  MissionToolMetaTable,
} from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { isClassPaused, MissionCircuitBreaker } from '../act/circuit-breaker';
import { createMissionGrantGate } from '../act/grant-gate';
import { STATIC_TOOL_META } from '../act/tool-meta';
import { createMissionStateMachine } from '../state-machine';
import { createMissionStoreView } from '../store-view';
import { MissionDecisionService, type QuestionDelivery } from '../tell/questions';
import { OPEN_CONSTITUTION } from './fixtures';
import { input, ledgerSetup, T0 } from './ledger-fixtures';

const HOUR = 60 * 60 * 1000;

function world(mode: 'standard' | 'yolo', opts: { breaker?: MissionCharter['breaker'] } = {}) {
  const s = ledgerSetup();
  const { store, audit, ledger, clock } = s;
  const { machine } = createMissionStateMachine({ store, audit });
  machine.transition('m1', { state: 'active', expectedCharterSha256: 'a'.repeat(64) }, 'web:admin');
  store.updateMission('m1', { level: 3, mode });
  const view = createMissionStoreView(store);
  const cards: QuestionDelivery[] = [];
  const questions = new MissionDecisionService({
    store: view,
    audit,
    machine,
    constitution: async () => OPEN_CONSTITUTION,
    deliver: async (_m, card) => {
      cards.push(card);
    },
  });
  const reports: string[] = [];
  const breaker = new MissionCircuitBreaker({
    store: view,
    machine,
    audit,
    questions,
    constitution: async () => OPEN_CONSTITUTION,
    charter: async () => ({ breaker: opts.breaker }),
    report: async (_m: Mission, text: string) => {
      reports.push(text);
    },
    now: () => clock.t,
  });
  let n = 0;
  const act = async (
    cls: MissionActionClass,
    state: 'done' | 'failed',
    extra: Record<string, unknown> = {},
  ) => {
    n += 1;
    await ledger.run(
      input({
        class: cls,
        toolName: cls,
        target: `t${n}`,
        reversible: false,
        undoRecipe: undefined,
        idempotencyKey: `m1:b:${cls}:t${n}`,
        ...extra,
      }),
      async () => ({ state }),
    );
    return store.listActions('m1').at(-1);
  };
  const failDeploy = () => act('deploy', 'failed');
  const events = (kind: string) => store.listEvents('m1').filter((e) => e.kind === kind);
  const mission = () => store.getMission('m1') as Mission;
  return {
    s,
    store,
    view,
    breaker,
    machine,
    act,
    failDeploy,
    events,
    mission,
    cards,
    reports,
    clock,
  };
}

const payloadOf = (e: { payloadJson: string } | undefined) =>
  JSON.parse(e?.payloadJson ?? '{}') as Record<string, unknown>;

describe('circuit breaker, standard mode', () => {
  it('2 failed deploys in 24h demote one level as system, with a level_changed event and a report card', async () => {
    const w = world('standard');
    await w.failDeploy();
    await w.failDeploy();
    const out = await w.breaker.check('m1');
    expect(out).toMatchObject({ tripped: true, mode: 'standard', demotedTo: 2 });
    expect(w.mission().level).toBe(2);
    const lc = w.events('level_changed');
    expect(lc.at(-1)?.actor).toBe('system');
    expect(payloadOf(lc.at(-1))).toMatchObject({ from: 3, to: 2 });
    expect(w.events('breaker')).toHaveLength(1);
    expect(payloadOf(w.events('breaker')[0])).toMatchObject({
      trigger: 'failed_deploys_24h',
      count: 2,
      demoted: true,
    });
    expect(w.reports).toHaveLength(1);
    expect(w.reports[0]).toMatch(/deploy/i);
    expect(w.events('question')).toHaveLength(0);
    expect(isClassPaused(w.view, 'm1', 'deploy')).toBe(false);
  });

  it('a deploy rolled back by the canary counts as a failed deploy', async () => {
    const w = world('standard');
    for (let i = 0; i < 2; i++) {
      const d = await w.act('deploy', 'done');
      await w.act('rollback', 'done', { parentActionId: d?.id });
    }
    expect(await w.breaker.check('m1')).toMatchObject({ tripped: true, demotedTo: 2 });
    expect(payloadOf(w.events('breaker')[0])).toMatchObject({ count: 2 });
  });

  it('one failed deploy does not trip', async () => {
    const w = world('standard');
    await w.failDeploy();
    expect(await w.breaker.check('m1')).toEqual({ tripped: false });
    expect(w.mission().level).toBe(3);
  });

  it('does not trip twice for the same failures, and trips again for two new ones', async () => {
    const w = world('standard');
    await w.failDeploy();
    await w.failDeploy();
    await w.breaker.check('m1');
    expect(await w.breaker.check('m1')).toEqual({ tripped: false });
    expect(w.mission().level).toBe(2);
    await w.failDeploy();
    expect(await w.breaker.check('m1')).toEqual({ tripped: false });
    await w.failDeploy();
    expect(await w.breaker.check('m1')).toMatchObject({ tripped: true, demotedTo: 1 });
    expect(w.events('breaker')).toHaveLength(2);
  });

  it('never goes below level 0: the trip is recorded, the level stays', async () => {
    const w = world('standard');
    w.store.updateMission('m1', { level: 0 });
    await w.failDeploy();
    await w.failDeploy();
    expect(await w.breaker.check('m1')).toMatchObject({ tripped: true });
    expect(w.mission().level).toBe(0);
    expect(payloadOf(w.events('breaker')[0])).toMatchObject({ demoted: false });
  });
});

describe('circuit breaker, thresholds and window', () => {
  it('reads failed_deploys_24h from the charter', async () => {
    const w = world('standard', { breaker: { failed_deploys_24h: 3 } });
    await w.failDeploy();
    await w.failDeploy();
    expect(await w.breaker.check('m1')).toEqual({ tripped: false });
    await w.failDeploy();
    expect(await w.breaker.check('m1')).toMatchObject({ tripped: true, demotedTo: 2 });
    const low = world('standard', { breaker: { failed_deploys_24h: 1 } });
    await low.failDeploy();
    expect(await low.breaker.check('m1')).toMatchObject({ tripped: true });
  });

  it('reverts_24h trips on undo and rollback actions', async () => {
    const w = world('standard', { breaker: { reverts_24h: 3 } });
    await w.act('undo', 'done');
    await w.act('rollback', 'done');
    expect(await w.breaker.check('m1')).toEqual({ tripped: false });
    await w.act('undo', 'done');
    expect(await w.breaker.check('m1')).toMatchObject({ tripped: true, demotedTo: 2 });
    expect(payloadOf(w.events('breaker')[0])).toMatchObject({
      trigger: 'reverts_24h',
      count: 3,
    });
  });

  it('counts only the last 24 hours (injected clock)', async () => {
    const w = world('standard');
    await w.failDeploy();
    await w.failDeploy();
    w.clock.t = T0 + 25 * HOUR;
    expect(await w.breaker.check('m1')).toEqual({ tripped: false });
    await w.failDeploy();
    expect(await w.breaker.check('m1')).toEqual({ tripped: false });
    await w.failDeploy();
    expect(await w.breaker.check('m1')).toMatchObject({ tripped: true });
  });
});

describe('circuit breaker, YOLO', () => {
  it('pauses the deploy class, sends an FYI, keeps merges and PRs going, and never asks', async () => {
    const w = world('yolo');
    await w.failDeploy();
    await w.failDeploy();
    const out = await w.breaker.check('m1');
    expect(out).toMatchObject({ tripped: true, mode: 'yolo', pausedClass: 'deploy' });
    expect(w.mission().level).toBe(3);
    expect(w.events('level_changed').filter((e) => e.actor === 'system')).toHaveLength(0);
    expect(w.events('question')).toHaveLength(0);
    expect(w.events('fyi')).toHaveLength(1);
    expect(w.cards.map((c) => c.kind)).toEqual(['fyi']);
    expect(w.reports).toHaveLength(0);
    expect(payloadOf(w.events('breaker')[0])).toMatchObject({ class: 'deploy', paused: true });
    expect(isClassPaused(w.view, 'm1', 'deploy')).toBe(true);
    expect(isClassPaused(w.view, 'm1', 'pr_merge')).toBe(false);
    expect(isClassPaused(w.view, 'm1', 'pr_open')).toBe(false);
  });

  it('the grant gate refuses the paused class as class_paused_by_breaker, logged tool_blocked, and lets merges and PRs through', async () => {
    const w = world('yolo');
    await w.failDeploy();
    await w.failDeploy();
    await w.breaker.check('m1');
    const meta: MissionToolMetaTable = {
      ...STATIC_TOOL_META,
      deploy: {
        effect: 'class',
        classOf: () => ({ class: 'deploy', target: 'deploy:vercel:app' }),
      },
      merge: { effect: 'class', classOf: () => ({ class: 'pr_merge', target: 'github:acme/app' }) },
      open_pr: {
        effect: 'class',
        classOf: () => ({ class: 'pr_open', target: 'github:acme/app' }),
      },
    };
    const charter = {
      id: 'm1',
      level: 3,
      mode: 'yolo',
      grant: {
        github: { org: 'acme', repos: ['app'] },
        deploy: [{ vercel: { projects: ['app'] } }],
      },
    } as unknown as MissionCharter;
    const blocked: Array<{ kind: string; payload: unknown }> = [];
    const gate = createMissionGrantGate({
      sessionMission: () => 'm1',
      guard: { check: async () => ({ ok: true, charter, mission: w.mission() }) },
      meta,
      paused: (missionId, cls) => isClassPaused(w.view, missionId, cls),
      audit: {
        append: (e) => {
          blocked.push({ kind: e.kind, payload: e.payload });
          return {} as never;
        },
      },
    });
    const call = (toolName: string) =>
      gate({ sessionId: 's', toolCallId: 'c', toolName, args: {} } as BeforeToolCallPayload);
    expect(await call('deploy')).toEqual({
      error: 'out of mission grant: class_paused_by_breaker',
    });
    expect(blocked).toHaveLength(1);
    expect(blocked[0]?.kind).toBe('tool_blocked');
    expect(blocked[0]?.payload).toMatchObject({ code: 'class_paused_by_breaker', class: 'deploy' });
    expect(await call('merge')).toEqual({});
    expect(await call('open_pr')).toEqual({});
  });

  it('does not trip twice while the class is paused', async () => {
    const w = world('yolo');
    await w.failDeploy();
    await w.failDeploy();
    await w.breaker.check('m1');
    await w.failDeploy();
    await w.failDeploy();
    expect(await w.breaker.check('m1')).toEqual({ tripped: false });
    expect(w.events('breaker')).toHaveLength(1);
  });

  it('reverts pause the most-reverted class, here a merge', async () => {
    const w = world('yolo', { breaker: { reverts_24h: 2 } });
    const a = await w.act('pr_merge', 'done');
    const b = await w.act('pr_merge', 'done');
    await w.act('undo', 'done', { parentActionId: a?.id });
    await w.act('undo', 'done', { parentActionId: b?.id });
    expect(await w.breaker.check('m1')).toMatchObject({ tripped: true, pausedClass: 'pr_merge' });
    expect(isClassPaused(w.view, 'm1', 'pr_merge')).toBe(true);
    expect(isClassPaused(w.view, 'm1', 'deploy')).toBe(false);
  });

  it('an owner un-pauses; a non-owner cannot', async () => {
    const w = world('yolo');
    await w.failDeploy();
    await w.failDeploy();
    await w.breaker.check('m1');
    expect(await w.breaker.unpause('m1', 'deploy', 'mission:auto')).toEqual({
      ok: false,
      code: 'owner_required',
    });
    expect(isClassPaused(w.view, 'm1', 'deploy')).toBe(true);
    expect(await w.breaker.unpause('m1', 'pr_merge', 'cli')).toEqual({
      ok: false,
      code: 'not_paused',
    });
    expect(await w.breaker.unpause('m1', 'deploy', 'cli')).toEqual({ ok: true });
    expect(isClassPaused(w.view, 'm1', 'deploy')).toBe(false);
  });

  it('the owner choosing "Resume" on the FYI card un-pauses (the existing override path)', async () => {
    const w = world('yolo');
    await w.failDeploy();
    await w.failDeploy();
    await w.breaker.check('m1');
    const fyi = w.events('fyi')[0];
    const questions = new MissionDecisionService({
      store: w.view,
      audit: w.s.audit,
      machine: w.machine,
      constitution: async () => OPEN_CONSTITUTION,
    });
    const res = await questions.decide({
      questionId: (fyi as { id: string }).id,
      option: 1,
      actor: 'web:admin',
    });
    expect(res).toMatchObject({ ok: true, kind: 'overridden' });
    expect(isClassPaused(w.view, 'm1', 'deploy')).toBe(false);
  });
});
