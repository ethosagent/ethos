// `promoteLesson` / rollback for `lesson` candidates (plan experience-flywheel B2).
// `promote.ts` dispatches here; this file owns nothing else.
//
// What each call guarantees, and where it is enforced:
//   - A lesson lands ONLY on `playbookPath(dataDir, personalityId)`: any other destination is
//     refused `invalid` before a read (`promoteLesson`; 'lesson can only land on playbookPath').
//   - Malformed delta content, an over-long or multi-line entry, or a bad scope is `invalid`
//     (`parseLessonDelta` -> `isValidLessonEntry`).
//   - A corrupt live playbook is REFUSED, never read as empty: nothing is written and the
//     candidate's status is unchanged (`PlaybookCorruptError` caught here; 'corrupt live playbook').
//   - `promotion.json` is written BEFORE the live playbook write; a retry resolves through the
//     record, never through `applyLessonDelta` alone (a retried delta with removes is `stale` there).
//   - Rollback, and a retry, trust a record's `destination` only when it equals `playbookPath` for
//     the candidate's personality (`checkLessonRollback`, `promoteLesson`; 'tampered record destination').
//   - Rollback applies `invertLessonDelta(record)` and refuses `live_edited` when an added
//     entry is missing or changed, or a removed one has reappeared (`checkLessonRollback`).
//
// LIMITATION: the playbook write is read-modify-write without a cross-process lock (L-D10 class).
// A concurrent double promote of the SAME candidate from two processes can silently succeed twice:
// the second sees the entries already present, records `appliedAdds: []`, and its rollback removes
// nothing. Rollback onto a previously absent playbook leaves an empty canonical playbook file.

import type { Storage } from '@ethosagent/types';
import { playbookPath, playbooksDir } from './paths';
import {
  applyLessonDelta,
  invertLessonDelta,
  type LessonDelta,
  type Playbook,
  PlaybookCorruptError,
  type PlaybookEntry,
  parseLessonDelta,
  parsePlaybook,
  serializePlaybook,
} from './playbook';
import type {
  PromoteDeps,
  PromoteOptions,
  PromoteResult,
  RollbackCheck,
  RollbackResult,
} from './promote';
import { type PromotionRecord, refuse, withReason, writeRecord } from './promotion-record';
import { type LearningCandidate, updateCandidate } from './store';

export interface LessonRecord {
  kind: 'lesson';
  destination: string;
  /** The delta as applied (adds stamped with `sourceCandidateId`). */
  delta: LessonDelta;
  /** Adds that actually changed the file: the only entries rollback removes. */
  appliedAdds: PlaybookEntry[];
  /** Live entries actually removed: the only entries rollback restores. */
  removed: PlaybookEntry[];
  promotedAt: string;
}

/** The delta as promoted: every add stamped with the candidate that produced it. */
function stampDelta(delta: LessonDelta, candidateId: string): LessonDelta {
  return {
    add: delta.add.map((e) => ({ ...e, sourceCandidateId: candidateId })),
    remove: delta.remove,
  };
}

type Loaded = { ok: true; playbook: Playbook } | { ok: false; reason: string };

/** The one corrupt-file path: a corrupt playbook is a refusal reason, never an empty playbook. */
async function readPlaybookOrRefuse(storage: Storage, path: string, pid: string): Promise<Loaded> {
  try {
    return { ok: true, playbook: parsePlaybook(await storage.read(path), pid) };
  } catch (err) {
    if (err instanceof PlaybookCorruptError) return { ok: false, reason: err.message };
    throw err;
  }
}

/** The record's effect is already in the live playbook. */
function isApplied(pb: Playbook, r: LessonRecord): boolean {
  const byId = new Map(pb.entries.map((e) => [e.id, e]));
  return (
    r.appliedAdds.every((e) => byId.get(e.id)?.text === e.text) &&
    r.removed.every((e) => !byId.has(e.id))
  );
}

/**
 * The bytes `promoteLesson` WOULD write for this candidate (same destination check, strict
 * read, `sourceCandidateId` stamping, `applyLessonDelta`, `serializePlaybook`), for the replay
 * shadow. Throws a plain Error naming the reason when promotion would refuse: wrong destination,
 * invalid delta, corrupt live playbook (`PlaybookCorruptError`) or a stale delta. Pinned by
 * `packages/wiring/src/__tests__/learning-replay-lesson.test.ts` 'R9 lesson shadow'.
 */
export async function lessonPromotionBytes(
  deps: { storage: Storage; dataDir: string },
  c: Pick<LearningCandidate, 'id' | 'personalityId' | 'destination' | 'content'>,
): Promise<{ path: string; content: string }> {
  const path = playbookPath(deps.dataDir, c.personalityId);
  if (c.destination !== path)
    throw new Error('lesson destination must be the personality playbook');
  const parsed = parseLessonDelta(c.content);
  if (parsed === null) throw new Error('lesson content is not a valid delta');
  const live = parsePlaybook(await deps.storage.read(path), c.personalityId);
  const applied = applyLessonDelta(live, stampDelta(parsed, c.id));
  if (!applied.ok) {
    throw new Error(`lesson delta is stale against the live playbook: ${applied.reason}`);
  }
  return { path, content: serializePlaybook(applied.playbook) };
}

export async function promoteLesson(
  deps: PromoteDeps,
  c: LearningCandidate,
  opts: PromoteOptions,
  existing: PromotionRecord | null,
): Promise<PromoteResult> {
  const { storage, dataDir } = deps;
  const now = deps.now ?? Date.now;
  const path = playbookPath(dataDir, c.personalityId);
  if (c.destination !== path) {
    return refuse(deps, c, 'invalid', 'lesson destination must be the personality playbook', opts);
  }
  const parsed = parseLessonDelta(c.content);
  if (parsed === null)
    return refuse(deps, c, 'invalid', 'lesson content is not a valid delta', opts);
  const loaded = await readPlaybookOrRefuse(storage, path, c.personalityId);
  if (!loaded.ok) {
    return { ok: false, code: 'not_promotable', reason: loaded.reason, candidate: c };
  }

  // A record naming any other destination is not ours: ignore it.
  const prior = existing?.kind === 'lesson' && existing.destination === path ? existing : null;
  let record: LessonRecord;
  if (prior !== null && isApplied(loaded.playbook, prior)) {
    record = prior; // crashed after the live write: converge on the record
  } else {
    const src = prior?.delta ?? parsed;
    const delta = stampDelta(src, c.id);
    const applied = applyLessonDelta(loaded.playbook, delta);
    if (!applied.ok) return refuse(deps, c, 'stale', applied.reason, opts);
    record = {
      kind: 'lesson',
      destination: path,
      delta,
      appliedAdds: applied.appliedAdds,
      removed: applied.removed,
      promotedAt: new Date(now()).toISOString(),
    };
    await writeRecord(storage, dataDir, c.id, record);
    if (applied.appliedAdds.length > 0 || applied.removed.length > 0) {
      await storage.mkdir(playbooksDir(dataDir));
      await storage.writeAtomic(path, serializePlaybook(applied.playbook));
    }
  }
  const updated = await updateCandidate(
    storage,
    dataDir,
    c.id,
    {
      status: 'promoted',
      actor: opts.actor,
      reason: withReason(`promoted to ${path}`, opts.reason),
    },
    now,
  );
  return { ok: true, candidate: updated, record };
}

type LessonCheck = { ok: true; playbook: Playbook } | Extract<RollbackCheck, { ok: false }>;

async function verifyLessonRollback(
  deps: PromoteDeps,
  candidate: LearningCandidate,
  record: LessonRecord,
): Promise<LessonCheck> {
  // `promotion.json` is on disk and could be edited: refuse before any read of the destination.
  const path = playbookPath(deps.dataDir, candidate.personalityId);
  if (record.destination !== path) {
    return {
      ok: false,
      code: 'no_record',
      reason: `The promotion record names ${record.destination}, not the personality playbook`,
      candidate,
    };
  }
  const loaded = await readPlaybookOrRefuse(deps.storage, path, candidate.personalityId);
  if (!loaded.ok) {
    return { ok: false, code: 'not_promotable', reason: loaded.reason, candidate };
  }
  if (!isApplied(loaded.playbook, record)) {
    return {
      ok: false,
      code: 'live_edited',
      reason: `${record.destination} has changed since it was promoted; rolling back would discard that edit`,
      candidate,
    };
  }
  return { ok: true, playbook: loaded.playbook };
}

export async function checkLessonRollback(
  deps: PromoteDeps,
  candidate: LearningCandidate,
  record: LessonRecord,
): Promise<RollbackCheck> {
  const v = await verifyLessonRollback(deps, candidate, record);
  return v.ok ? { ok: true, candidate, record } : v;
}

/**
 * Re-verifies and reads the playbook right before the write, not trusting the `checkRollback` that
 * ran earlier in `rollback()`: another writer may have changed the file in between. The inverse
 * applies to this one read.
 */
export async function rollbackLesson(
  deps: PromoteDeps,
  candidate: LearningCandidate,
  record: LessonRecord,
  opts: PromoteOptions,
): Promise<RollbackResult> {
  const check = await verifyLessonRollback(deps, candidate, record);
  if (!check.ok) return check;
  const inverse = applyLessonDelta(check.playbook, invertLessonDelta(record));
  if (!inverse.ok) return { ok: false, code: 'live_edited', reason: inverse.reason, candidate };
  await deps.storage.writeAtomic(record.destination, serializePlaybook(inverse.playbook));
  const updated = await updateCandidate(
    deps.storage,
    deps.dataDir,
    candidate.id,
    {
      status: 'rolled_back',
      actor: opts.actor,
      reason: withReason(`restored ${record.destination}`, opts.reason),
    },
    deps.now ?? Date.now,
  );
  return { ok: true, candidate: updated };
}
