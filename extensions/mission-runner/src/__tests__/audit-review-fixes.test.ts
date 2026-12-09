import { describe, expect, it } from 'vitest';
import { MAX_PAYLOAD_BYTES, MissionAudit } from '../tell/audit';
import { FakeStore } from './fixtures';

function setup() {
  const store = new FakeStore();
  for (const id of ['m1', 'm2']) {
    store.insertMission({
      id,
      personalityId: 'engineer',
      title: 't',
      charterPath: 'p',
      charterSha256: 'a'.repeat(64),
      level: 0,
      mode: 'standard',
      traceId: `trace-${id}`,
    });
  }
  let n = 0;
  return { store, audit: new MissionAudit(store, { newId: () => `e${++n}` }) };
}

const fyi = (missionId: string, extra: { parentId?: string; payload?: unknown } = {}) => ({
  missionId,
  kind: 'fyi' as const,
  actor: 'system' as const,
  payload: extra.payload ?? {},
  ...(extra.parentId !== undefined ? { parentId: extra.parentId } : {}),
});

describe('mission-scoped lineage', () => {
  it('refuses a parent that belongs to another mission', () => {
    const { audit, store } = setup();
    const root = audit.append(fyi('m1'));
    expect(() => audit.append(fyi('m2', { parentId: root.id }))).toThrow(/parent_not_in_mission/);
    expect(store.events).toHaveLength(1);
  });

  it('refuses an orphan parent', () => {
    const { audit } = setup();
    expect(() => audit.append(fyi('m1', { parentId: 'nope' }))).toThrow(/parent_not_in_mission/);
  });

  it('lineage never returns another mission’s events, even when the store tree crosses missions', () => {
    const { audit, store } = setup();
    const root = audit.append(fyi('m1'));
    const child = audit.append(fyi('m1', { parentId: root.id }));
    // A foreign row written around the audit (as a corrupt or older db could hold).
    store.appendEvent({
      id: 'foreign',
      missionId: 'm2',
      traceId: 'trace-m2',
      kind: 'fyi',
      actor: 'system',
      payloadJson: '{"m2private":1}',
      redacted: false,
      parentId: root.id,
    });
    const l = audit.lineage('m1', root.id);
    expect(l?.descendants.map((e) => e.id)).toEqual([child.id]);
    expect(l?.descendants.every((e) => e.missionId === 'm1')).toBe(true);
  });
});

describe('payload hygiene', () => {
  it('redacts object keys, recursively', () => {
    const { audit } = setup();
    const key = `sk-ant-${'a'.repeat(95)}`;
    const e = audit.append(
      fyi('m1', { payload: { [key]: 1, nested: [{ [`${key}z`]: { [key]: 2 } }] } }),
    );
    expect(e.payloadJson).not.toContain(key);
    expect(e.redacted).toBe(true);
  });

  it('truncates an oversized payload to a stub', () => {
    const { audit } = setup();
    const e = audit.append(fyi('m1', { payload: 'x'.repeat(MAX_PAYLOAD_BYTES * 2) }));
    const stub = JSON.parse(e.payloadJson);
    expect(stub).toMatchObject({ truncated: true });
    expect(stub.bytes).toBeGreaterThan(MAX_PAYLOAD_BYTES);
    expect(stub.preview).toHaveLength(1024);
    expect(e.payloadJson.length).toBeLessThan(2048);
  });

  it('keeps a payload at the cap whole', () => {
    const { audit } = setup();
    const e = audit.append(fyi('m1', { payload: 'x'.repeat(1000) }));
    expect(JSON.parse(e.payloadJson)).toBe('x'.repeat(1000));
  });
});
