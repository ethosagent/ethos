// The playbook file format and its delta algebra (plan experience-flywheel B1).
//
// `<dataDir>/learning/playbooks/<personalityId>.json` holds a personality's live
// lessons. This module is pure: parse, serialize, apply and invert. The file has
// ONE writer, `promote()`/`rollback()` (B2), which goes through `Storage.writeAtomic`;
// nothing here touches a filesystem.
//
// A lesson candidate carries a `LessonDelta`, not whole-file bytes. Lessons do not
// conflict with each other, so promoting one must not see another's write as a
// whole-file hash change; `applyLessonDelta` is the stale check instead.
//
// Determinism: `serializePlaybook` orders entries by (createdAt, id), so the same
// logical playbook is the same bytes and the rendered prompt prefix never churns.

import { sha256Hex } from './hash';
import { isRecord, isStringArray, tryJson } from './json-guards';

/** One lesson is one line, this long at most. */
export const LESSON_MAX_CHARS = 240;

export type LessonScope = { kind: 'personality' } | { kind: 'skill'; skill: string };

export interface PlaybookEntry {
  id: string;
  text: string;
  scope: LessonScope;
  sourceSessionIds: string[];
  /** Stamped by `promoteLesson` (B2). */
  sourceCandidateId: string | null;
  createdAt: string;
}

export interface Playbook {
  version: 1;
  personalityId: string;
  entries: PlaybookEntry[];
}

export interface LessonDelta {
  add: PlaybookEntry[];
  remove: string[];
}

function normText(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

function scopeKey(scope: LessonScope): string {
  return scope.kind === 'personality' ? 'personality' : `skill:${scope.skill}`;
}

/** `'l-' + sha256(norm(text)|scopeKey)[:12]`. */
export function lessonIdFor(text: string, scope: LessonScope): string {
  return `l-${sha256Hex(`${normText(text)}|${scopeKey(scope)}`).slice(0, 12)}`;
}

export function emptyPlaybook(personalityId: string): Playbook {
  return { version: 1, personalityId, entries: [] };
}

export class PlaybookCorruptError extends Error {
  constructor(readonly reason: string) {
    super(`Playbook is corrupt: ${reason}`);
    this.name = 'PlaybookCorruptError';
  }
}

/**
 * The one invariant for a lesson, shared by strict parse, `parseLessonDelta` and
 * `applyLessonDelta`: one bounded line with no control characters, an id that is
 * the hash of its text and scope, and a skill scope that is a plain file name
 * (no `|`, which would let two scopes share a `scopeKey`).
 */
export function isValidLessonEntry(e: PlaybookEntry): boolean {
  if (e.scope.kind === 'skill' && (e.scope.skill === '' || e.scope.skill.includes('|')))
    return false;
  return (
    e.text.length > 0 &&
    e.text.length <= LESSON_MAX_CHARS &&
    !/[\p{Cc}\u2028\u2029]/u.test(e.text) &&
    e.id === lessonIdFor(e.text, e.scope)
  );
}

function parseScope(v: unknown): LessonScope | null {
  if (!isRecord(v)) return null;
  if (v.kind === 'personality') return { kind: 'personality' };
  if (
    v.kind === 'skill' &&
    typeof v.skill === 'string' &&
    v.skill !== '' &&
    !v.skill.includes('|')
  ) {
    return { kind: 'skill', skill: v.skill };
  }
  return null;
}

function parseEntry(v: unknown): PlaybookEntry | null {
  if (!isRecord(v)) return null;
  const scope = parseScope(v.scope);
  const { id, text, sourceSessionIds, sourceCandidateId, createdAt } = v;
  if (scope === null) return null;
  if (typeof id !== 'string' || typeof text !== 'string' || typeof createdAt !== 'string')
    return null;
  if (!isStringArray(sourceSessionIds)) return null;
  if (sourceCandidateId !== null && typeof sourceCandidateId !== 'string') return null;
  return { id, text, scope, sourceSessionIds, sourceCandidateId, createdAt };
}

/** Structural parse of an entry list; `null` when any entry is malformed. */
export function parseEntries(v: unknown): PlaybookEntry[] | null {
  if (!Array.isArray(v)) return null;
  const out: PlaybookEntry[] = [];
  for (const raw of v) {
    const e = parseEntry(raw);
    if (e === null) return null;
    out.push(e);
  }
  return out;
}

/**
 * `null` (no file) is an empty playbook. Anything else that is not a fully valid
 * playbook THROWS `PlaybookCorruptError` rather than parsing as empty, so the
 * single writer (B2) refuses instead of erasing live lessons, and the renderer
 * (D4) catches it, reports, and renders nothing. Strict on: JSON, top-level
 * shape, `version` (missing or unknown), every entry, duplicate ids, a
 * `personalityId` that is not the caller's, and `isValidLessonEntry`.
 */
export function parsePlaybook(raw: string | null, personalityId: string): Playbook {
  if (raw === null) return emptyPlaybook(personalityId);
  const json = tryJson(raw);
  if (!isRecord(json)) throw new PlaybookCorruptError('not a JSON object');
  if (json.version !== 1)
    throw new PlaybookCorruptError(`unsupported version ${String(json.version)}`);
  if (json.personalityId !== personalityId) {
    throw new PlaybookCorruptError(
      `personalityId ${String(json.personalityId)} is not ${personalityId}`,
    );
  }
  const entries = parseEntries(json.entries);
  if (entries === null) throw new PlaybookCorruptError('malformed entry');
  const seen = new Set<string>();
  for (const e of entries) {
    if (!isValidLessonEntry(e)) throw new PlaybookCorruptError(`invalid lesson ${e.id}`);
    if (seen.has(e.id)) throw new PlaybookCorruptError(`duplicate lesson ${e.id}`);
    seen.add(e.id);
  }
  return { version: 1, personalityId, entries };
}

function byCreatedThenId(a: PlaybookEntry, b: PlaybookEntry): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

/** Entries sorted by (createdAt, id); 2-space JSON and a trailing newline. */
export function serializePlaybook(p: Playbook): string {
  const entries = [...p.entries].sort(byCreatedThenId).map((e) => ({
    id: e.id,
    text: e.text,
    scope:
      e.scope.kind === 'personality'
        ? { kind: 'personality' }
        : { kind: 'skill', skill: e.scope.skill },
    sourceSessionIds: e.sourceSessionIds,
    sourceCandidateId: e.sourceCandidateId,
    createdAt: e.createdAt,
  }));
  return `${JSON.stringify({ version: 1, personalityId: p.personalityId, entries }, null, 2)}\n`;
}

/** null for anything that is not a non-empty, well-formed delta. */
export function parseLessonDelta(content: string): LessonDelta | null {
  return parseLessonDeltaValue(tryJson(content));
}

/** `parseLessonDelta` for an already-parsed value. */
export function parseLessonDeltaValue(json: unknown): LessonDelta | null {
  if (!isRecord(json)) return null;
  const add = parseEntries(json.add);
  const remove = json.remove;
  if (add === null || !isStringArray(remove)) return null;
  if (add.length === 0 && remove.length === 0) return null;
  if (!add.every(isValidLessonEntry)) return null;
  return { add, remove };
}

export type ApplyDeltaResult =
  | {
      ok: true;
      playbook: Playbook;
      alreadyApplied: boolean;
      /** Adds that actually changed the file; the only ones a rollback may remove. */
      appliedAdds: PlaybookEntry[];
      /** Live entries actually removed; the only ones a rollback may restore. */
      removed: PlaybookEntry[];
    }
  | { ok: false; code: 'stale'; reason: string };

/**
 * Removes first, then adds. `stale` when a removed id is absent, an add is not
 * a valid lesson, or an added id is present with different bytes (text equal
 * only after case/whitespace normalisation counts as different). An add already
 * present with identical text is skipped, so a retried promotion is idempotent.
 * Never mutates `p`. Entry order is not significant: `serializePlaybook` sorts.
 */
export function applyLessonDelta(p: Playbook, d: LessonDelta): ApplyDeltaResult {
  const byId = new Map(p.entries.map((e) => [e.id, e]));
  const removed: PlaybookEntry[] = [];
  for (const id of d.remove) {
    const live = byId.get(id);
    if (live === undefined)
      return { ok: false, code: 'stale', reason: `lesson ${id} is no longer in the playbook` };
    removed.push(live);
    byId.delete(id);
  }
  const appliedAdds: PlaybookEntry[] = [];
  for (const e of d.add) {
    if (!isValidLessonEntry(e))
      return { ok: false, code: 'stale', reason: `lesson ${e.id} is not a valid lesson` };
    const present = byId.get(e.id);
    if (present === undefined) {
      byId.set(e.id, e);
      appliedAdds.push(e);
    } else if (present.text !== e.text) {
      return { ok: false, code: 'stale', reason: `lesson ${e.id} exists with different text` };
    }
  }
  return {
    ok: true,
    playbook: { ...p, entries: [...byId.values()] },
    alreadyApplied: d.remove.length === 0 && d.add.length > 0 && appliedAdds.length === 0,
    appliedAdds,
    removed,
  };
}

/** The delta that undoes an apply: remove only what it really added, restore only what it really removed. */
export function invertLessonDelta(applied: {
  appliedAdds: PlaybookEntry[];
  removed: PlaybookEntry[];
}): LessonDelta {
  return { add: applied.removed, remove: applied.appliedAdds.map((e) => e.id) };
}
