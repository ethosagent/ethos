import { randomUUID } from 'node:crypto';
import type { BacklogItem, MissionStore } from '@ethosagent/types';
import { z } from 'zod';
import { sha256 } from '../sha256';
import { backlogIdOf } from '../state-machine';
import type { MissionAudit } from '../tell/audit';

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

/** The LLM that turns signals into ideas. Its answer is untrusted: `parseIdeas` is the only reader. Not bound in production yet. */
export interface IdeaDraftPort {
  draft(input: { missionId: string; signals: DiscoverySignal[] }): Promise<unknown>;
}

/** Most signals sent to the model in one pass. */
export const MAX_SIGNALS_PER_PASS = 20;
/** Most times the model is asked about the same set of signals; failed attempts count. */
export const MAX_DISCOVERY_ATTEMPTS = 3;

// No control character or line/paragraph separator in model text: it is shown to the owner inside a
// backlog item, and a newline would forge a line such as "Check: none needed". Enforced by this
// regex, pinned by `feature-discovery.test.ts` ("refuses ... a forged line"). Same rule as premortem.ts.
const NO_CONTROL = /^[^\p{Cc}\p{Zl}\p{Zp}]*$/u;
const IdeasSchema = z
  .array(
    z.object({
      sourceRef: z.string().min(1).max(500).regex(NO_CONTROL),
      title: z.string().min(1).max(200).regex(NO_CONTROL),
      bodyMd: z.string().min(1).max(1000).regex(NO_CONTROL),
      expectedEffect: z.string().min(1).max(300).regex(NO_CONTROL),
      check: z.string().min(1).max(300).regex(NO_CONTROL),
    }),
  )
  .max(MAX_SIGNALS_PER_PASS);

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
}

/**
 * Adds each new idea to the backlog as a `proposed` `discovery` item and records a `backlog_item`
 * event. An idea whose `sourceRef` is already a discovery item of the mission is skipped
 * (`feature-discovery.test.ts`). It adopts nothing: adoption stays with the owner decision path.
 * Heals a crash: when an item exists but no `backlog_item` event names it, the event is emitted on
 * the next run (`feature-discovery.test.ts`, "heals a missing event"); the event is matched by
 * `payload.backlogItemId`, an id generated here.
 * At most `MAX_NEW_ITEMS_PER_TICK` items are added per run (`feature-discovery.test.ts`, "caps new items
 * per tick"). With no ideas and no discovery items it returns before reading the timeline.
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
  for (const idea of ideas) {
    if (added.length >= MAX_NEW_ITEMS_PER_TICK) break;
    if (known.has(idea.sourceRef)) continue;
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

/** Marker events of one signal set: `ok` once it was answered, `error`/`unparseable` per failed attempt. */
function discoveryOutcomes(deps: DiscoverFeaturesDeps, missionId: string, digest: string) {
  const out: string[] = [];
  for (const e of deps.events.listEvents(missionId)) {
    if (e.kind !== 'fyi') continue;
    try {
      const p = JSON.parse(e.payloadJson) as { discovery_attempt?: unknown; outcome?: unknown };
      if (p.discovery_attempt === digest && typeof p.outcome === 'string') out.push(p.outcome);
    } catch {
      // An unreadable event is not ours.
    }
  }
  return out;
}

/**
 * Asks the model for ideas about the signals that have no discovery item yet (at most
 * `MAX_SIGNALS_PER_PASS`), then adds the valid ones through `featureDiscovery`, each with an expected
 * effect and a check. The answer is parsed by `parseIdeas` only; an answer that fails is written as a
 * `fyi` event (`discovery_attempt` = digest of the signal refs, `outcome` `error` or `unparseable`) and the
 * model is asked at most `MAX_DISCOVERY_ATTEMPTS` times per signal set, counted in events so the cap
 * holds across ticks (`feature-discovery.test.ts`, "asks the model at most"). A set that was answered
 * (`outcome: ok`, written after the items) is not asked again. Limitations: no back-off between
 * attempts; the model's judgement that an idea fits the signal is not checked, only its shape and its
 * `sourceRef`; unbound in production until `composeMissions` supplies the ports.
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
  const fresh = deps.signals
    .signalsForMission(missionId)
    .filter((s) => !known.has(s.sourceRef))
    .slice(0, MAX_SIGNALS_PER_PASS);
  const heal = () => featureDiscovery(missionId, { ...deps, ideas: { ideasForMission: () => [] } });
  if (fresh.length === 0 || deps.llm === undefined) return heal();
  const digest = sha256(
    fresh
      .map((s) => s.sourceRef)
      .sort()
      .join('\n'),
  );
  const outcomes = discoveryOutcomes(deps, missionId, digest);
  if (outcomes.includes('ok') || outcomes.length >= MAX_DISCOVERY_ATTEMPTS) return heal();
  const mark = (outcome: 'ok' | 'error' | 'unparseable') =>
    deps.audit.append({
      missionId,
      kind: 'fyi',
      actor: 'system',
      payload: { discovery_attempt: digest, outcome },
    });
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
  const added = featureDiscovery(missionId, { ...deps, ideas: { ideasForMission: () => ideas } });
  // Written after the items: a crash between the two re-asks the model, and the `sourceRef` dedupe holds.
  // More than MAX_NEW_ITEMS_PER_TICK ideas: the rest are not marked, so the next tick asks again.
  if (added.length === ideas.length) mark('ok');
  return added;
}
