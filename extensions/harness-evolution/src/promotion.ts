// Send, restore and reconcile (plan 05 Task D4, D13, D15, D20).
//
// The engine never writes a live personality file and never imports the learning inbox: a variant
// reaches the inbox through the injected `VariantInboxPort` (bound in packages/wiring/src/harness-inbox.ts)
// and the inbox decides. Archive bookkeeping after that decision is RECONCILED from the inbox's
// candidates, not pushed from `promote()` (D15), so the archive keeps its single writer.
//
// Enforcers, by guarantee (rule 12):
//   - send needs a recorded held-out win in TODAY's context and suite ... `submitContender`
//                                                 (`SQLiteEvolutionArchive.latestHeldout(id, contextHash, suiteVersion)`), re-judged by `wins`
//                                                 with the current gate: the newest completed query decides;
//                                                 `__tests__/reconcile.test.ts` "send requires ...", "send refuses a win from another ...".
//   - restore only of a root, a promoted/rolled-back variant, or a live ancestor ... `submitRestore`
//                                                 `restorable`; "restore refuses ...".
//   - a win is only valid against the live it was measured against ... `submitContender` `live_drifted`.
//   - restore re-checks today's surface and loader ... `submitRestore` (`checkVariant`,
//                                                 `checks.validate`); "restore of a variant whose files fail ...".
//   - restore and send go through the SAME inbox path (a `variant` candidate) ... both call `submitVariant`.
//   - nothing here writes live files ............ `__tests__/no-live-writes.test.ts` scans this directory.

import type { VariantBlobs } from './blobs';
import type { LivePersonality } from './generation';
import { type HeldoutGateConfig, unverifiedHint, wins } from './heldout';
import { sha256Hex, variantIdOf } from './manifest';
import { planRoot, type RootPlan } from './root';
import type { SQLiteEvolutionArchive } from './store';
import type { SurfaceInput } from './surface';
import type { PromotionState, VariantChecks, VariantRow } from './types';
import { checkVariant } from './variant-check';

/** `LearningCandidate.status`, as the inbox reports it. */
export type InboxStatus =
  | 'pending_replay'
  | 'pending_review'
  | 'promoted'
  | 'rejected'
  | 'rolled_back'
  | 'invalid'
  | 'stale';

export interface VariantSubmission {
  personalityId: string;
  variantId: string;
  runId: string | null;
  /** The archive's live variant at submit time. */
  baseVariantId: string | null;
  /** The live personality directory. */
  destination: string;
  files: Array<{
    rel: string;
    action: 'write' | 'remove';
    content?: string;
    baseHash: string | null;
  }>;
  /** Null for a restore. */
  heldout: {
    contender: number;
    live: number;
    n: number;
    verifiedShare: number;
    costPerPass: number;
  } | null;
  op: { kind: string; rationale: string } | null;
  /** `evolution:<runId>:<variantId>` or `restore:<variantId>`. */
  evidenceRef: string;
  digest: string;
  /** Who submitted it (D20: a web restore is `web`). Absent means the harness itself. */
  submitter?: Submitter;
}

/** The inbox candidate's `origin` and audit `actor` for a submission; default `evolution` / `harness`. */
export interface Submitter {
  origin: 'evolution' | 'web';
  actor: string;
}

export interface InboxVariantView {
  candidateId: string;
  variantId: string;
  status: InboxStatus;
  baseVariantId: string | null;
  updatedAt: string;
}

export interface VariantInboxPort {
  submit(submission: VariantSubmission): Promise<{ candidateId: string }>;
  /** Every `variant` candidate, optionally for one personality. */
  list(personalityId?: string): Promise<InboxVariantView[]>;
}

export interface PromotionDeps {
  archive: SQLiteEvolutionArchive;
  blobs: VariantBlobs;
  readLive(personalityId: string): Promise<LivePersonality>;
  inbox: VariantInboxPort;
  checks: VariantChecks;
  textChecks: SurfaceInput['textChecks'];
  /** TODAY's gate settings: `submitContender` re-runs `wins` with them (D12). */
  heldoutGate: HeldoutGateConfig;
  now?: () => string;
}

export type SendRefusal =
  | 'not_found'
  | 'not_eligible'
  | 'no_heldout_win'
  | 'live_drifted'
  | 'already_sent'
  | 'already_live'
  | 'nothing_to_send'
  | 'surface';

export type SendResult =
  | { ok: true; candidateId: string; variantId: string; personalityId: string; files: string[] }
  | { ok: false; code: SendRefusal; reason: string };

const refuse = (code: SendRefusal, reason: string): SendResult => ({ ok: false, code, reason });

type Changes = VariantSubmission['files'];

/** The files that turn live into the variant: write what differs, remove what the variant lacks. */
async function changesFrom(
  blobs: VariantBlobs,
  variant: VariantRow,
  live: LivePersonality,
): Promise<{ changes: Changes; full: Record<string, string | null> }> {
  const full = await blobs.load(variant.manifest);
  const changes: Changes = [];
  const rels = [...new Set([...Object.keys(full), ...Object.keys(live.files)])].sort();
  for (const rel of rels) {
    const want = full[rel] ?? null;
    const have = live.files[rel] ?? null;
    if (want === have) continue;
    const baseHash = have === null ? null : sha256Hex(have);
    if (want === null) changes.push({ rel, action: 'remove', baseHash });
    else changes.push({ rel, action: 'write', content: want, baseHash });
  }
  return { changes, full };
}

async function submitVariant(
  deps: PromotionDeps,
  variant: VariantRow,
  submission: Omit<VariantSubmission, 'personalityId' | 'variantId' | 'destination' | 'files'>,
  live: LivePersonality,
  changes: Changes,
): Promise<SendResult> {
  const { candidateId } = await deps.inbox.submit({
    personalityId: variant.personalityId,
    variantId: variant.id,
    destination: live.dir,
    files: changes,
    ...submission,
  });
  deps.archive.setPromotionState(variant.id, 'pending', candidateId);
  return {
    ok: true,
    candidateId,
    variantId: variant.id,
    personalityId: variant.personalityId,
    files: changes.map((c) => c.rel),
  };
}

/** The evaluation context `send` must find a win in: the same values `climb` hashes (D17). */
export interface CurrentEvalContext {
  /** `contextHash(suite, 'heldout', context)`. */
  contextHash: string;
  suiteVersion: string;
}

/** Send a held-out winner to the inbox. Never writes a live file; a human approves there (D13). */
export async function submitContender(
  deps: PromotionDeps,
  variantId: string,
  current: CurrentEvalContext,
): Promise<SendResult> {
  const { archive, blobs } = deps;
  const variant = archive.getVariant(variantId);
  if (!variant) return refuse('not_found', `No variant ${variantId}`);
  if (variant.status !== 'admitted') {
    return refuse(
      'not_eligible',
      `Variant is ${variant.status}; only an admitted variant can be sent`,
    );
  }
  if (variant.promotionState === 'pending' || variant.promotionState === 'promoted') {
    return refuse(
      'already_sent',
      `Variant is already ${variant.promotionState} (candidate ${variant.candidateId ?? '?'})`,
    );
  }
  const win = archive.latestHeldout(variant.id, current.contextHash, current.suiteVersion);
  if (!win?.live) {
    return refuse(
      'no_heldout_win',
      'No recorded held-out win for this variant under the current eval suite, models and scorer. `ethos harness climb` records one when a contender beats live on held-out tasks.',
    );
  }
  // The NEWEST completed query decides, judged by today's gate, not by the stored flag.
  const verdict = wins(win.contender, win.live, deps.heldoutGate);
  if (!verdict.wins) {
    const hint = unverifiedHint(verdict.reasons);
    return refuse(
      'no_heldout_win',
      `The latest held-out result does not pass the current gate: ${verdict.reasons.join('; ')}.${
        hint ? ` ${hint}.` : ''
      }`,
    );
  }
  const live = await deps.readLive(variant.personalityId);
  const liveId = variantIdOf({
    personalityId: variant.personalityId,
    files: blobs.hashesOf(live.files),
  });
  if (liveId !== win.query.liveVariantId) {
    return refuse(
      'live_drifted',
      'The live personality changed since the held-out win; the win no longer describes a change to it. Run `ethos harness climb` again.',
    );
  }
  const { changes } = await changesFrom(blobs, variant, live);
  if (changes.length === 0)
    return refuse('nothing_to_send', 'The variant equals the live personality');

  const c = win.contender;
  const costPerPass = c.costUsd / Math.max(1, c.passes);
  const heldout = {
    contender: c.meanScore,
    live: win.live.meanScore,
    n: c.n,
    verifiedShare: c.verifiedShare,
    costPerPass,
  };
  const op = variant.op ? { kind: variant.op.kind, rationale: variant.op.rationale } : null;
  const digest = [
    `held-out win: ${heldout.contender.toFixed(3)} vs live ${heldout.live.toFixed(3)} (n=${heldout.n}, verified ${(heldout.verifiedShare * 100).toFixed(0)}%, $${costPerPass.toFixed(4)}/pass)`,
    op ? `op: ${op.kind} — ${op.rationale}` : 'op: -',
    // `wins` (heldout.ts) notes a win measured with minVerifiedShare 0 and no verified score.
    ...verdict.notes,
  ].join('\n');
  return submitVariant(
    deps,
    variant,
    {
      runId: variant.runId,
      baseVariantId: liveId,
      heldout,
      op,
      evidenceRef: `evolution:${variant.runId ?? '-'}:${variant.id}`,
      digest,
    },
    live,
    changes,
  );
}

/** D20 "ancestor": a root, a variant that was promoted or rolled back, or one on the live lineage. */
function restorable(archive: SQLiteEvolutionArchive, variant: VariantRow, liveId: string): boolean {
  if (variant.status === 'root') return true;
  if (variant.promotionState === 'promoted' || variant.promotionState === 'rolled_back')
    return true;
  const pointer = archive.live(variant.personalityId);
  const onLineage = (id: string | null): boolean =>
    id !== null && archive.ancestorIds(id).includes(variant.id);
  return onLineage(liveId) || onLineage(pointer);
}

/**
 * Restore a root or admitted variant (any ancestor) through the inbox (D20). No held-out win is
 * claimed, so the human approves it as a rollback of the personality; today's surface and loader
 * checks still apply.
 */
export async function submitRestore(
  deps: PromotionDeps,
  variantId: string,
  submitter?: Submitter,
): Promise<SendResult> {
  const { archive, blobs } = deps;
  const variant = archive.getVariant(variantId);
  if (!variant) return refuse('not_found', `No variant ${variantId}`);
  if (variant.status !== 'root' && variant.status !== 'admitted') {
    return refuse(
      'not_eligible',
      `Variant is ${variant.status}; only a root or admitted variant can be restored`,
    );
  }
  if (variant.promotionState === 'pending') {
    return refuse(
      'already_sent',
      `Variant already has a pending candidate (${variant.candidateId ?? '?'})`,
    );
  }
  const plan = await planRoot({ archive, blobs, readLive: deps.readLive }, variant.personalityId);
  if (plan.liveId === variant.id) return refuse('already_live', 'That variant is already live');
  if (!restorable(archive, variant, plan.liveId)) {
    return refuse(
      'not_eligible',
      'Only an ancestor of the live variant, a root, or a variant that was promoted before can be restored (D20)',
    );
  }
  const { changes, full } = await changesFrom(blobs, variant, plan.live);
  if (changes.length === 0)
    return refuse('nothing_to_send', 'The variant equals the live personality');

  const today = await checkVariantToday(deps, variant, plan, full);
  if (!today.ok) return refuse('surface', today.reason);

  return submitVariant(
    deps,
    variant,
    {
      runId: null,
      baseVariantId: plan.liveId,
      heldout: null,
      op: null,
      evidenceRef: `restore:${variant.id}`,
      digest: `restore ancestor ${variant.id}`,
      ...(submitter ? { submitter } : {}),
    },
    plan.live,
    changes,
  );
}

/**
 * Today's surface and loader checks for a variant against the live personality: the universe is
 * the CURRENT epoch's root (D16), not the variant's own. Used by restore (D20) and, through the
 * promote port in packages/wiring/src/harness-promote.ts, again at promote time (D14).
 */
export async function checkVariantToday(
  deps: Pick<PromotionDeps, 'archive' | 'blobs' | 'checks' | 'textChecks'>,
  variant: VariantRow,
  plan: RootPlan,
  full: Readonly<Record<string, string | null>>,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const root = plan.existed ? deps.archive.getVariant(plan.epochRootId) : null;
  const epochRoot = root ? await deps.blobs.load(root.manifest) : plan.live.files;
  const res = await checkVariant({
    epochRoot,
    child: full,
    hasSkillsDir: plan.live.hasSkillsDir,
    textChecks: deps.textChecks,
    checks: deps.checks,
    personalityId: variant.personalityId,
  });
  if (!res.ok) return { ok: false, reason: `${res.code}: ${res.detail}` };
  return { ok: true };
}

function stateOf(status: InboxStatus): PromotionState {
  switch (status) {
    case 'pending_replay':
    case 'pending_review':
      return 'pending';
    case 'promoted':
      return 'promoted';
    case 'rejected':
    case 'invalid':
      return 'rejected';
    case 'rolled_back':
      return 'rolled_back';
    case 'stale':
      return 'stale';
    default: {
      const never: never = status;
      throw new Error(`Unhandled inbox status: ${String(never)}`);
    }
  }
}

/**
 * D15: read the inbox's `variant` candidates (oldest decision first) and bring the archive's
 * `promotion_state` and live pointer in line. Idempotent; candidates for unknown variants are ignored.
 * `promoted` moves the live pointer to the variant; `rolled_back` moves it back to the live variant
 * the candidate was submitted against, but only if the variant is still the pointer.
 */
export async function reconcilePromotions(
  deps: Pick<PromotionDeps, 'archive' | 'inbox' | 'now'>,
  personalityId?: string,
): Promise<void> {
  const { archive } = deps;
  const at = (deps.now ?? (() => new Date().toISOString()))();
  const views = chosenViews(await deps.inbox.list(personalityId));
  for (const view of views) {
    const variant = archive.getVariant(view.variantId);
    if (!variant) continue;
    const state = stateOf(view.status);
    if (variant.promotionState !== state || variant.candidateId !== view.candidateId) {
      archive.setPromotionState(variant.id, state, view.candidateId);
    }
    const pid = variant.personalityId;
    if (state === 'promoted') {
      if (archive.live(pid) !== variant.id) archive.setLive(pid, variant.id, at);
    } else if (state === 'rolled_back') {
      const base = view.baseVariantId;
      if (archive.live(pid) === variant.id && base !== null && archive.getVariant(base)) {
        archive.setLive(pid, base, at);
      }
    }
  }
}

/**
 * One view per variant, oldest first. A variant can have several candidates (a send, then a restore);
 * the newest wins, except that a newer `stale` / rejected one never hides an earlier promoted or
 * rolled-back one, which would otherwise make the two flip the archive on every pass.
 */
function chosenViews(all: readonly InboxVariantView[]): InboxVariantView[] {
  const byTime = [...all].sort((a, b) =>
    a.updatedAt < b.updatedAt ? -1 : a.updatedAt > b.updatedAt ? 1 : 0,
  );
  const perVariant = new Map<string, InboxVariantView[]>();
  for (const v of byTime) {
    const list = perVariant.get(v.variantId);
    if (list) list.push(v);
    else perVariant.set(v.variantId, [v]);
  }
  const chosen: InboxVariantView[] = [];
  for (const views of perVariant.values()) {
    const latest = views[views.length - 1];
    if (!latest) continue;
    const unusable = (v: InboxVariantView): boolean => {
      const state = stateOf(v.status);
      return state === 'stale' || state === 'rejected';
    };
    const settled = views.filter((v) => {
      const state = stateOf(v.status);
      return state === 'promoted' || state === 'rolled_back';
    });
    const settledLast = settled[settled.length - 1];
    chosen.push(unusable(latest) && settledLast ? settledLast : latest);
  }
  return chosen.sort((a, b) =>
    a.updatedAt < b.updatedAt ? -1 : a.updatedAt > b.updatedAt ? 1 : 0,
  );
}
