// `promoteVariant` / `rollbackVariant` (plan 05 D14): apply a whole-personality variant through
// injected per-file writers. `promote.ts` dispatches here; this file owns nothing else.
//
// What each call guarantees, and where it is enforced:
//   - Malformed content, an unknown or forbidden path, a `remove` of anything but a skill, or a
//     `baseHash` that does not match the files is refused `invalid` before any read of live bytes
//     (`promoteVariant`, `parseVariantContent`, `variantBaseHash`).
//   - The surface is re-checked at promote time with today's live files (`deps.checkVariant`, bound
//     to `checkVariantSurface` + `variantChecks.validate` in packages/wiring/src/harness-promote.ts).
//   - Every file's live hash must equal its `baseHash` (or already be the promoted bytes), else the
//     candidate is `stale` and NOTHING is written (`promoteVariant`, "R6 stale" test).
//   - A locked skill refuses with `locked`, leaving status and files unchanged, before any snapshot
//     (`deps.isSkillLocked`; the write-time lock check is `deps.writeSkill`, plan skill-history D7).
//   - Prior bytes are snapshotted to `candidates/<id>/prior/<n>` and `promotion.json` is written
//     BEFORE the first live write, so a crashed promotion can be retried (per-file `alreadyApplied`
//     by promoted hash) or rolled back ("R6 retry ... converges").
//   - Order: skills, then `config.yaml`/`toolset.yaml` through `definitionBytes.write` with
//     `expectedHash`, then `SOUL.md` through `expressions.evolveExpression` so the Learning Log and
//     `.expression-history/` record it. Rollback runs in reverse ("rollback restores in reverse order").
//   - A definition write that fails after earlier files landed returns `stale` WITHOUT changing the
//     candidate's status, so retry and rollback stay possible ('definition write failure after skills').
//   - Rollback refuses `live_edited` when a file is neither at its promoted bytes nor already restored
//     (`checkVariantRollback`), so a retry after a partial rollback skips what is restored
//     ('rollback retry after a partial rollback'); `promote.ts` `checkRollback` refuses `not_latest`
//     when a later Expression-touching candidate is promoted. A variant that touched `toolset.yaml` /
//     `config.yaml` is refused `not_promotable` without `definitionBytes`, before any write.
//
// LIMITATION: variant writes are per-file atomic, not cross-file atomic. A crash mid-apply leaves a
// mix, recoverable by retry or rollback (snapshots exist before the first write). A crash between
// `evolveExpression` and the record update leaves SOUL.md changed with no promoted hash: a retry
// treats SOUL.md as applied when its Expression equals the variant's ('R6 retry after a crash between
// evolveExpression and the record') and completes, but the Expression revision id was never recorded,
// so rolling that candidate back refuses `no_record`; revert it with `ethos personality revert`.

import { join } from 'node:path';
import type { Storage } from '@ethosagent/types';
import { candidateDir } from './paths';
import type {
  PromoteDeps,
  PromoteOptions,
  PromoteResult,
  PromotionRecord,
  RollbackCheck,
  RollbackResult,
  VariantRecord,
  VariantRecordFile,
} from './promote';
import { type LearningCandidate, sha256Hex, updateCandidate } from './store';
import {
  compareVariantRel,
  parseVariantContent,
  type VariantCandidateContent,
  type VariantFileChange,
  variantBaseHash,
} from './variant-content';

const SKILL_REL = /^skills\/[a-zA-Z0-9_-]+\.md$/;

/** 0 skills, 1 definition files, 2 SOUL.md; null = not on the variant surface. */
function phaseOf(rel: string): 0 | 1 | 2 | null {
  if (rel === 'SOUL.md') return 2;
  if (rel === 'toolset.yaml' || rel === 'config.yaml') return 1;
  return SKILL_REL.test(rel) ? 0 : null;
}

const isDefinitionRel = (rel: string): rel is 'toolset.yaml' | 'config.yaml' =>
  rel === 'toolset.yaml' || rel === 'config.yaml';

export function variantPriorPath(dataDir: string, candidateId: string, n: number): string {
  return join(candidateDir(dataDir, candidateId), 'prior', String(n));
}

function recordPath(dataDir: string, candidateId: string): string {
  return join(candidateDir(dataDir, candidateId), 'promotion.json');
}

async function writeRecord(
  storage: Storage,
  dataDir: string,
  candidateId: string,
  record: PromotionRecord,
): Promise<void> {
  await storage.writeAtomic(
    recordPath(dataDir, candidateId),
    `${JSON.stringify(record, null, 2)}\n`,
  );
}

async function refuse(
  deps: PromoteDeps,
  candidate: LearningCandidate,
  code: 'invalid' | 'stale',
  reason: string,
  opts: PromoteOptions,
): Promise<PromoteResult> {
  const updated = await updateCandidate(
    deps.storage,
    deps.dataDir,
    candidate.id,
    { status: code, actor: opts.actor, reason },
    deps.now ?? Date.now,
  );
  return { ok: false, code, reason, candidate: updated };
}

function refuseLocked(candidate: LearningCandidate, rel: string): PromoteResult {
  const id = rel.replace(/^skills\//, '').replace(/\.md$/, '');
  return {
    ok: false,
    code: 'locked',
    reason: `${id} is locked — unlock it on the Skills page or with \`ethos skills unlock ${id} --personality ${candidate.personalityId}\``,
    candidate,
  };
}

function validate(content: VariantCandidateContent): string | null {
  const seen = new Set<string>();
  for (const f of content.files) {
    if (phaseOf(f.rel) === null) return `${f.rel} is not on the variant surface`;
    if (seen.has(f.rel)) return `${f.rel} appears twice`;
    seen.add(f.rel);
    if (f.action === 'remove' && phaseOf(f.rel) !== 0) {
      return `${f.rel} cannot be removed (only skills can)`;
    }
  }
  return null;
}

function ordered(files: readonly VariantFileChange[]): VariantFileChange[] {
  return [...files].sort(
    (a, b) => (phaseOf(a.rel) ?? 9) - (phaseOf(b.rel) ?? 9) || compareVariantRel(a.rel, b.rel),
  );
}

interface Plan {
  file: VariantFileChange;
  n: number;
  abs: string;
  live: string | null;
  /** `applied`: already at the promoted bytes. `recovered`: SOUL.md already carried the variant's
   * Expression (a crash before the record update). `pending`: still to write. */
  state: 'pending' | 'applied' | 'recovered';
  bytes: string | null;
  promotedHash: string | null;
}

/** Read every file's live bytes and decide what is left to write; `stale` when live moved. */
async function buildPlan(
  deps: PromoteDeps,
  candidate: LearningCandidate,
  files: readonly VariantFileChange[],
  prior: VariantRecord | null,
  opts: PromoteOptions,
  soulExpression: (md: string) => string,
): Promise<Plan[] | PromoteResult> {
  const plans: Plan[] = [];
  for (const [n, file] of files.entries()) {
    const abs = join(candidate.destination, file.rel);
    const live = await deps.storage.read(abs);
    const liveHash = live === null ? null : sha256Hex(live);
    const done = prior?.files[n];
    const applied =
      done !== undefined &&
      (file.action === 'remove'
        ? liveHash === null
        : done.promotedHash !== null && liveHash === done.promotedHash);
    const recovered =
      !applied &&
      prior !== null &&
      phaseOf(file.rel) === 2 &&
      file.action === 'write' &&
      live !== null &&
      soulExpression(live) === soulExpression(file.content ?? '');
    if (!applied && !recovered && liveHash !== file.baseHash) {
      return refuse(deps, candidate, 'stale', `live file changed since submit: ${abs}`, opts);
    }
    plans.push({
      file,
      n,
      abs,
      live,
      state: recovered ? 'recovered' : applied ? 'applied' : 'pending',
      bytes: file.action === 'write' ? (file.content ?? '') : null,
      promotedHash: recovered ? liveHash : (done?.promotedHash ?? null),
    });
  }
  return plans;
}

/** Frontmatter, vet and lock checks for every skill still to be written; null when all pass. */
async function vetSkills(
  deps: PromoteDeps,
  candidate: LearningCandidate,
  plans: readonly Plan[],
  opts: PromoteOptions,
): Promise<PromoteResult | null> {
  for (const p of plans) {
    if (p.state !== 'pending' || phaseOf(p.file.rel) !== 0) continue;
    if (p.bytes !== null) {
      const fm = deps.checkSkillFrontmatter(p.bytes);
      if (!fm.ok) {
        return refuse(
          deps,
          candidate,
          'invalid',
          `${p.file.rel}: invalid frontmatter: ${fm.error}`,
          opts,
        );
      }
      const vetted = deps.vetSkill(p.bytes, {
        candidateId: candidate.id,
        personalityId: candidate.personalityId,
      });
      if (!vetted.ok)
        return refuse(deps, candidate, 'invalid', `${p.file.rel}: ${vetted.error}`, opts);
      p.bytes = vetted.content;
    }
    if (await deps.isSkillLocked(p.abs)) return refuseLocked(candidate, p.file.rel);
  }
  return null;
}

/** Snapshot every file's prior bytes, then write `promotion.json`, BEFORE the first live write. */
async function snapshotAndRecord(
  deps: PromoteDeps,
  candidate: LearningCandidate,
  plans: readonly Plan[],
  variantId: string,
  now: () => number,
): Promise<VariantRecord> {
  const { storage, dataDir } = deps;
  await storage.mkdir(join(candidateDir(dataDir, candidate.id), 'prior'));
  const entries: VariantRecordFile[] = [];
  for (const p of plans) {
    if (p.live !== null) {
      await storage.writeAtomic(variantPriorPath(dataDir, candidate.id, p.n), p.live);
    }
    entries.push({
      rel: p.file.rel,
      abs: p.abs,
      n: p.n,
      action: p.file.action,
      prior: p.live === null ? 'absent' : 'snapshot',
      promotedHash: p.file.action === 'remove' ? null : p.promotedHash,
    });
  }
  const record: VariantRecord = {
    kind: 'variant',
    variantId,
    destination: candidate.destination,
    files: entries,
    soul: null,
    promotedAt: new Date(now()).toISOString(),
  };
  await writeRecord(storage, dataDir, candidate.id, record);
  return record;
}

/** Rolling back a variant that touched toolset.yaml / config.yaml needs the definition writer. */
function needsDefinitionWriter(deps: PromoteDeps, record: VariantRecord): boolean {
  return !deps.definitionBytes && record.files.some((f) => isDefinitionRel(f.rel));
}

export async function promoteVariant(
  deps: PromoteDeps,
  candidate: LearningCandidate,
  opts: PromoteOptions,
  existingRecord: PromotionRecord | null,
): Promise<PromoteResult> {
  const { storage, dataDir } = deps;
  const now = deps.now ?? Date.now;
  const { checkVariant, definitionBytes, soulExpression } = deps;
  if (!checkVariant || !definitionBytes || !soulExpression) {
    return {
      ok: false,
      code: 'not_promotable',
      reason: 'Variant promotion is not wired in this host (no surface check or definition writer)',
      candidate,
    };
  }
  if (candidate.op !== 'update') {
    return refuse(deps, candidate, 'invalid', `a variant candidate cannot ${candidate.op}`, opts);
  }
  const content = parseVariantContent(candidate.content);
  if (!content) return refuse(deps, candidate, 'invalid', 'variant content is malformed', opts);
  if (variantBaseHash(content.files) !== candidate.baseHash) {
    return refuse(deps, candidate, 'invalid', 'baseHash does not match the variant files', opts);
  }
  const bad = validate(content);
  if (bad) return refuse(deps, candidate, 'invalid', bad, opts);

  const checked = await checkVariant({
    personalityId: candidate.personalityId,
    variantId: content.variantId,
    files: content.files,
  });
  if (!checked.ok) {
    return refuse(deps, candidate, 'invalid', `surface check failed: ${checked.reason}`, opts);
  }

  const files = ordered(content.files);
  const prior =
    existingRecord?.kind === 'variant' &&
    existingRecord.variantId === content.variantId &&
    existingRecord.files.length === files.length &&
    files.every((f, n) => existingRecord.files[n]?.rel === f.rel)
      ? existingRecord
      : null;

  const built = await buildPlan(deps, candidate, files, prior, opts, soulExpression);
  if (!Array.isArray(built)) return built;
  const plans = built;

  const vetRefusal = await vetSkills(deps, candidate, plans, opts);
  if (vetRefusal) return vetRefusal;
  for (const p of plans) {
    const phase = phaseOf(p.file.rel);
    if ((phase === 0 || phase === 1) && p.bytes !== null) p.promotedHash = sha256Hex(p.bytes);
  }

  let record = prior ?? (await snapshotAndRecord(deps, candidate, plans, content.variantId, now));

  const meta = { actor: opts.actor ?? 'learning', candidateId: candidate.id };
  const recovered = plans.filter((p) => p.state === 'recovered');
  if (recovered.length > 0) {
    record = {
      ...record,
      files: record.files.map((f) => {
        const r = recovered.find((p) => p.file.rel === f.rel);
        return r ? { ...f, promotedHash: r.promotedHash } : f;
      }),
    };
    await writeRecord(storage, dataDir, candidate.id, record);
  }
  for (const p of plans) {
    if (p.state !== 'pending') continue;
    const phase = phaseOf(p.file.rel);
    if (phase === 0) {
      if (p.bytes === null) {
        await deps.rollbackSkill(p.abs, null, { ...meta, note: 'removed by variant' });
      } else {
        const written = await deps.writeSkill(p.abs, p.bytes, meta);
        if (!written.ok) return refuseLocked(candidate, p.file.rel);
      }
    } else if (phase === 1 && isDefinitionRel(p.file.rel) && p.bytes !== null) {
      const written = await definitionBytes.write(candidate.personalityId, p.file.rel, p.bytes, {
        ...(p.file.baseHash !== null ? { expectedHash: p.file.baseHash } : {}),
      });
      if (!written.ok) {
        // Earlier files may already be live: leave the status alone so retry or rollback still work.
        return {
          ok: false,
          code: 'stale',
          reason: `${p.file.rel} changed: ${written.reason}`,
          candidate,
        };
      }
    } else if (phase === 2 && p.bytes !== null) {
      const { entry } = await deps.expressions.evolveExpression(
        candidate.personalityId,
        soulExpression(p.bytes),
        {
          summary: `evolution ${content.variantId}`,
          evidenceRef: candidate.evidence.ref ?? `evolution:${content.variantId}`,
        },
      );
      const after = await storage.read(p.abs);
      record = {
        ...record,
        files: record.files.map((f) =>
          f.rel === p.file.rel
            ? { ...f, promotedHash: after === null ? null : sha256Hex(after) }
            : f,
        ),
        soul: { revisionId: entry.revisionId, prevExpressionRef: entry.prevExpressionRef },
      };
      await writeRecord(storage, dataDir, candidate.id, record);
    }
  }

  const updated = await updateCandidate(
    storage,
    dataDir,
    candidate.id,
    {
      status: 'promoted',
      actor: opts.actor,
      reason: opts.reason
        ? `promoted variant ${content.variantId} — ${opts.reason}`
        : `promoted variant ${content.variantId}`,
    },
    now,
  );
  return { ok: true, candidate: updated, record };
}

type FileState = 'promoted' | 'restored' | 'edited';

/**
 * Where one file stands: at its promoted bytes, already restored (a rollback that stopped midway),
 * or changed by someone else. SOUL.md counts as restored when its Expression equals the snapshot's,
 * because reverting appends a Learning Log entry and so never reproduces the snapshot's bytes.
 */
async function fileState(
  deps: PromoteDeps,
  candidate: LearningCandidate,
  f: VariantRecordFile,
): Promise<FileState> {
  const live = await deps.storage.read(f.abs);
  const liveHash = live === null ? null : sha256Hex(live);
  const promoted = f.action === 'remove' ? null : f.promotedHash;
  if (liveHash === promoted && (f.action === 'remove' || promoted !== null)) return 'promoted';
  if (f.prior === 'absent') return live === null ? 'restored' : 'edited';
  const snapshot = await deps.storage.read(variantPriorPath(deps.dataDir, candidate.id, f.n));
  if (snapshot === null) return 'edited';
  if (liveHash === sha256Hex(snapshot)) return 'restored';
  if (
    phaseOf(f.rel) === 2 &&
    live !== null &&
    deps.soulExpression &&
    deps.soulExpression(live) === deps.soulExpression(snapshot)
  ) {
    return 'restored';
  }
  return 'edited';
}

/** Every file must be at its promoted bytes or already restored, and its snapshot must exist. */
export async function checkVariantRollback(
  deps: PromoteDeps,
  candidate: LearningCandidate,
  record: VariantRecord,
): Promise<RollbackCheck> {
  const { storage, dataDir } = deps;
  if (needsDefinitionWriter(deps, record)) {
    return {
      ok: false,
      code: 'not_promotable',
      reason:
        'Variant rollback is not wired in this host (no definition writer), and this variant changed toolset.yaml or config.yaml',
      candidate,
    };
  }
  for (const f of record.files) {
    if (
      f.prior === 'snapshot' &&
      !(await storage.exists(variantPriorPath(dataDir, candidate.id, f.n)))
    ) {
      return {
        ok: false,
        code: 'no_record',
        reason: `The prior snapshot of ${f.rel} is missing`,
        candidate,
      };
    }
    if (phaseOf(f.rel) === 1 && f.prior === 'absent') {
      return {
        ok: false,
        code: 'no_record',
        reason: `${f.rel} did not exist before the variant and cannot be removed`,
        candidate,
      };
    }
    if (f.action === 'write' && f.promotedHash === null) {
      return {
        ok: false,
        code: phaseOf(f.rel) === 2 ? 'no_record' : 'live_edited',
        reason: `${f.rel} was never recorded as applied`,
        candidate,
      };
    }
    if ((await fileState(deps, candidate, f)) === 'edited') {
      return {
        ok: false,
        code: 'live_edited',
        reason: `${f.abs} has changed since it was promoted; rolling back would discard that edit`,
        candidate,
      };
    }
  }
  return { ok: true, candidate, record };
}

export async function rollbackVariant(
  deps: PromoteDeps,
  candidate: LearningCandidate,
  record: VariantRecord,
  opts: PromoteOptions,
): Promise<RollbackResult> {
  const { storage, dataDir } = deps;
  const meta = { actor: opts.actor ?? 'rollback', candidateId: candidate.id };
  if (needsDefinitionWriter(deps, record)) {
    return {
      ok: false,
      code: 'not_promotable',
      reason: 'Variant rollback is not wired in this host (no definition writer)',
      candidate,
    };
  }
  for (const f of [...record.files].reverse()) {
    if ((await fileState(deps, candidate, f)) === 'restored') continue;
    const phase = phaseOf(f.rel);
    const priorBytes =
      f.prior === 'snapshot'
        ? await storage.read(variantPriorPath(dataDir, candidate.id, f.n))
        : null;
    if (f.prior === 'snapshot' && priorBytes === null) {
      return {
        ok: false,
        code: 'no_record',
        reason: `The prior snapshot of ${f.rel} is missing`,
        candidate,
      };
    }
    if (phase === 2) {
      if (!record.soul) {
        return {
          ok: false,
          code: 'no_record',
          reason: 'No Expression revision was recorded',
          candidate,
        };
      }
      await deps.expressions.revertExpression(
        candidate.personalityId,
        record.soul.prevExpressionRef,
      );
    } else if (
      phase === 1 &&
      isDefinitionRel(f.rel) &&
      priorBytes !== null &&
      deps.definitionBytes
    ) {
      const written = await deps.definitionBytes.write(candidate.personalityId, f.rel, priorBytes, {
        ...(f.promotedHash !== null ? { expectedHash: f.promotedHash } : {}),
      });
      if (!written.ok) {
        return {
          ok: false,
          code: 'live_edited',
          reason: `${f.rel} changed during rollback: ${written.reason}`,
          candidate,
        };
      }
    } else if (phase === 0) {
      await deps.rollbackSkill(f.abs, priorBytes, meta);
    }
  }
  const updated = await updateCandidate(
    storage,
    dataDir,
    candidate.id,
    {
      status: 'rolled_back',
      actor: opts.actor,
      reason: opts.reason
        ? `restored ${record.files.length} file(s) of variant ${record.variantId} — ${opts.reason}`
        : `restored ${record.files.length} file(s) of variant ${record.variantId}`,
    },
    deps.now ?? Date.now,
  );
  return { ok: true, candidate: updated };
}
