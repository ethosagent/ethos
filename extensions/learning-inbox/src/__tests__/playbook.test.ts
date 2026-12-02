// B1 — playbook file format, lesson ids and delta semantics.

import { describe, expect, it } from 'vitest';
import { playbookPath, playbooksDir } from '../paths';
import {
  applyLessonDelta,
  emptyPlaybook,
  invertLessonDelta,
  isValidLessonEntry,
  LESSON_MAX_CHARS,
  type LessonScope,
  lessonIdFor,
  PlaybookCorruptError,
  type PlaybookEntry,
  parseLessonDelta,
  parsePlaybook,
  serializePlaybook,
} from '../playbook';

const PID = 'researcher';
const PERSONALITY: LessonScope = { kind: 'personality' };

function entry(text: string, createdAt: string, scope: LessonScope = PERSONALITY): PlaybookEntry {
  return {
    id: lessonIdFor(text, scope),
    text,
    scope,
    sourceSessionIds: ['s1'],
    sourceCandidateId: null,
    createdAt,
  };
}

describe('lessonIdFor', () => {
  it('is stable, normalises whitespace and case, and separates scopes', () => {
    const a = lessonIdFor('When X,  do Y', PERSONALITY);
    expect(a).toMatch(/^l-[0-9a-f]{12}$/);
    expect(lessonIdFor(' when x, do y ', PERSONALITY)).toBe(a);
    expect(lessonIdFor('When X, do Y', { kind: 'skill', skill: 'deploy.md' })).not.toBe(a);
  });
});

describe('serializePlaybook', () => {
  it('serialize is byte-stable and order-independent of insertion', () => {
    const a = entry('When A, do B', '2026-01-01T00:00:00.000Z');
    const b = entry('When C, do D', '2026-01-02T00:00:00.000Z');
    const p1 = { ...emptyPlaybook(PID), entries: [a, b] };
    const p2 = { ...emptyPlaybook(PID), entries: [b, a] };
    const s = serializePlaybook(p1);
    expect(serializePlaybook(p2)).toBe(s);
    expect(s.endsWith('}\n')).toBe(true);
    expect(s).toContain('\n  "version": 1');
    expect(serializePlaybook(parsePlaybook(s, PID))).toBe(s);
  });

  it('breaks createdAt ties by id', () => {
    const at = '2026-01-01T00:00:00.000Z';
    const a = entry('When A, do B', at);
    const b = entry('When C, do D', at);
    const ids = JSON.parse(
      serializePlaybook({ ...emptyPlaybook(PID), entries: [b, a] }),
    ).entries.map((e: PlaybookEntry) => e.id);
    expect(ids).toEqual([a.id, b.id].sort());
  });
});

describe('parsePlaybook', () => {
  it('null is an empty playbook', () => {
    expect(parsePlaybook(null, PID)).toEqual(emptyPlaybook(PID));
  });

  const good = entry('When A, do B', '2026-01-01T00:00:00.000Z');
  const file = (over: Record<string, unknown> = {}, entries: unknown[] = [good]) =>
    JSON.stringify({ version: 1, personalityId: PID, entries, ...over });
  it.each([
    ['truncated JSON', '{"version":1,"personali'],
    ['array top level', '[]'],
    ['missing version', '{}'],
    ['bad entry field', file({}, [{ ...good, createdAt: 5 }])],
    ['duplicate ids', file({}, [good, good])],
    ['personalityId mismatch', file({ personalityId: 'other' })],
    ['multi-line text', file({}, [{ ...good, text: 'a\nb' }])],
  ])('corrupt input (%s) throws PlaybookCorruptError', (_n, raw) => {
    expect(() => parsePlaybook(raw, PID)).toThrow(PlaybookCorruptError);
  });

  it('an unknown version throws', () => {
    expect(() =>
      parsePlaybook('{"version":2,"personalityId":"researcher","entries":[]}', PID),
    ).toThrow(PlaybookCorruptError);
  });
});

describe('isValidLessonEntry', () => {
  const a = entry('When A, do B', '2026-01-01T00:00:00.000Z');
  it.each([['\u2028'], ['\t'], ['\r']])('rejects control/separator char %j', (c) => {
    const text = `a${c}b`;
    expect(isValidLessonEntry({ ...a, text, id: lessonIdFor(text, PERSONALITY) })).toBe(false);
  });
  it('accepts a normal entry', () => {
    expect(isValidLessonEntry(a)).toBe(true);
  });
  it('rejects a skill scope containing |', () => {
    const scope = { kind: 'skill', skill: 'a|b.md' } as const;
    const e = { ...a, scope, id: lessonIdFor(a.text, scope) };
    expect(isValidLessonEntry(e)).toBe(false);
    expect(parseLessonDelta(JSON.stringify({ add: [e], remove: [] }))).toBeNull();
  });
});

describe('applyLessonDelta', () => {
  const a = entry('When A, do B', '2026-01-01T00:00:00.000Z');

  it('apply add then same add → alreadyApplied', () => {
    const first = applyLessonDelta(emptyPlaybook(PID), { add: [a], remove: [] });
    expect(first).toMatchObject({ ok: true, alreadyApplied: false });
    if (!first.ok) throw new Error('unreachable');
    expect(first.playbook.entries).toEqual([a]);
    const again = applyLessonDelta(first.playbook, { add: [a], remove: [] });
    expect(again).toMatchObject({ ok: true, alreadyApplied: true });
  });

  it('remove missing id → stale', () => {
    const r = applyLessonDelta(emptyPlaybook(PID), { add: [], remove: ['l-000000000000'] });
    expect(r).toMatchObject({ ok: false, code: 'stale' });
  });

  it('add same id different text → stale', () => {
    const base = { ...emptyPlaybook(PID), entries: [a] };
    const r = applyLessonDelta(base, { add: [{ ...a, text: 'something else' }], remove: [] });
    expect(r).toMatchObject({ ok: false, code: 'stale' });
  });

  it('does not mutate its input', () => {
    const base = { ...emptyPlaybook(PID), entries: [a] };
    applyLessonDelta(base, { add: [], remove: [a.id] });
    expect(base.entries).toEqual([a]);
  });

  it('invert restores the original bytes', () => {
    const b = entry('When C, do D', '2026-01-02T00:00:00.000Z');
    const c = entry('When E, do F', '2026-01-03T00:00:00.000Z');
    const original = { ...emptyPlaybook(PID), entries: [a, b] };
    const delta = { add: [c], remove: [a.id] };
    const applied = applyLessonDelta(original, delta);
    if (!applied.ok) throw new Error('unreachable');
    const undo = invertLessonDelta(applied);
    const restored = applyLessonDelta(applied.playbook, undo);
    if (!restored.ok) throw new Error('unreachable');
    expect(serializePlaybook(restored.playbook)).toBe(serializePlaybook(original));
  });
});

describe('delta bookkeeping', () => {
  const a = entry('When A, do B', '2026-01-01T00:00:00.000Z');
  const c = entry('When C, do D', '2026-01-02T00:00:00.000Z');
  const base = { ...emptyPlaybook(PID), entries: [a] };

  it('partial apply reports only real adds; invert keeps the pre-existing lesson', () => {
    const d = { add: [a, c], remove: [] };
    const r = applyLessonDelta(base, d);
    if (!r.ok) throw new Error('unreachable');
    expect(r.appliedAdds).toEqual([c]);
    const undo = invertLessonDelta(r);
    const back = applyLessonDelta(r.playbook, undo);
    if (!back.ok) throw new Error('unreachable');
    expect(back.playbook.entries).toEqual([a]);
  });

  it('second candidate with identical text is alreadyApplied and inverts to nothing', () => {
    const r = applyLessonDelta(base, { add: [a], remove: [] });
    if (!r.ok) throw new Error('unreachable');
    expect(r).toMatchObject({ alreadyApplied: true, appliedAdds: [] });
    expect(invertLessonDelta(r)).toEqual({ add: [], remove: [] });
  });

  it('removed holds the live entries actually removed', () => {
    const r = applyLessonDelta(base, { add: [], remove: [a.id] });
    if (!r.ok) throw new Error('unreachable');
    expect(r.removed).toEqual([a]);
    expect(invertLessonDelta(r)).toEqual({ add: [a], remove: [] });
  });

  it('same id with text differing only in case or whitespace is stale', () => {
    // Same id by construction (normalised); the live bytes differ, so it is not a no-op.
    const variant = { ...a, text: 'WHEN A,  do B' };
    expect(variant.id).toBe(lessonIdFor(variant.text, PERSONALITY));
    expect(applyLessonDelta(base, { add: [variant], remove: [] })).toMatchObject({
      ok: false,
      code: 'stale',
    });
  });

  it('refuses an invalid add', () => {
    const bad = { ...a, text: 'x\ny' };
    expect(applyLessonDelta(emptyPlaybook(PID), { add: [bad], remove: [] })).toMatchObject({
      ok: false,
    });
  });
});

describe('parseLessonDelta', () => {
  const a = entry('When A, do B', '2026-01-01T00:00:00.000Z');

  it('round-trips a valid delta', () => {
    const d = { add: [a], remove: ['l-abc'] };
    expect(parseLessonDelta(JSON.stringify(d))).toEqual(d);
  });

  it('returns null for malformed content', () => {
    expect(parseLessonDelta('nope')).toBeNull();
    expect(parseLessonDelta('{"add":[],"remove":[1]}')).toBeNull();
    expect(parseLessonDelta('{"add":[{"id":"x"}],"remove":[]}')).toBeNull();
    expect(parseLessonDelta('{"add":[],"remove":[]}')).toBeNull();
  });

  it('rejects over-long, multi-line or id-mismatched lesson text', () => {
    const long = { ...a, text: 'x'.repeat(LESSON_MAX_CHARS + 1) };
    expect(parseLessonDelta(JSON.stringify({ add: [long], remove: [] }))).toBeNull();
    const multi = { ...a, text: 'a\nb' };
    expect(parseLessonDelta(JSON.stringify({ add: [multi], remove: [] }))).toBeNull();
    const wrongId = { ...a, id: 'l-000000000000' };
    expect(parseLessonDelta(JSON.stringify({ add: [wrongId], remove: [] }))).toBeNull();
  });
});

describe('paths', () => {
  it('playbookPath is under learning/playbooks', () => {
    expect(playbooksDir('/d')).toBe('/d/learning/playbooks');
    expect(playbookPath('/d', PID)).toBe('/d/learning/playbooks/researcher.json');
  });
  it('playbookPath rejects ../', () => {
    expect(() => playbookPath('/d', '../x')).toThrow();
  });
});
