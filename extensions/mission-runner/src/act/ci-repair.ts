import { redactString } from '@ethosagent/safety-redact';
import type { BacklogItem, Mission, MissionEvent, MissionStoreNoUpdate } from '@ethosagent/types';
import { clipLine, payloadOf } from '../event-payload';
import { sha256 } from '../sha256';
import type { MissionAudit } from '../tell/audit';
import { oneLine } from '../think/model-text';

// A YOLO mission's own repair of a red CI on a done goal's checked commit (the lander's `ci_red`). Instead of
// telling the owner to fix the repository, the mission writes ONE fix item per (goal, commit), ranked right after
// the red item, so the seed builds it on that goal's checked commit (`earlierWorkOf`: the latest earlier-rank
// done code item) and its brief carries the CI failure. Once the fix item is done, the lander lands IT, and the
// red commit lands with it (it is the fix's ancestor). Pinned by `__tests__/ci-repair.test.ts`.

/** Fix rounds a red item's lineage gets (the item itself, then its fix items); past them `ci_repair_exhausted`. */
export const CI_FIX_ROUNDS = 2;
/** The most characters of the CI output a fix item's brief carries: the head and the tail of the note. */
export const CI_TAIL_MAX = 6_000;
const CI_HEAD_KEEP = 2_000;
const REASON_MAX = 200;
const COMMAND_MAX = 200;
const TITLE_MAX = 120;

/** The deterministic id of the fix item for goal `goalId`'s red commit `sha`: a second event or host derives the same row. */
export const ciFixItemId = (goalId: string, sha: string): string =>
  `cifix-${sha256(`${goalId}\n${sha}`).slice(0, 12)}`;

/** The `fyi` refId that records a lineage past its fix rounds, once per red goal and commit. */
export const ciRepairExhaustedRef = (goalId: string, sha: string): string =>
  `ci-repair-exhausted:${goalId}:${sha}`;

/** What the CI said about a red commit: the command it ran (when the note names it), a bounded tail and one line. */
export interface CiFailure {
  command?: string;
  tail: string;
  reason: string;
}

const NO_LOG = 'the CI output was not attached to the commit';
const ERRORISH = /\b(error|err!|fail(?:ed|ure|s)?|invalid|missing|cannot|not satisfy)\b/i;
const NOISE = /^(?:npm (?:error|warn|notice)|error|err!)\s*/i;

/** The first line of `lines` that reads as the cause: error-like, with more than a code or a bare prefix. */
function reasonOf(lines: readonly string[]): string {
  for (const raw of lines) {
    if (!ERRORISH.test(raw)) continue;
    const line = raw.replace(NOISE, '').trim();
    if (line.length < 12 || /^code\s+\S+$/i.test(line)) continue;
    if (/complete log of this run/i.test(line)) continue;
    return clipLine(line, REASON_MAX);
  }
  const last = [...lines].reverse().find((l) => l.trim() !== '');
  return last === undefined ? NO_LOG : clipLine(last, REASON_MAX);
}

/**
 * Reads a `refs/notes/ci-log` note (the repo's CI hook writes it on a red commit): an optional first line
 * `$ <command>`, then the output. Every byte is redacted (`redactString`, the default secret patterns) before it
 * is kept; the output is cut to `CI_TAIL_MAX` characters, its head and its tail (npm prints the cause first and
 * its usage text last). An empty note is `NO_LOG` with no tail.
 */
export function ciFailureOf(raw: string): CiFailure {
  const clean = redactString(raw.replace(/\r\n?/g, '\n'));
  const lines = clean.split('\n');
  let command: string | undefined;
  if (lines[0]?.startsWith('$ ')) {
    command = clipLine(lines.shift()?.slice(2) ?? '', COMMAND_MAX) || undefined;
  }
  let tail = lines.join('\n').trim();
  if (tail.length > CI_TAIL_MAX) {
    const keepTail = CI_TAIL_MAX - CI_HEAD_KEEP - 3; // the `\n…\n` between them
    tail = `${tail.slice(0, CI_HEAD_KEEP)}\n…\n${tail.slice(-keepTail)}`;
  }
  const reason = tail === '' ? NO_LOG : reasonOf(tail.split('\n'));
  return { ...(command === undefined ? {} : { command }), tail, reason };
}

export interface CiRepairDeps {
  store: Pick<
    MissionStoreNoUpdate,
    'listBacklog' | 'insertBacklogItem' | 'listEvents' | 'hasEvent'
  >;
  audit: Pick<MissionAudit, 'append'>;
}

export type CiRepairOutcome =
  /** The fix item for this commit (new or already written) and whether it is done (then the lander lands it). */
  | { kind: 'fixing'; itemId: string; done: boolean; round: number }
  /**
   * `CI_FIX_ROUNDS` rounds were spent on the lineage, or (`refused`) the fix item was turned down and is not issued
   * again: no new item; `ci_repair_exhausted` names the cause.
   */
  | { kind: 'exhausted'; command: string; reason: string; refused?: true };

/** The suffix of a fix item issued again after the mission turned the first one down before it ran. */
export const REISSUE_SUFFIX = '-2';

/** A fix item turned down before any goal ran it (`rejected` with no goal): it spent no round. */
const refusedUnrun = (i: BacklogItem): boolean => i.state === 'rejected' && i.goalId === null;

/** The newest `decision` on `itemId`: its reason (one line) and whether a mission actor made it. */
function refusalOf(
  events: readonly MissionEvent[],
  itemId: string,
): { reason: string; byMission: boolean } {
  const last = events.filter((e) => e.kind === 'decision' && e.refId === itemId).at(-1);
  const why = last === undefined ? undefined : payloadOf(last).reason;
  return {
    reason: clipLine(
      typeof why === 'string' && why !== '' ? why : 'no reason recorded',
      REASON_MAX,
    ),
    byMission: last?.actor.startsWith('mission:') === true,
  };
}

/**
 * The fix items another one replaced (`reissue_of` on a `ci_fix` `backlog_item` event): a turned-down fix that was
 * issued again is not part of its version, so it neither blocks the version (`MissionVersions.achieveIfDone`) nor
 * its verify item (`othersFinished`). Pinned by `repair-item-grant.test.ts`.
 */
export function reissuedFixes(events: readonly MissionEvent[]): Set<string> {
  const out = new Set<string>();
  for (const p of ciFixes(events).values()) {
    if (typeof p.reissue_of === 'string') out.add(p.reissue_of);
  }
  return out;
}

/** The `ci_fix` backlog_item payloads of the mission, by fix item id. */
function ciFixes(events: readonly MissionEvent[]): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  for (const e of events) {
    if (e.kind !== 'backlog_item' || e.refId === null) continue;
    const p = payloadOf(e);
    if (p.role === 'ci_fix') out.set(e.refId, p);
  }
  return out;
}

/**
 * The mission's answer to a red CI on done item `item`'s checked commit `sha` (goal `goalId`), YOLO only (the
 * lander decides that). Idempotent per (goal, commit): the fix item id is `ciFixItemId`, so any number of
 * `ci_failed` events or ticks for the same commit write one item, one `backlog_item` event and one `fyi`.
 * Rounds count per lineage: the root is the first red item, and a fix item that goes red itself is the next
 * round of the same root (`root` in its `backlog_item` payload). Past `CI_FIX_ROUNDS` nothing is written but
 * ONE `fyi` `land_ci_repair_exhausted` (`ciRepairExhaustedRef`) naming the command and the output; the lander
 * reports `ci_repair_exhausted`, a stop, never a question. A fix item the mission itself turned down before it
 * ran is issued again once as `<id>-2` (`reissue_of` on its event; no round spent); a person's refusal, a second
 * refusal or a skip after it ran ends the same way, `refused`, with the decision's reason.
 */
export function repairCiRed(
  deps: CiRepairDeps,
  mission: Pick<Mission, 'id'>,
  item: BacklogItem,
  goalId: string,
  sha: string,
  failure: CiFailure,
): CiRepairOutcome {
  const { store, audit } = deps;
  const backlog = store.listBacklog(mission.id);
  const events = store.listEvents(mission.id);
  const fixes = ciFixes(events);
  const command = failure.command ?? 'the repository CI';
  // A fix item the mission turned down before it ran (the plan adoption's checks) is issued again ONCE under a
  // new id, since `rejected` is final; a second refusal, or a person's, is a stop (`refused`), never a silent wait.
  const first = ciFixItemId(goalId, sha);
  const firstRow = backlog.find((i) => i.id === first);
  const reissue =
    firstRow !== undefined && refusedUnrun(firstRow) && refusalOf(events, first).byMission;
  const id = reissue ? `${first}${REISSUE_SUFFIX}` : first;
  const existing = backlog.find((i) => i.id === id);
  // A rejected fix item that is not issued again (a person's refusal, a second refusal, a skip after it ran).
  const refused = existing?.state === 'rejected' ? refusalOf(events, id).reason : undefined;
  const own = fixes.get(item.id);
  const root = typeof own?.root === 'string' ? own.root : item.id;
  // A fix item refused before it ran spent no round.
  const unrun = new Set(backlog.filter(refusedUnrun).map((i) => i.id));
  const rounds = [...fixes.entries()].filter(
    ([fixId, p]) => p.root === root && fixId !== id && !unrun.has(fixId),
  );
  const spent = existing === undefined && rounds.length >= CI_FIX_ROUNDS;
  if (refused !== undefined || spent) {
    const reason = refused ?? failure.reason;
    const ref = ciRepairExhaustedRef(goalId, sha);
    if (!store.hasEvent(mission.id, 'fyi', ref)) {
      audit.append({
        missionId: mission.id,
        kind: 'fyi',
        actor: 'system',
        refStore: 'missions',
        refId: ref,
        payload: {
          code: 'land_ci_repair_exhausted',
          title: oneLine(
            refused === undefined
              ? `CI still fails on goal ${goalId} after ${CI_FIX_ROUNDS} fix rounds, so nothing more is merged: ${reason}`
              : `CI fails on goal ${goalId} and its fix item ${id} was turned down (${reason}), so nothing more is merged`,
            300,
          ),
          goal_id: goalId,
          backlog_item_id: item.id,
          sha,
          command,
          reason,
          ...(refused === undefined ? {} : { fix_item_id: id, refused: true }),
          tail: failure.tail,
        },
      });
    }
    return {
      kind: 'exhausted',
      command,
      reason,
      ...(refused === undefined ? {} : { refused: true }),
    };
  }
  const round = rounds.length + 1;
  const rootTitle = backlog.find((i) => i.id === root)?.title ?? item.title;
  if (existing === undefined) {
    const next = backlog
      .filter((i) => i.id !== item.id && i.rank > item.rank)
      .reduce((min, i) => Math.min(min, i.rank), item.rank + 1);
    store.insertBacklogItem({
      id,
      missionId: mission.id,
      ...(item.versionId !== null ? { versionId: item.versionId, sourceRef: item.versionId } : {}),
      ...(item.milestoneId !== null ? { milestoneId: item.milestoneId } : {}),
      sourceKind: 'plan',
      title: oneLine(`Fix CI (round ${round}): ${rootTitle}`, TITLE_MAX),
      bodyMd: fixBrief(item, goalId, sha, failure),
      kind: 'code',
      rank: item.rank + (next - item.rank) / 2,
    });
  }
  if (!store.hasEvent(mission.id, 'backlog_item', id)) {
    audit.append({
      missionId: mission.id,
      kind: 'backlog_item',
      actor: 'system',
      refStore: 'missions',
      refId: id,
      payload: {
        backlogItemId: id,
        sourceKind: 'plan',
        ...(item.versionId !== null
          ? { sourceRef: item.versionId, version_id: item.versionId }
          : {}),
        role: 'ci_fix',
        from: goalId,
        item_id: item.id,
        root,
        round,
        sha,
        ...(reissue ? { reissue_of: first } : {}),
      },
    });
  }
  const scheduled = `ci-fix:${id}`;
  if (!store.hasEvent(mission.id, 'fyi', scheduled)) {
    audit.append({
      missionId: mission.id,
      kind: 'fyi',
      actor: 'system',
      refStore: 'missions',
      refId: scheduled,
      payload: {
        code: 'land_ci_fix_scheduled',
        title: oneLine(`CI failed on goal ${goalId}: ${failure.reason}; scheduled fix ${id}`, 300),
        goal_id: goalId,
        backlog_item_id: item.id,
        fix_item_id: id,
        round,
        sha,
        command,
      },
    });
  }
  const state = existing?.state ?? 'proposed';
  return { kind: 'fixing', itemId: id, done: state === 'done', round };
}

/** The fix item's brief: what failed, a "## Previous attempt" line, the CI output and what to run before finishing. */
function fixBrief(item: BacklogItem, goalId: string, sha: string, failure: CiFailure): string {
  const run = failure.command === undefined ? '' : ` (\`${failure.command}\`)`;
  return [
    `The repository's CI failed on commit ${sha} of goal ${goalId} ("${oneLine(item.title, 100)}"), so that work cannot be merged. This item starts from that commit: make CI pass on it and change nothing else.`,
    '',
    '## Previous attempt',
    `Goal ${goalId} finished "${oneLine(item.title, 100)}" and its checks passed, but CI${run} failed on its commit: ${failure.reason}.`,
    '',
    '## CI failure',
    '```text',
    failure.tail === '' ? `(${NO_LOG})` : failure.tail.replaceAll('```', "'''"),
    '```',
    '',
    `Before you finish, run what CI runs${run === '' ? ' (the install, typecheck and tests from a clean checkout)' : run} and make sure it passes. Commit every file it needs, lockfiles included.`,
  ].join('\n');
}
