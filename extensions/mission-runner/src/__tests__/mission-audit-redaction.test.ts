import { describe, expect, it } from 'vitest';
import { MissionAudit } from '../tell/audit';
import { FakeStore } from './fixtures';

const SECRET = 'sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';

function setup() {
  const store = new FakeStore();
  store.insertMission({
    id: 'm1',
    personalityId: 'engineer',
    title: 't',
    charterPath: 'p',
    charterSha256: 'a'.repeat(64),
    level: 0,
    mode: 'standard',
    traceId: 'trace-m1',
  });
  return { store, audit: new MissionAudit(store, { newId: () => `e${store.events.length + 1}` }) };
}

describe('mission audit redaction', () => {
  it('a secret in payload is redacted before INSERT', () => {
    const { audit, store } = setup();
    const e = audit.append({
      missionId: 'm1',
      kind: 'tool_call',
      actor: 'mission:auto',
      payload: { cmd: `curl -H "x-api-key: ${SECRET}"`, nested: { list: [SECRET] } },
    });
    expect(e.redacted).toBe(true);
    for (const row of store.events) expect(JSON.stringify(row)).not.toContain(SECRET);
    expect(store.events[0]?.payloadJson).toContain('[REDACTED');
    expect(JSON.parse(e.payloadJson).nested.list[0]).toContain('[REDACTED');
  });

  it('leaves a clean payload byte-identical and redacted=false', () => {
    const { audit } = setup();
    const e = audit.append({
      missionId: 'm1',
      kind: 'fyi',
      actor: 'system',
      payload: { n: 1, s: 'hello', arr: [1, 2] },
    });
    expect(e.payloadJson).toBe('{"n":1,"s":"hello","arr":[1,2]}');
    expect(e.redacted).toBe(false);
  });

  it('stores non-object payloads (string, undefined, Date) as plain JSON', () => {
    const { audit } = setup();
    expect(
      audit.append({ missionId: 'm1', kind: 'fyi', actor: 'system', payload: `k ${SECRET}` })
        .payloadJson,
    ).not.toContain(SECRET);
    expect(
      audit.append({ missionId: 'm1', kind: 'fyi', actor: 'system', payload: undefined })
        .payloadJson,
    ).toBe('null');
    expect(
      audit.append({
        missionId: 'm1',
        kind: 'fyi',
        actor: 'system',
        payload: { at: new Date('2026-12-01T00:00:00Z') },
      }).payloadJson,
    ).toBe('{"at":"2026-12-01T00:00:00.000Z"}');
  });

  it('applies extra patterns', () => {
    const store = new FakeStore();
    store.insertMission({
      id: 'm1',
      personalityId: 'e',
      title: 't',
      charterPath: 'p',
      charterSha256: 'a'.repeat(64),
      level: 0,
      mode: 'standard',
      traceId: 'tr',
    });
    const audit = new MissionAudit(store, { redactPatterns: ['hunter2'] });
    const e = audit.append({
      missionId: 'm1',
      kind: 'fyi',
      actor: 'system',
      payload: 'pw hunter2',
    });
    expect(e.payloadJson).not.toContain('hunter2');
    expect(e.redacted).toBe(true);
  });
});
