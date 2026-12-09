import { createHash } from 'node:crypto';
import type { Constitution, MissionActor } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { MissionCharterService } from '../charter-service';
import { MissionRunner } from '../runner';
import { MAX_REASON_CHARS } from '../state-machine';
import { charterDoc, DATA_DIR, fakeProbes, OPEN_CONSTITUTION, OWNER, yamlOf } from './fixtures';
import { realSetup, thrown } from './real-fixtures';

const MODEL: MissionActor = 'mission:m1';
const sha = (t: string) => createHash('sha256').update(t).digest('hex');
const doc = (over: Record<string, unknown> = {}) =>
  yamlOf(
    charterDoc({
      id: 'm1',
      workspace: { provider: 'e2b' },
      grant: { spend: { usd_per_day: 5 } },
      ...over,
    }),
  );
const KEY = `sk-ant-api03-${'A1b2C3d4'.repeat(11)}`;

async function active(over: Record<string, unknown> = {}, s = realSetup()) {
  const r = await s.service.save({ yaml: doc(over), actor: OWNER });
  if (!r.ok) throw new Error(`setup: ${r.code} ${r.message}`);
  s.machine.transition(
    'm1',
    { state: 'active', expectedCharterSha256: s.row().charterSha256 },
    'cli',
  );
  return s;
}

/** A charter service and a runner that share the stack but read the charter file through a hookable storage. */
function rig(constitution: () => Constitution = () => OPEN_CONSTITUTION) {
  const s = realSetup();
  let hook: (() => Promise<void>) | null = null;
  let busy = false;
  const racy = new Proxy(s.storage, {
    get: (t, k) => {
      if (k !== 'read') {
        const v = Reflect.get(t, k);
        return typeof v === 'function' ? v.bind(t) : v;
      }
      return async (p: string) => {
        const text = await t.read(p);
        if (hook && !busy) {
          busy = true;
          try {
            await hook();
          } finally {
            busy = false;
          }
        }
        return text;
      };
    },
  });
  const mk = (storage: typeof s.storage) =>
    new MissionCharterService({
      maxAvailableLevel: 4,
      storage,
      dataDir: DATA_DIR,
      store: s.view,
      audit: s.audit,
      machine: s.machine,
      charterPort: s.charterPort,
      constitution: async () => constitution(),
      probes: fakeProbes(),
      defaultSandboxProvider: async () => 'e2b',
      now: () => new Date('2026-12-01T00:00:00Z'),
    });
  const other = mk(s.storage);
  const runner = new MissionRunner({
    store: s.view,
    machine: s.machine,
    audit: s.audit,
    charters: mk(racy as typeof s.storage),
    constitution: async () => constitution(),
    goals: { create: async () => ({ id: 'g' }) },
    estimateUsd: () => 1,
    onError: () => {},
  });
  return { s, other, runner, setHook: (h: (() => Promise<void>) | null) => (hook = h) };
}

describe('SF-3: a refused save restores the old file only while the row still carries it', () => {
  it('an owner narrowing that lands during a lost model save is not undone on disk', async () => {
    const s = realSetup();
    let before: (() => Promise<void>) | null = null;
    const racy = new Proxy(s.storage, {
      get: (t, k) => {
        if (k !== 'writeAtomic') {
          const v = Reflect.get(t, k);
          return typeof v === 'function' ? v.bind(t) : v;
        }
        return async (p: string, text: string) => {
          const f = before;
          before = null;
          if (f) await f();
          return t.writeAtomic(p, text);
        };
      },
    });
    const mk = (storage: typeof s.storage) =>
      new MissionCharterService({
        maxAvailableLevel: 4,
        storage,
        dataDir: DATA_DIR,
        store: s.view,
        audit: s.audit,
        machine: s.machine,
        charterPort: s.charterPort,
        constitution: async () => OPEN_CONSTITUTION,
        probes: fakeProbes(),
        defaultSandboxProvider: async () => 'e2b',
        now: () => new Date('2026-12-01T00:00:00Z'),
      });
    const procA = mk(racy as typeof s.storage);
    const procB = mk(s.storage);
    const wide = doc({
      level: 3,
      mode: 'yolo',
      grant: { spend: { usd_per_day: 9 }, services: ['a', 'b'] },
    });
    await procB.save({ yaml: wide, actor: OWNER });
    s.machine.transition(
      'm1',
      { state: 'active', expectedCharterSha256: s.row().charterSha256 },
      'cli',
    );
    const narrow = doc({ level: 1, mode: 'standard', grant: { spend: { usd_per_day: 1 } } });
    let bRes: Awaited<ReturnType<typeof procB.save>> | undefined;
    before = async () => {
      bRes = await procB.save({ yaml: narrow, actor: OWNER, expectedCharterSha256: sha(wide) });
    };
    const aRes = await procA.save({
      yaml: doc({
        level: 3,
        mode: 'yolo',
        grant: { spend: { usd_per_day: 9 }, services: ['a', 'b'] },
        outcome: 'harmless outcome edit',
      }),
      actor: { id: MODEL },
      expectedCharterSha256: sha(wide),
    });
    expect(bRes?.ok).toBe(true);
    expect(aRes).toMatchObject({ ok: false, code: 'charter_conflict' });
    const file = await s.storage.read(s.row().charterPath);
    // The wide original must not come back over the owner's narrowing.
    expect(file).not.toBe(wide);
    expect(s.row()).toMatchObject({ level: 1, mode: 'standard', charterSha256: sha(narrow) });
    // The file and the row disagree now, so the tick pauses it instead of running on a wide file.
    await s.runner.tick();
    expect(s.row()).toMatchObject({
      state: 'paused',
      pausedReasonCode: 'charter_changed_outside_service',
    });
  });
});

describe('SF-5: reason text is redacted first, then cut on code points', () => {
  it('a secret in a reason never reaches the row or the event', async () => {
    const s = await active();
    s.machine.transition(
      'm1',
      { state: 'paused', pausedReason: { code: 'owner_paused', message: `leaked ${KEY}` } },
      'cli',
    );
    expect(s.row().pausedReason).not.toContain(KEY);
    expect(s.store.listEvents('m1').some((e) => e.payloadJson.includes(KEY))).toBe(false);
  });

  it('a key that straddles the cut is redacted whole, not half-kept', async () => {
    const s = await active();
    s.machine.transition(
      'm1',
      { state: 'paused', pausedReason: { code: 'owner_paused', message: 'x'.repeat(480) } },
      'cli',
    );
    s.machine.transition(
      'm1',
      { pausedReason: { code: 'owner_paused', message: `${'x'.repeat(480)} ${KEY}` } },
      'cli',
    );
    const reason = s.row().pausedReason ?? '';
    expect(reason).not.toContain('sk-ant');
    expect(reason).not.toContain('A1b2C3d4');
    expect(Array.from(reason).length).toBeLessThanOrEqual(MAX_REASON_CHARS);
    const last = s.store.listEvents('m1').at(-1);
    expect(last?.payloadJson).not.toContain('A1b2C3d4');
  });

  it('a cut never splits a surrogate pair', async () => {
    const s = await active();
    s.machine.transition(
      'm1',
      {
        state: 'paused',
        pausedReason: { code: 'owner_paused', message: `${'y'.repeat(499)}😀tail` },
      },
      'cli',
    );
    const reason = s.row().pausedReason ?? '';
    expect(reason).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );
    expect(reason.endsWith('😀')).toBe(true);
    expect(Array.from(reason)).toHaveLength(MAX_REASON_CHARS);
  });

  it('file-controlled text that reaches a pause through revalidate is redacted in the row', async () => {
    const s = await active();
    await s.storage.writeAtomic(s.row().charterPath, doc({ personality: KEY }));
    await s.runner.tick();
    expect(s.row().state).toBe('paused');
    expect(s.row().pausedReason ?? '').not.toContain(KEY);
  });
});

describe('SF-6: a mission kept stale pauses after 5 ticks', () => {
  /** Every charter read triggers a harmless non-owner edit, so the check never sees a settled row. */
  function staleRig() {
    const r = rig();
    let i = 0;
    const hookOn = () =>
      r.setHook(async () => {
        const cur = (await r.s.storage.read(r.s.row().charterPath)) ?? '';
        await r.other.save({
          yaml: doc({ outcome: `harmless outcome edit number ${++i}` }),
          actor: { id: MODEL },
          expectedCharterSha256: sha(cur),
        });
      });
    return { ...r, hookOn, hookOff: () => r.setHook(null) };
  }

  it('each stale tick records an fyi, and the fifth pauses as system with charter_invalid', async () => {
    const r = staleRig();
    await r.other.save({ yaml: doc(), actor: OWNER });
    r.s.machine.transition(
      'm1',
      { state: 'active', expectedCharterSha256: r.s.row().charterSha256 },
      'cli',
    );
    r.hookOn();
    const before = r.s.store.listEvents('m1').length;
    const outcomes: Array<string | undefined> = [];
    for (let t = 0; t < 5; t++) outcomes.push((await r.runner.tick()).missions[0]?.outcome);
    expect(outcomes.slice(0, 4)).toEqual(['stale', 'stale', 'stale', 'stale']);
    expect(outcomes[4]).toBe('paused_charter');
    const fresh = r.s.store.listEvents('m1').slice(before);
    const stale = fresh.filter((e) => e.kind === 'fyi' && e.payloadJson.includes('stale_tick'));
    expect(stale).toHaveLength(5);
    expect(stale.every((e) => e.actor === 'system')).toBe(true);
    expect(r.s.row()).toMatchObject({ state: 'paused', pausedReasonCode: 'charter_invalid' });
    const pause = fresh.find((e) => e.kind === 'state_changed' && e.payloadJson.includes('paused'));
    expect(pause?.actor).toBe('system');
  });

  it('a clean tick resets the count', async () => {
    const r = staleRig();
    await r.other.save({ yaml: doc(), actor: OWNER });
    r.s.machine.transition(
      'm1',
      { state: 'active', expectedCharterSha256: r.s.row().charterSha256 },
      'cli',
    );
    r.hookOn();
    for (let t = 0; t < 4; t++) await r.runner.tick();
    r.hookOff();
    expect((await r.runner.tick()).missions[0]?.outcome).toBe('shadow');
    r.hookOn();
    for (let t = 0; t < 4; t++) expect((await r.runner.tick()).missions[0]?.outcome).toBe('stale');
    expect(r.s.row().state).toBe('active');
  });
});

describe('N-2: expected_sha_required comes before a reassign pause', () => {
  it('a non-owner save without a sha for another personality is refused and pauses nothing', async () => {
    const s = realSetup();
    const service = new MissionCharterService({
      maxAvailableLevel: 4,
      storage: s.storage,
      dataDir: DATA_DIR,
      store: s.view,
      audit: s.audit,
      machine: s.machine,
      charterPort: s.charterPort,
      constitution: async () => OPEN_CONSTITUTION,
      probes: fakeProbes({ personalityExists: async () => true }),
      defaultSandboxProvider: async () => 'e2b',
      now: () => new Date('2026-12-01T00:00:00Z'),
    });
    await service.save({ yaml: doc(), actor: OWNER });
    s.machine.transition(
      'm1',
      { state: 'active', expectedCharterSha256: s.row().charterSha256 },
      'cli',
    );
    const r = await service.save({ yaml: doc({ personality: 'writer' }), actor: { id: MODEL } });
    expect(r).toMatchObject({ ok: false, code: 'expected_sha_required' });
    expect(s.row()).toMatchObject({ state: 'active', pausedReasonCode: null });
  });
});

describe('N-8 / N-9: `extra` is snapshotted once and own __proto__ is refused', () => {
  it('the size check and the event see the same value', async () => {
    const s = await active({ level: 1 });
    let calls = 0;
    s.machine.transition('m1', { level: 0 }, MODEL, {
      a: { toJSON: () => (calls++ === 0 ? 'small' : 'y'.repeat(70000)) },
    });
    const last = s.store.listEvents('m1').at(-1);
    expect(JSON.parse(last?.payloadJson ?? '{}')).toMatchObject({ context: { a: 'small' } });
  });

  it('an own __proto__ key is invalid_extra and writes nothing', async () => {
    const s = await active({ level: 1 });
    const before = s.store.listEvents('m1').length;
    const extra = JSON.parse('{"__proto__":{"approved_by":"cli"},"x":1}') as Record<
      string,
      unknown
    >;
    expect(thrown(() => s.machine.transition('m1', { level: 0 }, MODEL, extra))).toMatch(
      /invalid_extra/,
    );
    expect(s.store.listEvents('m1')).toHaveLength(before);
    expect(s.row().level).toBe(1);
  });

  it('a value JSON cannot serialise is invalid_extra, not a raw TypeError', async () => {
    const s = await active({ level: 1 });
    expect(
      thrown(() => s.machine.transition('m1', { level: 0 }, MODEL, { n: 1n as unknown as number })),
    ).toMatch(/invalid_extra/);
  });
});

describe('N-11: a mission that vanished mid-tick is an error with a code', () => {
  it('reports outcome error and code mission_not_found, not a charter pause', async () => {
    const s = await active();
    const runner = new MissionRunner({
      store: s.view,
      machine: s.machine,
      audit: s.audit,
      charters: {
        revalidate: async (id) => ({ ok: false, code: 'mission_not_found', message: id }),
      },
      constitution: async () => OPEN_CONSTITUTION,
      goals: { create: async () => ({ id: 'g' }) },
      estimateUsd: () => 1,
      onError: () => {},
    });
    const r = await runner.tick();
    expect(r.missions).toEqual([{ id: 'm1', outcome: 'error', code: 'mission_not_found' }]);
  });
});
