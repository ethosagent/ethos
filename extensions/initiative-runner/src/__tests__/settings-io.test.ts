import type { Storage } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  clampInitiativeSettings,
  constitutionBlockSha256,
  readConstitutionBlock,
  renderConstitutionWithBlock,
  renderConstitutionWithInitiatives,
  validateConstitutionInitiatives,
  validateInitiativeSettings,
  writeConstitutionBlock,
} from '../settings-io';

const BASE = `# top comment
budget:
  maxUsdPerSession: 5   # spaced comment

forbidden:
  tools: [terminal]
`;

describe('settings-io', () => {
  it('appends the block, leaving every other byte alone', () => {
    const r = renderConstitutionWithInitiatives(BASE, { enabled: false });
    expect(r).toEqual({ ok: true, text: `${BASE}initiatives:\n  enabled: false\n` });
  });
  it('replaces only an existing block, with a following block untouched', () => {
    const raw = `${BASE}initiatives:\n  enabled: true\n  # old note\n  maxUsdPerDay: 9\n\nnetwork:  # tail\n  x: 1\n`;
    const r = renderConstitutionWithInitiatives(raw, { maxUsdPerDay: 2 });
    expect(r).toEqual({
      ok: true,
      text: `${BASE}initiatives:\n  maxUsdPerDay: 2\n\nnetwork:  # tail\n  x: 1\n`,
    });
  });
  it('refuses to replace an anchored initiatives node (an alias would dangle)', () => {
    const raw = 'initiatives: &i\n  enabled: true\ncopy: *i\n';
    const r = renderConstitutionWithInitiatives(raw, { enabled: false });
    expect(r.ok).toBe(false);
  });
  it('refuses when an alias resolves into the initiatives node', () => {
    const raw = 'initiatives:\n  enabled: true\n  inner: &x\n    a: 1\nother: *x\n';
    expect(renderConstitutionWithInitiatives(raw, { enabled: false }).ok).toBe(false);
  });
  it('leaves every other top-level block deep-equal after the splice', () => {
    const raw = `${BASE}initiatives:\n  enabled: true\nnetwork:\n  x: 1\n`;
    const r = renderConstitutionWithInitiatives(raw, { maxUsdPerDay: 2 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const before = parse(raw) as Record<string, unknown>;
    const after = parse(r.text) as Record<string, unknown>;
    const { initiatives: _a, ...restBefore } = before;
    const { initiatives, ...restAfter } = after;
    expect(restAfter).toEqual(restBefore);
    expect(initiatives).toEqual({ maxUsdPerDay: 2 });
  });
  it('creates the file text when there was none, and refuses malformed yaml', () => {
    expect(renderConstitutionWithInitiatives(null, { enabled: true })).toEqual({
      ok: true,
      text: 'initiatives:\n  enabled: true\n',
    });
    expect(renderConstitutionWithInitiatives('a: [unclosed\n', {}).ok).toBe(false);
  });
  it('refuses blocked readableRoots', () => {
    expect(validateConstitutionInitiatives({ readableRoots: ['~/.ssh'] }, '/tmp/x').ok).toBe(false);
    expect(validateConstitutionInitiatives({ readableRoots: ['~'] }, '/tmp/x').ok).toBe(false);
    expect(validateConstitutionInitiatives({ readableRoots: ['~/code'] }, '/tmp/x').ok).toBe(true);
    expect(validateConstitutionInitiatives({ nope: 1 }, '/tmp/x').ok).toBe(false);
  });
  it('clamps to the smaller ceiling and leaves 0 (unset) alone', () => {
    const s = validateInitiativeSettings({ dailyBudgetUsd: 5 });
    if (!s.ok) throw new Error(s.error);
    expect(
      clampInitiativeSettings(s.settings, { maxUsdPerDay: 8, maxUsdPerDayPerPersonality: 4 })
        .clamps,
    ).toEqual(['dailyBudgetUsd 5 → 4 (operator ceiling)']);
    expect(
      clampInitiativeSettings({ ...s.settings, dailyBudgetUsd: 0 }, { maxUsdPerDay: 1 }).clamps,
    ).toEqual([]);
    expect(validateInitiativeSettings({ allowWrites: true }).ok).toBe(false);
  });
});

describe('renderConstitutionWithBlock (missions)', () => {
  it('splices only the missions block and leaves initiatives and every other byte alone', () => {
    const raw = `${BASE}initiatives:\n  enabled: true\n\nmissions:\n  enabled: true\n  maxLevel: 3\n\nnetwork:  # tail\n  x: 1\n`;
    const r = renderConstitutionWithBlock(raw, 'missions', { enabled: false, maxLevel: 1 });
    expect(r).toEqual({
      ok: true,
      text: `${BASE}initiatives:\n  enabled: true\n\nmissions:\n  enabled: false\n  maxLevel: 1\n\nnetwork:  # tail\n  x: 1\n`,
    });
  });
  it('appends a missions block to a file that has none', () => {
    expect(renderConstitutionWithBlock(BASE, 'missions', { enabled: true })).toEqual({
      ok: true,
      text: `${BASE}missions:\n  enabled: true\n`,
    });
  });
  it('refuses a missions block that carries a YAML anchor', () => {
    const raw = `${BASE}missions: &m\n  enabled: true\n`;
    const r = renderConstitutionWithBlock(raw, 'missions', { enabled: false });
    expect(r.ok).toBe(false);
  });
});

/** A one-file Storage with a delay on every read, so unserialised writers would interleave. */
function slowFile(initial: string | null) {
  const state = { text: initial, onSecondRead: undefined as undefined | (() => void), reads: 0 };
  const storage = {
    read: async () => {
      state.reads++;
      await new Promise((r) => setTimeout(r, 5));
      if (state.reads % 2 === 0) state.onSecondRead?.();
      return state.text;
    },
    writeAtomic: async (_p: string, text: string) => {
      state.text = text;
    },
  } as unknown as Storage;
  return { state, storage };
}

describe('writeConstitutionBlock', () => {
  it('concurrent writers of two blocks lose neither', async () => {
    const { state, storage } = slowFile(BASE);
    const [a, b] = await Promise.all([
      writeConstitutionBlock(storage, '/c.yaml', 'missions', { enabled: true }),
      writeConstitutionBlock(storage, '/c.yaml', 'initiatives', { maxUsdPerDay: 3 }),
    ]);
    expect(a.ok && b.ok).toBe(true);
    const doc = parse(state.text ?? '') as Record<string, unknown>;
    expect(doc.missions).toEqual({ enabled: true });
    expect(doc.initiatives).toEqual({ maxUsdPerDay: 3 });
    expect(state.text).toContain('# top comment');
  });

  it('a change by another process between the read and the write is redone once, then a conflict', async () => {
    const once = slowFile(BASE);
    let fired = 0;
    once.state.onSecondRead = () => {
      if (fired++ === 0) once.state.text = `${BASE}network:\n  x: 1\n`;
    };
    const r = await writeConstitutionBlock(once.storage, '/c.yaml', 'missions', { enabled: true });
    expect(r.ok).toBe(true);
    const doc = parse(once.state.text ?? '') as Record<string, unknown>;
    expect(doc.network).toEqual({ x: 1 });
    expect(doc.missions).toEqual({ enabled: true });

    const always = slowFile(BASE);
    let n = 0;
    always.state.onSecondRead = () => {
      always.state.text = `${BASE}# edit ${n++}\n`;
    };
    const c = await writeConstitutionBlock(always.storage, '/c.yaml', 'missions', {
      enabled: true,
    });
    expect(c).toMatchObject({ ok: false, conflict: true });
  });

  it('a failed precondition is a conflict and writes nothing', async () => {
    const { state, storage } = slowFile(BASE);
    const r = await writeConstitutionBlock(
      storage,
      '/c.yaml',
      'missions',
      { enabled: true },
      () => false,
    );
    expect(r).toMatchObject({ ok: false, conflict: true });
    expect(state.text).toBe(BASE);
  });

  it('block sha ignores key order; an absent block hashes as empty', () => {
    expect(constitutionBlockSha256({ a: 1, b: 2 })).toBe(constitutionBlockSha256({ b: 2, a: 1 }));
    expect(constitutionBlockSha256(undefined)).toBe(constitutionBlockSha256({}));
    expect(readConstitutionBlock('missions:\n  enabled: true\n', 'missions')).toEqual({
      enabled: true,
    });
    expect(readConstitutionBlock(null, 'missions')).toBeUndefined();
  });
});
