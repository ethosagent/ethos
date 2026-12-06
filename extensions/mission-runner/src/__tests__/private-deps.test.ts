import { SQLiteMissionStore } from '@ethosagent/mission-store';
import { describe, expect, it } from 'vitest';
import { createMissionStateMachine } from '../state-machine';
import { createMissionAuditView, createMissionStoreView } from '../store-view';
import { MissionAudit } from '../tell/audit';
import { charterDoc, OWNER, yamlOf } from './fixtures';
import { realSetup, thrown } from './real-fixtures';

/** Every function-valued property reachable from `root` by own properties (symbols included), to `depth`. */
function reachableFunctions(root: unknown, depth = 6): Set<string> {
  const found = new Set<string>();
  const seen = new Set<unknown>();
  const walk = (v: unknown, d: number) => {
    if (v === null || (typeof v !== 'object' && typeof v !== 'function') || seen.has(v) || d < 0) {
      return;
    }
    seen.add(v);
    for (const key of Reflect.ownKeys(v)) {
      const desc = Object.getOwnPropertyDescriptor(v, key);
      const value: unknown = desc?.value;
      if (typeof value === 'function') found.add(String(key));
      walk(value, d - 1);
    }
    const proto = Object.getPrototypeOf(v);
    if (proto !== null && proto !== Object.prototype && proto !== Function.prototype) {
      for (const key of Reflect.ownKeys(proto)) found.add(String(key));
    }
  };
  walk(root, depth);
  return found;
}

async function active() {
  const s = realSetup();
  const r = await s.service.save({
    yaml: yamlOf(charterDoc({ id: 'm1', level: 1 })),
    actor: OWNER,
  });
  if (!r.ok) throw new Error(r.message);
  s.machine.transition(
    'm1',
    { state: 'active', expectedCharterSha256: s.row().charterSha256 },
    OWNER.id,
  );
  return s;
}

describe('SF-2: dependencies are ES-private, not TypeScript-private', () => {
  it('machine.deps, runner.deps and service.deps are undefined at run time', async () => {
    const s = await active();
    expect(Reflect.get(s.machine, 'deps')).toBeUndefined();
    expect(Reflect.get(s.runner, 'deps')).toBeUndefined();
    expect(Reflect.get(s.service, 'deps')).toBeUndefined();
  });

  it('no property path from the machine, the runner or the service reaches a row writer, an event writer, the port or close', async () => {
    const s = await active();
    for (const [name, obj] of [
      ['machine', s.machine],
      ['runner', s.runner],
      ['service', s.service],
    ] as const) {
      const fns = reachableFunctions(obj);
      for (const forbidden of ['updateMission', 'appendEvent', 'applyCharter', 'close', 'atomic']) {
        expect(fns.has(forbidden), `${name} reaches ${forbidden}`).toBe(false);
      }
    }
  });

  it('the audit holds its store privately too', async () => {
    const s = await active();
    expect(Reflect.get(s.audit, 'store')).toBeUndefined();
    expect(reachableFunctions(s.audit).has('appendEvent')).toBe(false);
  });

  it('the factory refuses a store view with raw_store_required', async () => {
    const s = await active();
    const view = createMissionStoreView(s.store);
    expect(
      thrown(() => createMissionStateMachine({ store: view as never, audit: s.audit })),
    ).toMatch(/raw_store_required/);
    expect(
      thrown(() =>
        createMissionStateMachine({ store: { getMission: () => null } as never, audit: s.audit }),
      ),
    ).toMatch(/raw_store_required/);
  });
});

describe('SF-4: split store views', () => {
  const store = new SQLiteMissionStore(':memory:');

  it('the consumer view has no row update, no close, no appendEvent, no atomic', () => {
    const view = createMissionStoreView(store);
    for (const key of ['updateMission', 'close', 'appendEvent', 'atomic']) {
      expect(Reflect.get(view, key), key).toBeUndefined();
      expect(Reflect.has(view, key), key).toBe(false);
    }
    expect(typeof view.getMission).toBe('function');
    expect(typeof view.listEvents).toBe('function');
    expect(Object.values(view).some((v: unknown) => v === store)).toBe(false);
  });

  it('the audit view is appendEvent plus the reads the audit needs, nothing else', () => {
    const view = createMissionAuditView(store);
    expect(Object.keys(view).sort()).toEqual(
      ['appendEvent', 'getEvent', 'getMission', 'lineage', 'listEvents'].sort(),
    );
    for (const key of ['updateMission', 'close', 'atomic', 'insertMission']) {
      expect(Reflect.has(view, key), key).toBe(false);
    }
  });

  it('a runner built on the views cannot be disabled by closing the store through it', async () => {
    const s = await active();
    expect(Reflect.get(s.view, 'close')).toBeUndefined();
    await expect(s.runner.tick()).resolves.toBeDefined();
    expect(s.store.getMission('m1')?.state).toBe('active');
  });

  it('MissionAudit still appends through the audit view', () => {
    const audit = new MissionAudit(createMissionAuditView(store), { newId: () => 'ev1' });
    store.insertMission({
      id: 'v1',
      personalityId: 'p',
      title: 't',
      charterPath: '/c',
      charterSha256: 's',
      level: 0,
      mode: 'standard',
      traceId: 'tv1',
    });
    expect(audit.append({ missionId: 'v1', kind: 'fyi', actor: 'system', payload: {} }).id).toBe(
      'ev1',
    );
  });
});
