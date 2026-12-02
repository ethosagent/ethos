// B1 — playbook file format, lesson ids and delta semantics.

import { describe, expect, it } from 'vitest';
import { playbookPath, playbooksDir } from '../paths';
import {
  applyLessonDelta,
  emptyPlaybook,
  invertLessonDelta,
  LESSON_MAX_CHARS,
  type LessonScope,
  lessonIdFor,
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
  it('null or invalid input is an empty playbook', () => {
    expect(parsePlaybook(null, PID)).toEqual(emptyPlaybook(PID));
    expect(parsePlaybook('not json', PID)).toEqual(emptyPlaybook(PID));
    expect(parsePlaybook('{"version":1,"entries":"x"}', PID)).toEqual(emptyPlaybook(PID));
  });
  it('an unknown version throws', () => {
    expect(() => parsePlaybook('{"version":2,"personalityId":"r","entries":[]}', PID)).toThrow();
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
    const undo = invertLessonDelta(delta, [a]);
    const restored = applyLessonDelta(applied.playbook, undo);
    if (!restored.ok) throw new Error('unreachable');
    expect(serializePlaybook(restored.playbook)).toBe(serializePlaybook(original));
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
