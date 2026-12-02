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
//   - Rollback applies `invertLessonDelta(record)` and refuses `live_edited` when an added
//     entry is missing or changed, or a removed one has reappeared (`checkLessonRollback`).
//
// LIMITATION: the playbook write is read-modify-write without a cross-process lock (L-D10 class).

import { join } from 'node:path';
import type { Storage } from '@ethosagent/types';
import { candidateDir, playbookPath, playbooksDir } from './paths';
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

type Loaded = { ok: true; playbook: Playbook } | { ok: false; reason: string };

async function loadPlaybook(storage: Storage, path: string, pid: string): Promise<Loaded> {
  try {
    return { ok: true, playbook: parsePlaybook(await storage.read(path), pid) };
  } catch (err) {
    if (err instanceof PlaybookCorruptError) return { ok: false, reason: err.message };
    throw err;
  }
}

function sameEntry(a: PlaybookEntry | undefined, b: PlaybookEntry): boolean {
  return a !== undefined && a.text === b.text;
}

/** The record's effect is already in the live playbook. */
function isApplied(pb: Playbook, r: LessonRecord): boolean {
  const byId = new Map(pb.entries.map((e) => [e.id, e]));
  return (
    r.appliedAdds.every((e) => sameEntry(byId.get(e.id), e)) &&
    r.removed.every((e) => !byId.has(e.id))
  );
}

async function writeRecord(
  storage: Storage,
  dataDir: string,
  candidateId: string,
  record: LessonRecord,
): Promise<void> {
  await storage.mkdir(candidateDir(dataDir, candidateId));
  await storage.writeAtomic(
    join(candidateDir(dataDir, candidateId), 'promotion.json'),
    `${JSON.stringify(record, null, 2)}\n`,
  );
}

async function invalid(
  deps: PromoteDeps,
  c: LearningCandidate,
  reason: string,
  opts: PromoteOptions,
  code: 'invalid' | 'stale' = 'invalid',
): Promise<PromoteResult> {
  const updated = await updateCandidate(
    deps.storage,
    deps.dataDir,
    c.id,
    { status: code, actor: opts.actor, reason },
    deps.now ?? Date.now,
  );
  return { ok: false, code, reason, candidate: updated };
}

export async function promoteLesson(
  deps: PromoteDeps,
  c: LearningCandidate,
  opts: PromoteOptions,
  existing: { kind: string } | null,
): Promise<PromoteResult> {
  const { storage, dataDir } = deps;
  const now = deps.now ?? Date.now;
  const path = playbookPath(dataDir, c.personalityId);
  if (c.destination !== path) {
    return invalid(deps, c, 'lesson destination must be the personality playbook', opts);
  }
  const parsed = parseLessonDelta(c.content);
  if (parsed === null) return invalid(deps, c, 'lesson content is not a valid delta', opts);
  const loaded = await loadPlaybook(storage, path, c.personalityId);
  if (!loaded.ok) {
    return { ok: false, code: 'not_promotable', reason: loaded.reason, candidate: c };
  }

  const prior = existing?.kind === 'lesson' ? (existing as LessonRecord) : null;
  let record: LessonRecord;
  if (prior !== null && prior.destination === path && isApplied(loaded.playbook, prior)) {
    record = prior; // crashed after the live write: converge on the record
  } else {
    const delta: LessonDelta = {
      add: (prior?.delta ?? parsed).add.map((e) => ({ ...e, sourceCandidateId: c.id })),
      remove: (prior?.delta ?? parsed).remove,
    };
    const applied = applyLessonDelta(loaded.playbook, delta);
    if (!applied.ok) return invalid(deps, c, applied.reason, opts, 'stale');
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
      reason: `promoted to ${path}${opts.reason ? ` — ${opts.reason}` : ''}`,
    },
    now,
  );
  return { ok: true, candidate: updated, record };
}

export async function checkLessonRollback(
  deps: PromoteDeps,
  candidate: LearningCandidate,
  record: LessonRecord,
): Promise<RollbackCheck> {
  const loaded = await loadPlaybook(deps.storage, record.destination, candidate.personalityId);
  if (!loaded.ok) return { ok: false, code: 'live_edited', reason: loaded.reason, candidate };
  const byId = new Map(loaded.playbook.entries.map((e) => [e.id, e]));
  const edited =
    !record.appliedAdds.every((e) => sameEntry(byId.get(e.id), e)) ||
    record.removed.some((e) => byId.has(e.id));
  if (edited) {
    return {
      ok: false,
      code: 'live_edited',
      reason: `${record.destination} has changed since it was promoted; rolling back would discard that edit`,
      candidate,
    };
  }
  return { ok: true, candidate, record };
}

/** Call only after `checkLessonRollback` passed. */
export async function rollbackLesson(
  deps: PromoteDeps,
  candidate: LearningCandidate,
  record: LessonRecord,
  opts: PromoteOptions,
): Promise<RollbackResult> {
  const loaded = await loadPlaybook(deps.storage, record.destination, candidate.personalityId);
  if (!loaded.ok) return { ok: false, code: 'live_edited', reason: loaded.reason, candidate };
  const inverse = applyLessonDelta(loaded.playbook, invertLessonDelta(record));
  if (!inverse.ok) {
    return { ok: false, code: 'live_edited', reason: inverse.reason, candidate };
  }
  await deps.storage.writeAtomic(record.destination, serializePlaybook(inverse.playbook));
  const updated = await updateCandidate(
    deps.storage,
    deps.dataDir,
    candidate.id,
    {
      status: 'rolled_back',
      actor: opts.actor,
      reason: `restored ${record.destination}${opts.reason ? ` — ${opts.reason}` : ''}`,
    },
    deps.now ?? Date.now,
  );
  return { ok: true, candidate: updated };
}
