// Task 2.6a review fixes: what an approval is bound to (B1, S1, S2), the version lock and its
// approval in one transaction (S6), one park per question (S7), refused taps (S8) and the
// small hardening items. Enforcers: `approvalText`, `MissionDecisionService` (ask, decide,
// takeApproval, recordRefusedTap), `MissionVersions.advance`.

import type { MissionActor } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { argsShaOf } from '../act/approval-text';
import { MissionVersions, versionKey } from '../act/versions';
import { MissionDecisionService, type QuestionDelivery } from '../tell/questions';
import { OPEN_CONSTITUTION } from './fixtures';
import { type World, world } from './question-fixtures';

const OWNER: MissionActor = 'web:admin';
const CHAT_OWNER = 'owner:slack:U1' as MissionActor;
const CMD = { command: 'rm -rf build/output' };

async function started(itemOf = 'item-a', deliver?: (c: QuestionDelivery) => void) {
  const w = world('standard', {
    itemOf: async () => itemOf,
    ...(deliver ? { deliver: async (_m, c) => deliver(c) } : {}),
  });
  w.addAdopted('item-a');
  w.addAdopted('item-b');
  await w.runner.tick();
  return w;
}

const claimOf = (tool: string, args: Record<string, unknown>, itemId?: string) => ({
  tool,
  argsSha: argsShaOf(tool, args),
  ...(itemId ? { itemId } : {}),
});

/** Asks about `args`, answers yes as the owner, and returns the question key. */
async function approved(w: World, args: Record<string, unknown> = CMD) {
  await w.decider.answer(w.call('terminal', args), 'force push');
  const q = w.questions.open('m1').at(-1);
  await w.questions.decide({ questionId: q?.id ?? '', option: 0, actor: OWNER });
  return q?.key ?? '';
}

describe('B1: the question shows what will run', () => {
  it('stores the command and the args hash in the question text', async () => {
    const w = await started();
    await w.decider.answer(w.call('terminal', CMD), 'force push');
    const q = w.questions.open('m1')[0];
    expect(q?.text).toContain('rm -rf build/output');
    expect(q?.text).toContain(`Args sha: ${argsShaOf('terminal', CMD).slice(0, 12)}`);
    expect(q?.argsSha).toBe(argsShaOf('terminal', CMD).slice(0, 12));
  });

  it('shows the amount and every other argument too', async () => {
    const w = await started();
    await w.decider.answer(w.call('terminal', { command: 'ls', usd: 42, note: 'a\nb' }), 'spend');
    expect(w.questions.open('m1')[0]?.text).toContain('usd: 42');
    expect(w.questions.open('m1')[0]?.text).toContain('note: "a\\nb"');
  });

  it('a request too long for a card is approved on the web or in the CLI only', async () => {
    const sent: QuestionDelivery[] = [];
    const w = await started('item-a', (c) => sent.push(c));
    await w.decider.answer(w.call('terminal', { command: `echo ${'x'.repeat(400)}` }), 'long');
    const q = w.questions.open('m1')[0];
    expect(q?.webOnly).toBe(true);
    expect(sent[0]).toMatchObject({ kind: 'question', hideOptions: [0] });
    const id = q?.id ?? '';
    expect(await w.questions.decide({ questionId: id, option: 0, actor: CHAT_OWNER })).toEqual({
      ok: false,
      code: 'web_only',
    });
    expect(w.questions.open('m1')).toHaveLength(1);
    expect(await w.questions.decide({ questionId: id, option: 0, actor: 'cli' })).toMatchObject({
      ok: true,
    });
  });

  it('a chat owner may still decline a web-only question', async () => {
    const w = await started();
    await w.decider.answer(w.call('terminal', { command: 'y'.repeat(400) }), 'long');
    const id = w.questions.open('m1')[0]?.id ?? '';
    expect(
      await w.questions.decide({ questionId: id, option: 1, actor: CHAT_OWNER }),
    ).toMatchObject({ ok: true, kind: 'answered' });
  });

  it('a request too long to store whole can never be approved', async () => {
    const w = await started();
    const args = { command: 'z'.repeat(5000) };
    await w.decider.answer(w.call('terminal', args), 'huge');
    const q = w.questions.open('m1')[0];
    expect(q?.options.some((o) => o.approve === true)).toBe(false);
    await w.questions.decide({ questionId: q?.id ?? '', option: 0, actor: OWNER });
    expect(w.questions.takeApproval('m1', q?.key ?? '', claimOf('terminal', args, 'item-a'))).toBe(
      false,
    );
  });
});

describe('S1: an approval is bound to the call, the item, the grant and 24 hours', () => {
  it('allows the exact call once', async () => {
    const w = await started();
    const key = await approved(w);
    const claim = claimOf('terminal', CMD, 'item-a');
    expect(w.questions.takeApproval('m1', key, claim)).toBe(true);
    expect(w.questions.takeApproval('m1', key, claim)).toBe(false);
  });

  it('refuses another tool, other arguments, another item or no item', async () => {
    const w = await started();
    const key = await approved(w);
    expect(w.questions.takeApproval('m1', key, claimOf('process_start', CMD, 'item-a'))).toBe(
      false,
    );
    expect(
      w.questions.takeApproval('m1', key, claimOf('terminal', { command: 'rm -rf /' }, 'item-a')),
    ).toBe(false);
    expect(w.questions.takeApproval('m1', key, claimOf('terminal', CMD, 'item-b'))).toBe(false);
    expect(w.questions.takeApproval('m1', key, claimOf('terminal', CMD))).toBe(false);
    expect(w.questions.takeApproval('m1', key)).toBe(false);
    expect(w.questions.takeApproval('m1', key, claimOf('terminal', CMD, 'item-a'))).toBe(true);
  });

  it('expires 24 hours after the owner said yes', async () => {
    const w = await started();
    const key = await approved(w);
    w.clock.now = new Date(w.clock.now.getTime() + 25 * 3_600_000);
    expect(w.questions.takeApproval('m1', key, claimOf('terminal', CMD, 'item-a'))).toBe(false);
  });

  it('is void once the grant changed after it was asked', async () => {
    const w = await started();
    const key = await approved(w);
    const bumped = new MissionDecisionService({
      store: {
        ...w.h.view,
        getMission: (id) => {
          const m = w.h.view.getMission(id);
          return m === null ? null : { ...m, grantVersion: m.grantVersion + 1 };
        },
      },
      audit: w.h.audit,
      machine: w.h.machine,
      constitution: async () => OPEN_CONSTITUTION,
    });
    expect(bumped.takeApproval('m1', key, claimOf('terminal', CMD, 'item-a'))).toBe(false);
    expect(w.questions.takeApproval('m1', key, claimOf('terminal', CMD, 'item-a'))).toBe(true);
  });

  it('expires when its item closes unused', async () => {
    const w = await started();
    const key = await approved(w);
    w.h.store.setBacklogState('item-a', 'done');
    expect(w.questions.takeApproval('m1', key, claimOf('terminal', CMD, 'item-a'))).toBe(false);
  });
});

describe('S7: only the question that parked an item resumes it', () => {
  it('two open questions on one item: it resumes after the last one', async () => {
    const w = await started();
    await w.decider.answer(w.call('terminal', { command: 'one' }), 'a');
    await w.decider.answer(w.call('terminal', { command: 'two' }), 'b');
    const [first, second] = w.questions.open('m1');
    expect(first?.parked && second?.parked).toBe(true);
    await w.questions.decide({ questionId: first?.id ?? '', option: 0, actor: OWNER });
    expect(w.h.store.listBacklog('m1', 'parked').map((i) => i.id)).toEqual(['item-a']);
    await w.questions.decide({ questionId: second?.id ?? '', option: 0, actor: OWNER });
    expect(w.h.store.listBacklog('m1', 'parked')).toEqual([]);
    expect(w.h.store.listBacklog('m1', 'adopted').map((i) => i.id)).toEqual(['item-a']);
  });

  it('an item parked by something else is not resumed by an answer', async () => {
    const w = await started();
    w.h.machine.parkBacklogForQuestion('m1', 'item-a', 'mission:m1');
    await w.decider.answer(w.call('terminal', CMD), 'force push');
    expect(w.questions.open('m1')[0]?.parked).toBe(false);
    await w.questions.decide({
      questionId: w.questions.open('m1')[0]?.id ?? '',
      option: 0,
      actor: OWNER,
    });
    expect(w.h.store.listBacklog('m1', 'parked').map((i) => i.id)).toEqual(['item-a']);
  });
});

describe('S8: one refused-tap row per question and user', () => {
  it('writes the first tap of a user and nothing for the repeats', async () => {
    const w = await started();
    await w.decider.answer(w.call('terminal', CMD), 'force push');
    const id = w.questions.open('m1')[0]?.id ?? '';
    const tap = (userId: string) =>
      w.questions.recordRefusedTap({ questionId: id, platform: 'slack', userId });
    expect(tap('U9')).not.toBeNull();
    expect(tap('U9')).toBeNull();
    expect(tap('U9')).toBeNull();
    expect(tap('U8')).not.toBeNull();
    const rows = w.h.store
      .listEvents('m1')
      .filter((e) => e.payloadJson.includes('non_owner_tap_refused'));
    expect(rows).toHaveLength(2);
  });

  it('a pause tap is one row per user too', async () => {
    const w = await started();
    const tap = () =>
      w.questions.recordRefusedTap({ missionId: 'm1', platform: 'slack', userId: 'U9' });
    expect(tap()).not.toBeNull();
    expect(tap()).toBeNull();
  });
});

describe('hardening', () => {
  it('a recommended option that is not an integer falls back to the default', async () => {
    const w = world('yolo');
    const r = await w.questions.ask({
      missionId: 'm1',
      text: 'x?',
      options: [{ label: 'a' }, { label: 'b', approve: true }],
      recommended: 0.5,
    });
    expect(r).toMatchObject({ kind: 'fyi', applied: 1 });
  });

  it('takeApproval runs inside one transaction', async () => {
    let depth = 0;
    let seen = 0;
    const w = world('standard');
    const svc = new MissionDecisionService({
      store: w.h.view,
      audit: w.h.audit,
      machine: w.h.machine,
      constitution: async () => OPEN_CONSTITUTION,
      atomic: (fn) => {
        depth++;
        seen = Math.max(seen, depth);
        try {
          return fn();
        } finally {
          depth--;
        }
      },
    });
    svc.takeApproval('m1', 'k');
    expect(seen).toBe(1);
  });

  it('two version ids that clip alike get different keys', () => {
    const long = 'a'.repeat(30);
    expect(versionKey(`${long}1`, 'sha')).not.toBe(versionKey(`${long}2`, 'sha'));
    expect(versionKey('v1', 'sha-a')).not.toBe(versionKey('v1', 'sha-b'));
    expect(versionKey(`${long}1`, 'sha').length).toBeLessThanOrEqual(64);
  });
});

const V0 = { id: 'v0', done_when: 'sign-up works' };
const V1 = { id: 'v1', done_when: 'payments work' };

function versionWorld(mode: 'standard' | 'yolo', doneWhen = V1.done_when) {
  const w = world(mode, { versions: [V0, { id: 'v1', done_when: doneWhen }] });
  w.h.store.insertVersion({
    missionId: 'm1',
    versionId: 'v0',
    ordinal: 0,
    title: 'v0',
    doneWhenMd: V0.done_when,
  });
  w.h.store.setVersionState('m1', 'v0', 'achieved');
  w.h.store.insertVersion({
    missionId: 'm1',
    versionId: 'v1',
    ordinal: 1,
    title: 'v1',
    doneWhenMd: doneWhen,
  });
  const versions = (lockFails = 0) => {
    let left = lockFails;
    return new MissionVersions({
      store: {
        ...w.h.view,
        lockVersionSpec: (m, v, s) => {
          if (left-- > 0) throw new Error('disk full');
          return w.h.view.lockVersionSpec(m, v, s);
        },
      },
      audit: w.h.audit,
      questions: w.questions,
      constitution: async () => OPEN_CONSTITUTION,
      atomic: (fn) => w.h.store.atomic(fn),
      // v1 is after v0, so it needs a premortem to lock (`version-premortem.test.ts`).
      premortem: {
        draft: async () => ({
          risks: [{ id: 'r1', text: 'payments double charge', checkIds: ['c1'] }],
          checks: [{ id: 'c1', text: 'a retried payment charges once' }],
        }),
      },
    });
  };
  return { ...w, versions };
}

describe('S2: a version sign-off is bound to its spec', () => {
  it('stores the spec hash and the full done-when; the lock needs that hash', async () => {
    const w = versionWorld('standard');
    await w.versions().advance(w.h.mission(), w.c);
    const q = w.questions.open('m1')[0];
    expect(q?.text).toContain('payments work');
    expect(q?.key).toMatch(/^version:v1:[0-9a-f]{16}$/);
    const spec = JSON.parse(
      w.h.store.listEvents('m1').find((e) => e.kind === 'question')?.payloadJson ?? '{}',
    );
    expect(spec.spec_sha256).toMatch(/^[0-9a-f]{64}$/);
    await w.questions.decide({ questionId: q?.id ?? '', option: 0, actor: OWNER });
    expect(w.questions.takeApproval('m1', q?.key ?? '', { specSha256: 'f'.repeat(64) })).toBe(
      false,
    );
    await w.versions().advance(w.h.mission(), w.c);
    expect(w.h.store.getVersion('m1', 'v1')?.specSha256).toBe(spec.spec_sha256);
    expect(w.h.store.getVersion('m1', 'v1')?.state).toBe('locked');
  });

  it('a done-when too long for a card is approved on the web only', async () => {
    const w = versionWorld('standard', `ships ${'everything '.repeat(40)}`);
    await w.versions().advance(w.h.mission(), w.c);
    const q = w.questions.open('m1')[0];
    expect(q?.webOnly).toBe(true);
    expect(
      await w.questions.decide({ questionId: q?.id ?? '', option: 0, actor: CHAT_OWNER }),
    ).toEqual({ ok: false, code: 'web_only' });
  });

  it('a bearer key (via) as web:admin cannot approve a web_only question; the cookie can', async () => {
    const w = versionWorld('standard', `ships ${'everything '.repeat(40)}`);
    await w.versions().advance(w.h.mission(), w.c);
    const q = w.questions.open('m1')[0];
    expect(q?.webOnly).toBe(true);
    expect(
      await w.questions.decide({
        questionId: q?.id ?? '',
        option: 0,
        actor: OWNER,
        via: { keyId: 'key-1' },
      }),
    ).toEqual({ ok: false, code: 'web_only' });
    expect(
      await w.questions.decide({ questionId: q?.id ?? '', option: 0, actor: OWNER }),
    ).toMatchObject({ ok: true });
  });

  it('records the bearer key id in the decision payload', async () => {
    const w = versionWorld('standard');
    await w.versions().advance(w.h.mission(), w.c);
    const q = w.questions.open('m1')[0];
    const r = await w.questions.decide({
      questionId: q?.id ?? '',
      option: 0,
      actor: OWNER,
      via: { keyId: 'key-1' },
    });
    expect(r).toMatchObject({ ok: true });
    const row = w.h.store
      .listEvents('m1')
      .find((e) => e.kind === 'decision' && e.parentId === q?.id);
    expect(JSON.parse(row?.payloadJson ?? '{}')).toMatchObject({ via: { keyId: 'key-1' } });
  });
});

describe('S6: the lock and the approval are one transaction', () => {
  it('a lock that fails leaves the approval unused, and the next tick locks', async () => {
    const w = versionWorld('standard');
    await w.versions().advance(w.h.mission(), w.c);
    await w.questions.decide({
      questionId: w.questions.open('m1')[0]?.id ?? '',
      option: 0,
      actor: OWNER,
    });
    const failing = w.versions(1);
    await expect(failing.advance(w.h.mission(), w.c)).rejects.toThrow('disk full');
    expect(w.h.store.listEvents('m1').some((e) => e.payloadJson.includes('approval_used'))).toBe(
      false,
    );
    expect(w.h.store.getVersion('m1', 'v1')?.state).toBe('draft');
    expect(await failing.advance(w.h.mission(), w.c)).toEqual({ locked: 'v1' });
  });

  it('under YOLO a lock that failed is retried without a second FYI', async () => {
    const w = versionWorld('yolo');
    const failing = w.versions(1);
    await expect(failing.advance(w.h.mission(), w.c)).rejects.toThrow('disk full');
    expect(await failing.advance(w.h.mission(), w.c)).toEqual({ locked: 'v1' });
    expect(w.h.store.listEvents('m1').filter((e) => e.kind === 'fyi')).toHaveLength(1);
  });
});

describe('S4: the owner overrides a YOLO version sign-off', () => {
  it('"Not yet" un-locks a version that has not started, and it is not locked again', async () => {
    const w = versionWorld('yolo');
    const v = w.versions();
    await v.advance(w.h.mission(), w.c);
    const fyi = w.questions.recentFyis('m1')[0];
    expect(w.h.store.getVersion('m1', 'v1')?.state).toBe('locked');
    const r = await w.questions.decide({ questionId: fyi?.id ?? '', option: 1, actor: OWNER });
    expect(r).toMatchObject({ ok: true, kind: 'overridden', note: 'unlocked' });
    expect(w.h.store.getVersion('m1', 'v1')?.state).toBe('draft');
    await v.advance(w.h.mission(), w.c);
    expect(w.h.store.getVersion('m1', 'v1')?.state).toBe('draft');
    expect(w.h.store.listEvents('m1').filter((e) => e.kind === 'fyi')).toHaveLength(1);
    expect(w.questions.recentFyis('m1')[0]?.overridden).toBe(true);
  });

  it('a version that already runs is not un-locked, and the answer says so', async () => {
    const w = versionWorld('yolo');
    await w.versions().advance(w.h.mission(), w.c);
    w.h.store.setVersionState('m1', 'v1', 'in_progress');
    const fyi = w.questions.recentFyis('m1')[0];
    const r = await w.questions.decide({ questionId: fyi?.id ?? '', option: 'undo', actor: OWNER });
    expect(r).toMatchObject({ ok: true, kind: 'overridden', note: 'already_started' });
    expect(w.h.store.getVersion('m1', 'v1')?.state).toBe('in_progress');
  });
});

describe('an FYI override onto an approve option follows the same card-fit rule', () => {
  const ask = async (text: string) => {
    const w = world('yolo');
    await w.questions.ask({
      missionId: 'm1',
      text,
      options: [{ label: 'Keep it' }, { label: 'Allow it', approve: true }],
      recommended: 0,
    });
    return { w, fyi: w.questions.recentFyis('m1')[0]?.id ?? '' };
  };

  it('an FYI undo onto an approve option of over-long text is refused from a chat tap and allowed from web', async () => {
    const { w, fyi } = await ask(`Pick a store. ${'details '.repeat(80)}`);
    expect(await w.questions.decide({ questionId: fyi, option: 1, actor: CHAT_OWNER })).toEqual({
      ok: false,
      code: 'web_only',
    });
    expect(w.questions.recentFyis('m1')[0]?.overridden).toBe(false);
    expect(await w.questions.decide({ questionId: fyi, option: 1, actor: OWNER })).toMatchObject({
      ok: true,
      kind: 'overridden',
    });
  });

  it('a short FYI is still overridden from a chat tap', async () => {
    const { w, fyi } = await ask('Pick a store');
    expect(
      await w.questions.decide({ questionId: fyi, option: 1, actor: CHAT_OWNER }),
    ).toMatchObject({ ok: true });
  });
});
