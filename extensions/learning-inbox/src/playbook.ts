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

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseScope(v: unknown): LessonScope | null {
  if (!isRecord(v)) return null;
  if (v.kind === 'personality') return { kind: 'personality' };
  if (v.kind === 'skill' && typeof v.skill === 'string' && v.skill !== '') {
    return { kind: 'skill', skill: v.skill };
  }
  return null;
}

function parseEntry(v: unknown): PlaybookEntry | null {
  if (!isRecord(v)) return null;
  const scope = parseScope(v.scope);
  const { id, text, sourceSessionIds, sourceCandidateId, createdAt } = v;
  if (scope === null) return null;
  if (typeof id !== 'string' || typeof text !== 'string' || typeof createdAt !== 'string') {
    return null;
  }
  if (!Array.isArray(sourceSessionIds) || !sourceSessionIds.every((s) => typeof s === 'string')) {
    return null;
  }
  if (sourceCandidateId !== null && typeof sourceCandidateId !== 'string') return null;
  return {
    id,
    text,
    scope,
    sourceSessionIds: sourceSessionIds as string[],
    sourceCandidateId,
    createdAt,
  };
}

function parseEntries(v: unknown): PlaybookEntry[] | null {
  if (!Array.isArray(v)) return null;
  const out: PlaybookEntry[] = [];
  for (const raw of v) {
    const e = parseEntry(raw);
    if (e === null) return null;
    out.push(e);
  }
  return out;
}

function tryJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** null or unparseable → empty; an unknown `version` throws (never silently drop a newer file). */
export function parsePlaybook(raw: string | null, personalityId: string): Playbook {
  if (raw === null) return emptyPlaybook(personalityId);
  const json = tryJson(raw);
  if (!isRecord(json)) return emptyPlaybook(personalityId);
  if (json.version !== 1) {
    throw new Error(`Unsupported playbook version: ${String(json.version)}`);
  }
  const entries = parseEntries(json.entries);
  if (entries === null) return emptyPlaybook(personalityId);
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

/** A delta entry must be one bounded line whose id is the id its text and scope hash to. */
function isValidDeltaEntry(e: PlaybookEntry): boolean {
  return (
    e.text.length > 0 &&
    e.text.length <= LESSON_MAX_CHARS &&
    !/[\r\n]/.test(e.text) &&
    e.id === lessonIdFor(e.text, e.scope)
  );
}

/** null for anything that is not a non-empty, well-formed delta. */
export function parseLessonDelta(content: string): LessonDelta | null {
  const json = tryJson(content);
  if (!isRecord(json)) return null;
  const add = parseEntries(json.add);
  const remove = json.remove;
  if (add === null || !Array.isArray(remove) || !remove.every((r) => typeof r === 'string')) {
    return null;
  }
  if (add.length === 0 && remove.length === 0) return null;
  if (!add.every(isValidDeltaEntry)) return null;
  return { add, remove: remove as string[] };
}

export type ApplyDeltaResult =
  | { ok: true; playbook: Playbook; alreadyApplied: boolean }
  | { ok: false; code: 'stale'; reason: string };

/**
 * Removes first, then adds. `stale` when a removed id is absent, or an added id
 * is present with different text. An add already present with the same text is
 * skipped; when every add was skipped (and there was at least one) the result is
 * `alreadyApplied`, so a retried promotion is idempotent. Never mutates `p`.
 */
export function applyLessonDelta(p: Playbook, d: LessonDelta): ApplyDeltaResult {
  const byId = new Map(p.entries.map((e) => [e.id, e]));
  for (const id of d.remove) {
    if (!byId.has(id))
      return { ok: false, code: 'stale', reason: `lesson ${id} is no longer in the playbook` };
    byId.delete(id);
  }
  let added = 0;
  for (const e of d.add) {
    const present = byId.get(e.id);
    if (present === undefined) {
      byId.set(e.id, e);
      added++;
    } else if (present.text !== e.text) {
      return { ok: false, code: 'stale', reason: `lesson ${e.id} exists with different text` };
    }
  }
  const alreadyApplied = d.add.length > 0 && d.remove.length === 0 && added === 0;
  return {
    ok: true,
    playbook: { ...p, entries: [...byId.values()].sort(byCreatedThenId) },
    alreadyApplied,
  };
}

/** The delta that undoes `applied`: re-add what it removed, remove what it added. */
export function invertLessonDelta(
  applied: LessonDelta,
  removedEntries: PlaybookEntry[],
): LessonDelta {
  return { add: removedEntries, remove: applied.add.map((e) => e.id) };
}
