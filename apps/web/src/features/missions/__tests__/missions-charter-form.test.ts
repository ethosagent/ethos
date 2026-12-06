import { describe, expect, it } from 'vitest';
import { buildCharterYaml, draftFromCharter, NEW_CHARTER_DRAFT } from '../charter-form';

// The editor's state to the document the server validates, and back.

describe('charter form', () => {
  it('a new mission starts at plans only and asks-you, with an empty grant', () => {
    const out = buildCharterYaml(NEW_CHARTER_DRAFT);
    expect(out.ok).toBe(true);
    if (out.ok) expect(JSON.parse(out.yaml)).toEqual({ grant: {}, level: 0, mode: 'standard' });
  });

  it('nests dotted keys, types numbers and parses block controls', () => {
    const out = buildCharterYaml({
      id: 'm1',
      title: 'Grow',
      'north_star.metric': 'signups',
      'north_star.target': '100',
      versions: '[{"id":"v0","done_when":"works"}]',
      'grant.network': '{"allow":["localhost:3000"]}',
      'stop.ends_on': '2027-01-01',
    });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(JSON.parse(out.yaml)).toEqual({
      id: 'm1',
      title: 'Grow',
      north_star: { metric: 'signups', target: 100 },
      versions: [{ id: 'v0', done_when: 'works' }],
      grant: { network: { allow: ['localhost:3000'] } },
      stop: { ends_on: '2027-01-01' },
    });
  });

  it('names the control whose text is not a number or not parseable', () => {
    expect(buildCharterYaml({ 'north_star.target': 'abc' })).toMatchObject({
      ok: false,
      key: 'north_star.target',
    });
    expect(buildCharterYaml({ versions: '[{' })).toMatchObject({ ok: false, key: 'versions' });
  });

  it('a saved charter round-trips through the draft', () => {
    const charter = {
      id: 'm1',
      level: 2,
      mode: 'standard',
      workspace: { coding_agent: 'claude' },
      versions: [{ id: 'v0', done_when: 'works' }],
      grant: { spend: { usd_per_day: 3 } },
    };
    const draft = draftFromCharter(charter);
    expect(draft.level).toBe('2');
    expect(draft['workspace.coding_agent']).toBe('claude');
    const out = buildCharterYaml(draft);
    expect(out.ok).toBe(true);
    if (out.ok) expect(JSON.parse(out.yaml)).toEqual(charter);
  });

  it('writes "Report to" as a plain string and reads it back', () => {
    for (const value of ['local', 'telegram:12345']) {
      const out = buildCharterYaml({ 'delivery.owner_channel': value });
      expect(out.ok).toBe(true);
      if (!out.ok) continue;
      expect(JSON.parse(out.yaml).delivery).toEqual({ owner_channel: value });
      expect(draftFromCharter(JSON.parse(out.yaml))['delivery.owner_channel']).toBe(value);
    }
  });

  it('a missing charter is a new one', () => {
    expect(draftFromCharter(null)).toEqual(NEW_CHARTER_DRAFT);
  });
});
