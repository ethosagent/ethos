import { randomUUID } from 'node:crypto';
import type { BacklogItem, MissionStore } from '@ethosagent/types';
import { z } from 'zod';
import { sha256 } from '../sha256';
import { backlogIdOf } from '../state-machine';
import type { MissionAudit } from '../tell/audit';
import { oneLine, Text } from './model-text';

/** Most new backlog items one tick adds; the rest wait for later ticks (same order, deduped by `sourceRef`). */
export const MAX_NEW_ITEMS_PER_TICK = 10;

/** An idea Think found for the mission: a usage signal, a new issue, a competitor change. */
export interface DiscoveredIdea {
  /** Stable id of the source (finding id, issue url); the dedupe key. */
  sourceRef: string;
  title: string;
  bodyMd: string;
  /** What should move if the idea ships, in the owner's terms. Written into the item body. */
  expectedEffect: string;
  /** How anyone can tell whether it moved. Written into the item body. */
  check: string;
}

/** Where a signal came from: product usage, a new issue, or a competitor change. */
export type SignalKind = 'usage' | 'issue' | 'competitor';

/** One raw observation about the mission's product, from a linked initiative's findings or an issue feed. */
export interface DiscoverySignal {
  kind: SignalKind;
  /** Stable id of the source (finding id, issue url). */
  sourceRef: string;
  text: string;
}

/** Where signals come from. Wired in `composeMissions` from the linked initiatives' findings (not bound yet). */
export interface MissionSignalPort {
  signalsForMission(missionId: string): DiscoverySignal[];
}

/**
 * The LLM that turns signals into ideas. Its answer is untrusted: `parseIdeas` is the only reader. Not
 * bound in production yet. The binder MUST fence `signals[].text` as untrusted data in the prompt (it
 * comes from findings, issue feeds and competitor pages); nothing here neutralises instructions in it.
 */
export interface IdeaDraftPort {
  draft(input: { missionId: string; signals: DiscoverySignal[] }): Promise<unknown>;
}

/** Most signals sent to the model in one pass. */
export const MAX_SIGNALS_PER_PASS = 20;
/** Most times the model is asked about the same set of signals; failed attempts count. */
export const MAX_DISCOVERY_ATTEMPTS = 3;

// Model text has no control character or line separator (`Text`, `./model-text`): it is shown to the
// owner inside a backlog item, and a newline would forge a line such as "Check: none needed". Pinned by
// `feature-discovery.test.ts` ("refuses ... a forged line"). Ideas that do not come from the model (the
// sync path) are cleaned by `cleanIdea`, pinned by `feature-discovery-review.test.ts`.
const IDEA_MAX = { sourceRef: 500, title: 200, bodyMd: 1000, expectedEffect: 300, check: 300 };
const IdeasSchema = z
  .array(
    z.object({
      sourceRef: Text(IDEA_MAX.sourceRef),
      title: Text(IDEA_MAX.title),
      bodyMd: Text(IDEA_MAX.bodyMd),
      expectedEffect: Text(IDEA_MAX.expectedEffect),
      check: Text(IDEA_MAX.check),
    }),
  )
  .max(MAX_SIGNALS_PER_PASS);

/** The idea with every text field on one line and within its limit, or null when a field is left empty. */
function cleanIdea(i: DiscoveredIdea): DiscoveredIdea | null {
  const out: DiscoveredIdea = {
    sourceRef: oneLine(i.sourceRef, IDEA_MAX.sourceRef),
    title: oneLine(i.title, IDEA_MAX.title),
    bodyMd: oneLine(i.bodyMd, IDEA_MAX.bodyMd),
    expectedEffect: oneLine(i.expectedEffect, IDEA_MAX.expectedEffect),
    check: oneLine(i.check, IDEA_MAX.check),
  };
  return Object.values(out).every((v) => v !== '') ? out : null;
}

/**
 * The validated ideas, or null when `raw` is not the shape, an idea lacks an expected effect or a
 * check, an idea names a `sourceRef` that is not one of `signals`, or a `sourceRef` repeats.
 */
export function parseIdeas(raw: unknown, signals: DiscoverySignal[]): DiscoveredIdea[] | null {
  const parsed = IdeasSchema.safeParse(raw);
  if (!parsed.success) return null;
  const allowed = new Set(signals.map((s) => s.sourceRef));
  const seen = new Set<string>();
  for (const i of parsed.data) {
    if (!allowed.has(i.sourceRef) || seen.has(i.sourceRef)) return null;
    seen.add(i.sourceRef);
  }
  return parsed.data.map((i) => ({ ...i }));
}

/** The item body: the idea's text, then its expected effect and check as their own lines. */
const bodyOf = (i: DiscoveredIdea): string =>
  `${i.bodyMd}\n\nExpected effect: ${i.expectedEffect}\nCheck: ${i.check}`;

/** Where ideas come from. Wired in `composeMissions` from the linked initiatives' findings. */
export interface MissionIdeaPort {
  ideasForMission(missionId: string): DiscoveredIdea[];
}

export interface FeatureDiscoveryDeps {
  ideas: MissionIdeaPort;
  store: Pick<MissionStore, 'listBacklog' | 'insertBacklogItem'>;
  /** Read to find items whose `backlog_item` event is missing (a crash between the two writes). */
  events: Pick<MissionStore, 'listEvents'>;
  audit: Pick<MissionAudit, 'append'>;
  newId?: () => string;
  /** Most items added per run; default `MAX_NEW_ITEMS_PER_TICK`. */
  maxNew?: number;
}

/**
 * Adds each new idea to the backlog as a `proposed` `discovery` item and records a `backlog_item`
 * event. An idea whose `sourceRef` is already a discovery item of the mission is skipped
 * (`feature-discovery.test.ts`). It adopts nothing: adoption stays with the owner decision path.
 * Heals a crash: when an item exists but no `backlog_item` event names it, the event is emitted on
 * the next run (`feature-discovery.test.ts`, "heals a missing event"); the event is matched by
 * `payload.backlogItemId`, an id generated here.
 * At most `MAX_NEW_ITEMS_PER_TICK` items are added per run (`feature-discovery.test.ts`, "caps new items
 * per tick"). Every idea, from any source, is cleaned by `cleanIdea` first: control characters and line
 * separators become spaces, so no field can forge an "Expected effect:" or "Check:" line, and an idea
 * with a field left empty is skipped (`feature-discovery-review.test.ts`). With no ideas and no discovery items it returns before reading the timeline.
 * Limitations: the heal scans the mission's whole event timeline (linear in its length) whenever a
 * discovery item exists; the expected effect and check live in the item body (the `BacklogItem`
 * contract has no field for them), so nothing but the text says what was promised; the rank is read then
 * written without a lock, so two processes running discovery at once can assign the same rank.
 */
export function featureDiscovery(missionId: string, deps: FeatureDiscoveryDeps): BacklogItem[] {
  const newId = deps.newId ?? randomUUID;
  const existing = deps.store.listBacklog(missionId);
  const known = new Set(
    existing.filter((i) => i.sourceKind === 'discovery').map((i) => i.sourceRef),
  );
  const ideas = deps.ideas.ideasForMission(missionId);
  // No discovery item means nothing to heal: skip the timeline scan.
  const hasDiscovery = existing.some((i) => i.sourceKind === 'discovery');
  if (!hasDiscovery && ideas.length === 0) return [];
  const announced = new Set<string>();
  if (hasDiscovery) {
    for (const e of deps.events.listEvents(missionId)) {
      if (e.kind !== 'backlog_item') continue;
      const id = backlogIdOf(e.payloadJson);
      if (id !== null) announced.add(id);
    }
  }
  const announce = (item: BacklogItem, sourceRef: string | null) =>
    deps.audit.append({
      missionId,
      kind: 'backlog_item',
      actor: 'system',
      payload: { backlogItemId: item.id, sourceKind: 'discovery', sourceRef },
    });
  for (const item of existing) {
    if (item.sourceKind === 'discovery' && !announced.has(item.id)) announce(item, item.sourceRef);
  }
  let rank = existing.reduce((max, i) => Math.max(max, i.rank), 0);
  const added: BacklogItem[] = [];
  const maxNew = deps.maxNew ?? MAX_NEW_ITEMS_PER_TICK;
  for (const raw of ideas) {
    if (added.length >= maxNew) break;
    const idea = cleanIdea(raw);
    if (idea === null || known.has(idea.sourceRef)) continue;
    known.add(idea.sourceRef);
    const item = deps.store.insertBacklogItem({
      id: newId(),
      missionId,
      sourceKind: 'discovery',
      sourceRef: idea.sourceRef,
      title: idea.title,
      bodyMd: bodyOf(idea),
      kind: 'other',
      rank: ++rank,
    });
    announce(item, idea.sourceRef);
    added.push(item);
  }
  return added;
}

export interface DiscoverFeaturesDeps extends Omit<FeatureDiscoveryDeps, 'ideas'> {
  signals: MissionSignalPort;
  llm?: IdeaDraftPort | undefined;
}

const MarkSchema = z.object({
  discovery_attempt: z.string(),
  outcome: z.enum(['ok', 'error', 'unparseable']),
  skipped: z.array(z.string()).max(MAX_SIGNALS_PER_PASS).optional(),
});
type Mark = z.infer<typeof MarkSchema>;

/**
 * The marker events of the mission, oldest first: per signal set (`discovery_attempt` = digest of the
 * refs), `ok` once it was answered, `error`/`unparseable` per failed attempt. A mark with `skipped`
 * closes its set: those refs are left out of later passes. An event of another shape is skipped.
 */
function discoveryMarks(deps: DiscoverFeaturesDeps, missionId: string): Mark[] {
  const out: Mark[] = [];
  for (const e of deps.events.listEvents(missionId)) {
    if (e.kind !== 'fyi') continue;
    let json: unknown;
    try {
      json = JSON.parse(e.payloadJson);
    } catch {
      continue; // An unreadable event is not ours.
    }
    const p = MarkSchema.safeParse(json);
    if (p.success) out.push(p.data);
  }
  return out;
}

/**
 * Asks the model for ideas about the signals that have no discovery item yet (at most
 * `MAX_SIGNALS_PER_PASS`), then adds the valid ones through `featureDiscovery`, each with an expected
 * effect and a check. The answer is parsed by `parseIdeas` only; an answer that fails is written as a
 * `fyi` event (`discovery_attempt` = digest of the signal refs, `outcome` `error` or `unparseable`) and the
 * model is asked at most `MAX_DISCOVERY_ATTEMPTS` times per signal set, counted in events so the cap
 * holds across ticks (`feature-discovery.test.ts`, "asks the model at most"). The attempt cap assumes
 * the missions write lock: two ticks running at once could both pass the cap check. A set that was
 * answered (`outcome: ok`, written after the items) or that reached the cap closes: its mark carries
 * `skipped` (the set's refs) and later passes leave those refs out, so newer signals rotate in instead
 * of the same set staying first forever (`feature-discovery-review.test.ts`, "does not stall"). All
 * validated ideas are added, up to `MAX_SIGNALS_PER_PASS`, not just `MAX_NEW_ITEMS_PER_TICK`.
 * Limitations: no back-off between attempts; the model's judgement that an idea fits the signal is not
 * checked, only its shape and its `sourceRef`; a skipped ref is never asked about again; unbound in
 * production until `composeMissions` supplies the ports.
 */
export async function discoverFeatures(
  missionId: string,
  deps: DiscoverFeaturesDeps,
): Promise<BacklogItem[]> {
  const known = new Set(
    deps.store
      .listBacklog(missionId)
      .filter((i) => i.sourceKind === 'discovery')
      .map((i) => i.sourceRef),
  );
  const heal = () => featureDiscovery(missionId, { ...deps, ideas: { ideasForMission: () => [] } });
  // Nothing to ask without a model; skip the timeline scan too.
  if (deps.llm === undefined) return heal();
  const marks = discoveryMarks(deps, missionId);
  const skipped = new Set(marks.flatMap((m) => m.skipped ?? []));
  const fresh = deps.signals
    .signalsForMission(missionId)
    .filter((s) => !known.has(s.sourceRef) && !skipped.has(s.sourceRef))
    .slice(0, MAX_SIGNALS_PER_PASS);
  if (fresh.length === 0) return heal();
  const refs = fresh.map((s) => s.sourceRef);
  const digest = sha256([...refs].sort().join('\n'));
  const outcomes = marks.filter((m) => m.discovery_attempt === digest).map((m) => m.outcome);
  if (outcomes.includes('ok') || outcomes.length >= MAX_DISCOVERY_ATTEMPTS) return heal();
  // The mark that closes the set (`ok`, or a failure that reaches the cap) carries the refs to skip.
  const mark = (outcome: Mark['outcome']) => {
    const closes = outcome === 'ok' || outcomes.length + 1 >= MAX_DISCOVERY_ATTEMPTS;
    deps.audit.append({
      missionId,
      kind: 'fyi',
      actor: 'system',
      payload: { discovery_attempt: digest, outcome, ...(closes ? { skipped: refs } : {}) },
    });
  };
  let raw: unknown;
  try {
    raw = await deps.llm.draft({ missionId, signals: fresh });
  } catch {
    mark('error');
    return heal();
  }
  const ideas = parseIdeas(raw, fresh);
  if (ideas === null) {
    mark('unparseable');
    return heal();
  }
  const added = featureDiscovery(missionId, {
    ...deps,
    maxNew: MAX_SIGNALS_PER_PASS,
    ideas: { ideasForMission: () => ideas },
  });
  // Written after the items: a crash between the two re-asks the model, and the `sourceRef` dedupe holds.
  mark('ok');
  return added;
}
