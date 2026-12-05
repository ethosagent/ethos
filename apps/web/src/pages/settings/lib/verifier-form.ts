// The `goals.verifier.*` block of the Settings form (verifier-first goals Task F4): its shape, the load from
// `config.get`, the page-Save patch, and the small pure helpers the Execution pane and the personality editor
// use. `goals.verifier.personalities` is NOT in the form: the personality editor's Execution tab writes it, and
// the page Save never touches it (the same omission `evolution-form.ts` makes for `evolution.personalities`).

import {
  GOAL_VERIFIER_CONFIG_DEFAULTS as D,
  type GoalEvidencePruneOutput,
  type GoalVerifierConfigPatch,
  type GoalVerifierConfigView,
} from '@ethosagent/web-contracts';

type Limits = GoalVerifierConfigView['limits'];

export interface GoalVerifierFormValues {
  mode: 'off' | 'optional' | 'required';
  smallGoalUsd: number | null;
  skipOrigins: string[];
  autoApprove: 'never' | 't0';
  image: string;
  /** `driver=image` lines. */
  images: string;
  memoryMb: number | null;
  diskMb: number | null;
  maxVerifySec: number | null;
  judge: { models: string[]; sameFamily: 'review' | 'allow' };
  /** `alias=family` lines. */
  families: string;
  /** `platform=id,id` lines. */
  channelApprovers: string;
  evidenceRetentionDays: number | null;
  limits: {
    listingBytes: number | null;
    fileBytes: number | null;
    utilityTimeoutSec: number | null;
    preludeTimeoutSec: number | null;
    cpTimeoutSec: number | null;
  };
  /** Record keys present when loaded, so a line deleted in the form is sent as a removal. Not a control. */
  loaded: { images: string[]; families: string[]; channelApprovers: string[] };
}

export const VERIFIER_RESTART_NOTICE =
  'Changing goals.verifier.mode, or any setting here, takes effect after you restart Ethos: the verifier is composed once when the server starts. Goals that already have locked checks keep verifying until they finish.';

const IMAGE_REF = /^[A-Za-z0-9][A-Za-z0-9._/:-]*@sha256:[0-9a-f]{64}$/;
const KEY_RULES = {
  images: /^[a-z][a-z0-9_]*$/,
  families: /^[A-Za-z0-9][\w.-]*$/,
  channelApprovers: /^[a-z][a-z0-9_-]*$/,
} as const;
const FAMILY = /^[a-z0-9][a-z0-9_-]*$/;
type Group = keyof typeof KEY_RULES;

export function imageRefError(value: string): string | null {
  const v = value.trim();
  if (v === '' || IMAGE_REF.test(v)) return null;
  return 'Must be digest-pinned: <image>@sha256:<64 hex digits>. Get the digest with `docker buildx imagetools inspect <image>`.';
}

/** Why a small-goal budget cannot be saved: the writer would serialize it in exponent form (1e-7), which the loader refuses. */
export function usdError(value: number | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (value < 0) return 'Must be zero or more.';
  return /^\d+(\.\d+)?$/.test(String(value))
    ? null
    : 'Use a plain decimal amount (at most a few decimal places, no exponent form).';
}

function lines(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
}

function entries(text: string): Array<[string, string]> {
  return lines(text).map((l) => {
    const at = l.indexOf('=');
    return at < 0 ? [l, ''] : [l.slice(0, at).trim(), l.slice(at + 1).trim()];
  });
}

/** Why a `key=value` block is not valid for `group`, naming the offending line; null when it is. */
export function keyValueLinesError(group: Group, text: string): string | null {
  const seen = new Set<string>();
  for (const [key, value] of entries(text)) {
    if (!KEY_RULES[group].test(key)) return `"${key}" is not a valid name here.`;
    // An approver line with no ids is what a stored empty list loads as; saving it removes the key.
    if (value === '' && group !== 'channelApprovers') return `${key}: give a value after "=".`;
    if (seen.has(key)) return `${key} appears twice.`;
    seen.add(key);
    if (group === 'images') {
      const bad = imageRefError(value);
      if (bad) return `${key}: ${bad}`;
    }
    if (group === 'families' && !FAMILY.test(value.toLowerCase())) {
      return `${key}: "${value}" is not a model family name such as meta.`;
    }
  }
  return null;
}

export function personalitiesSummary(list: readonly string[]): string {
  return list.length === 0 ? 'Every personality' : list.join(', ');
}

/**
 * Empty `goals.verifier.personalities` means every personality (`needsApproval`, extensions/goal-verifier
 * verifier.ts; ruling P31: no terminal filter). An explicit list is frozen: a personality created later is not in it.
 */
export const FROZEN_LIST_NOTICE =
  'Personalities created later are not verified unless you add them.';

/** Said once when a switch-off turns "every personality" into an explicit list; null for any other change. */
export function switchOffNotice(list: readonly string[], on: boolean): string | null {
  return !on && list.length === 0 ? FROZEN_LIST_NOTICE : null;
}

/** What the personality editor's verifier switch shows for `list` (the stored `goals.verifier.personalities`). */
export function verifierSwitchView(i: {
  list: readonly string[];
  id: string;
  allIds: readonly string[];
  mode: 'off' | 'optional' | 'required';
}): { checked: boolean; lastOne: boolean; note: string } {
  const checked = i.list.length === 0 || i.list.includes(i.id);
  // Switching off would leave nobody listed, which reads as "everyone": say so rather than offer it.
  const lastOne =
    checked && togglePersonalityInVerifierList(i.list, i.id, false, i.allIds) === null;
  const status =
    i.mode === 'off'
      ? 'The verifier is off. Turn it on in Settings, Execution, Goal verification.'
      : lastOne
        ? 'This is the only listed personality; set the verifier mode to off to stop verifying.'
        : 'A change takes effect after you restart Ethos.';
  const note = `goals.verifier.personalities: ${personalitiesSummary(i.list)}. ${status}${
    i.list.length > 0 ? ` ${FROZEN_LIST_NOTICE}` : ''
  }`;
  return { checked, lastOne, note };
}

/** One sentence per trust-relevant setting currently chosen in the form (shown beside the controls). */
export function verifierRiskWarnings(
  v: Pick<GoalVerifierFormValues, 'autoApprove' | 'judge' | 'families' | 'channelApprovers'>,
): string[] {
  const out: string[] = [];
  if (v.autoApprove === 't0') {
    out.push('Auto-approve t0: low-risk check sets are locked without a person reading them.');
  }
  if (v.judge.sameFamily === 'allow') {
    out.push(
      'Same-family judging allowed: the worker model family can judge its own rubric, so the goal level drops to verified_host.',
    );
  }
  if (lines(v.families).length > 0) {
    out.push(
      'A family override relabels a model: a wrong one can make a same-family judge count as cross-family and raise goal levels.',
    );
  }
  if (lines(v.channelApprovers).length > 0) {
    out.push(
      "Channel approvers can approve a goal's checks from chat: list only people you trust.",
    );
  }
  return out;
}

/** Disabled state of the two prune buttons: a real prune needs a preview for the same age and no run in flight. */
export function pruneControls(
  state: { canPreview: boolean; canConfirm: boolean },
  pending: boolean,
): { previewDisabled: boolean; pruneDisabled: boolean } {
  return {
    previewDisabled: !state.canPreview || pending,
    pruneDisabled: !state.canConfirm || pending,
  };
}

/** After a run: a dry run keeps its preview (the next step is confirm); a real run clears it (a new preview is needed). */
export function afterPrune(
  dryRun: boolean,
  out: GoalEvidencePruneOutput,
): { preview: GoalEvidencePruneOutput | null; result: GoalEvidencePruneOutput | null } {
  return dryRun ? { preview: out, result: null } : { preview: null, result: out };
}

/**
 * The whole `goals.verifier.personalities` list after switching `id` on or off (the switch writes it back
 * whole). The empty list means every personality, so switching one off from "everyone"
 * lists the others (and freezes the set: see FROZEN_LIST_NOTICE). `null` = the result would be empty and read as "everyone": turn the verifier off instead.
 */
export function togglePersonalityInVerifierList(
  list: readonly string[],
  id: string,
  on: boolean,
  allIds: readonly string[],
): string[] | null {
  if (on) return list.length === 0 || list.includes(id) ? [...list] : [...list, id];
  const rest = (list.length === 0 ? allIds : list).filter((x) => x !== id);
  return rest.length === 0 ? null : rest;
}

export function goalVerifierFormValues(c: GoalVerifierConfigView): GoalVerifierFormValues {
  const l: Limits = c.limits;
  const toLines = (r: Record<string, string>) =>
    Object.entries(r)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n');
  return {
    mode: c.mode,
    smallGoalUsd: c.smallGoalUsd,
    skipOrigins: [...c.skipOrigins],
    autoApprove: c.autoApprove,
    image: c.image,
    images: toLines(c.images),
    memoryMb: c.memoryMb,
    diskMb: c.diskMb,
    maxVerifySec: c.maxVerifySec,
    judge: { models: [...c.judge.models], sameFamily: c.judge.sameFamily },
    families: toLines(c.families),
    channelApprovers: Object.entries(c.channelApprovers)
      .map(([k, v]) => `${k}=${v.join(',')}`)
      .join('\n'),
    evidenceRetentionDays: c.evidenceRetentionDays,
    limits: {
      listingBytes: l.listingBytes ?? null,
      fileBytes: l.fileBytes ?? null,
      utilityTimeoutSec: l.utilityTimeoutSec ?? null,
      preludeTimeoutSec: l.preludeTimeoutSec ?? null,
      cpTimeoutSec: l.cpTimeoutSec ?? null,
    },
    loaded: {
      images: Object.keys(c.images),
      families: Object.keys(c.families),
      channelApprovers: Object.keys(c.channelApprovers),
    },
  };
}

/** A value equal to its default (or blank) clears the key (null), so config.yaml does not pin defaults. */
function orNull<T>(value: T | null | undefined, fallback: T): T | null {
  return value === null || value === undefined || value === fallback ? null : value;
}

/** The new record, plus `null` for every key that was loaded and is no longer in the text. */
function record<V>(
  text: string,
  loaded: readonly string[],
  value: (raw: string) => V,
): Record<string, V | null> {
  const next = Object.fromEntries(entries(text).map(([k, v]) => [k, value(v)]));
  const removed = Object.fromEntries(loaded.filter((k) => !(k in next)).map((k) => [k, null]));
  return { ...next, ...removed };
}

export function buildGoalVerifierPatch(v: GoalVerifierFormValues): GoalVerifierConfigPatch {
  const sameOrigins =
    v.skipOrigins.length === D.skipOrigins.length &&
    D.skipOrigins.every((o) => v.skipOrigins.includes(o));
  return {
    mode: orNull(v.mode, D.mode),
    smallGoalUsd: orNull(v.smallGoalUsd, D.smallGoalUsd),
    // `[]` is meaningful (skip no origin) and is sent as is; only the default list clears the key.
    skipOrigins: sameOrigins ? null : v.skipOrigins,
    autoApprove: orNull(v.autoApprove, D.autoApprove),
    image: v.image.trim() === '' ? null : v.image.trim(),
    images: record(v.images, v.loaded.images, (s) => s),
    memoryMb: orNull(v.memoryMb, D.memoryMb),
    diskMb: orNull(v.diskMb, D.diskMb),
    maxVerifySec: orNull(v.maxVerifySec, D.maxVerifySec),
    judge: {
      models: v.judge.models.length === 0 ? null : v.judge.models,
      sameFamily: orNull(v.judge.sameFamily, D.judge.sameFamily),
    },
    families: record(v.families, v.loaded.families, (s) => s.toLowerCase()),
    channelApprovers: record(v.channelApprovers, v.loaded.channelApprovers, (s) =>
      s
        .split(',')
        .map((x) => x.trim())
        .filter((x) => x !== ''),
    ),
    evidenceRetentionDays: orNull(v.evidenceRetentionDays, D.evidenceRetentionDays),
    limits: {
      listingBytes: v.limits.listingBytes ?? null,
      fileBytes: v.limits.fileBytes ?? null,
      utilityTimeoutSec: v.limits.utilityTimeoutSec ?? null,
      preludeTimeoutSec: v.limits.preludeTimeoutSec ?? null,
      cpTimeoutSec: v.limits.cpTimeoutSec ?? null,
    },
  };
}

/** The age bounds `goals.evidence.prune` accepts, in whole days (web-contracts `GoalEvidencePruneInput`). */
export const PRUNE_MIN_DAYS = 1;
export const PRUNE_MAX_DAYS = 36_500;

/** Prune needs a dry-run preview for the SAME age before it can be confirmed; a changed age voids the preview. */
export function pruneState(i: { days: number | null; preview: { days: number } | null }): {
  canPreview: boolean;
  canConfirm: boolean;
} {
  const canPreview =
    i.days !== null &&
    Number.isInteger(i.days) &&
    i.days >= PRUNE_MIN_DAYS &&
    i.days <= PRUNE_MAX_DAYS;
  return { canPreview, canConfirm: canPreview && i.preview !== null && i.preview.days === i.days };
}

/** Why Prune is disabled for this age, or null: `pruneState` refuses anything outside 1..36500 whole days (web-contracts `GoalEvidencePruneInput`). */
export function pruneAgeError(days: number | null): string | null {
  if (days === null) return null;
  if (!Number.isInteger(days)) return 'Prune needs a whole number of days.';
  if (days < PRUNE_MIN_DAYS || days > PRUNE_MAX_DAYS) {
    return `Prune accepts ${PRUNE_MIN_DAYS} to ${PRUNE_MAX_DAYS.toLocaleString('en-US')} days; pick an age in that range.`;
  }
  return null;
}

/** The same sentences `ethos goals evidence prune` prints (apps/ethos/src/commands/goals.ts `runEvidencePrune`). */
export function prunePreviewLines(r: GoalEvidencePruneOutput): string[] {
  const rows = (n: number) => `${n} evidence row${n === 1 ? '' : 's'}`;
  const scope = `${r.goals} terminal goal${r.goals === 1 ? '' : 's'}, evidence older than ${r.olderThanDays} days`;
  if (r.dryRun) {
    return [
      `Dry run: nothing was changed. Across ${scope}, it would purge ${rows(r.purged)}.`,
      `${r.blobsRemoved} blobs would be deleted (${r.bytesFreed} bytes); ${r.keptShared} kept: still referenced by another live row.`,
    ];
  }
  return [
    `Pruned ${scope}: ${rows(r.purged)} purged.`,
    `${r.blobsRemoved} blobs deleted (${r.bytesFreed} bytes freed); ${r.keptShared} kept: still referenced by another live row.`,
    'Rows, hashes and verdicts stay; lock payloads and baselines are never pruned.',
  ];
}
