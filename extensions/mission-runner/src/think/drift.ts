import type { BacklogState, MissionCharter, MissionStore } from '@ethosagent/types';
import { z } from 'zod';
import type { MissionAudit } from '../tell/audit';
import { Text } from './model-text';

/** The drift check runs once a week. */
export const DRIFT_EVERY_MS = 7 * 24 * 60 * 60 * 1000;
/** Most failed model answers in one week; failed attempts count, so the cap holds across ticks. */
export const MAX_DRIFT_ATTEMPTS = 3;
/** Most backlog items shown to the model. */
const MAX_RECENT_WORK = 30;
/**
 * Only work the mission took on is shown: an item the owner adopted, one in a goal, or one done. A
 * `proposed` item (including an unadopted discovery idea, whose text came from outside) and a
 * `rejected` one are never sent (`drift.test.ts`, "sends adopted, in-goal and done work").
 */
const WORK_STATES: ReadonlySet<BacklogState> = new Set(['adopted', 'in_goal', 'done']);

// Model text has no control character or line separator: the note is shown to the owner, and a
// newline would forge a line. Enforced by `Text` (`./model-text`), pinned by `drift.test.ts` ("refuses ... a forged line").
const DriftSchema = z.object({
  aligned: z.boolean(),
  confidence: z.number().min(0).max(1),
  note: Text(500),
});

/**
 * What the model is shown: the charter's outcome and versions, and the titles and states of up to
 * `MAX_RECENT_WORK` adopted, in-goal or done backlog items, most recently updated first. There is no
 * field for chat history, and `driftCheck` has no port that could read it (`drift.test.ts`, "reads the
 * charter, not chat history", pins the exact input). The charter text and the titles are NOT all
 * trusted: a title may have started as a discovery idea built from outside text.
 */
export interface DriftInput {
  missionId: string;
  outcome: string;
  northStar?: { metric: string; target: number };
  versions: { id: string; doneWhen: string }[];
  recentWork: { title: string; state: BacklogState }[];
}

/**
 * The LLM behind the check. Its answer is untrusted: `DriftSchema` is the only reader. Not bound in
 * production yet. The binder MUST fence `recentWork[].title` (and the charter strings) as untrusted
 * data in the prompt: nothing in this module neutralises instructions inside them.
 */
export interface DriftPort {
  assess(input: DriftInput): Promise<unknown>;
}

/** Reads the mission's current `charter.yaml`, parsed; null when it is missing or invalid. */
export interface DriftCharterPort {
  read(missionId: string): MissionCharter | null;
}

export interface DriftResult {
  aligned: boolean;
  /** 0 (a guess) to 1 (certain); the model's own figure, shown as given. */
  confidence: number;
  note: string;
  checkedAt: string;
}

export interface DriftDeps {
  charter: DriftCharterPort;
  store: Pick<MissionStore, 'listBacklog' | 'listEvents'>;
  audit: Pick<MissionAudit, 'append'>;
  llm?: DriftPort | undefined;
}

const IsoTime = z.string().refine((s) => !Number.isNaN(Date.parse(s)));
/** The two payload shapes this module writes; an event of any other shape is not ours and is skipped. */
const DriftEventSchema = z.union([
  z.object({
    drift: z.object({
      aligned: z.boolean(),
      confidence: z.number().min(0).max(1),
      note: z.string(),
      checkedAt: IsoTime,
    }),
  }),
  z.object({ drift_failed: z.enum(['error', 'unparseable']), at: IsoTime }),
]);
type DriftEventPayload = z.infer<typeof DriftEventSchema>;

/** The drift events of the mission, oldest first. An event that does not parse is skipped. */
function driftEvents(deps: DriftDeps, missionId: string): DriftEventPayload[] {
  const out: DriftEventPayload[] = [];
  for (const e of deps.store.listEvents(missionId)) {
    if (e.kind !== 'fyi') continue;
    let json: unknown;
    try {
      json = JSON.parse(e.payloadJson);
    } catch {
      continue; // An unreadable event is not ours.
    }
    const p = DriftEventSchema.safeParse(json);
    if (p.success) out.push(p.data);
  }
  return out;
}

/** The backlog items the model is shown: `WORK_STATES` only, newest update first, at most `MAX_RECENT_WORK`. */
function recentWorkOf(deps: DriftDeps, missionId: string): DriftInput['recentWork'] {
  return deps.store
    .listBacklog(missionId)
    .filter((i) => WORK_STATES.has(i.state))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.rank - a.rank)
    .slice(0, MAX_RECENT_WORK)
    .map((i) => ({ title: i.title, state: i.state }));
}

const ms = (iso: string | undefined): number => (iso === undefined ? Number.NaN : Date.parse(iso));

/**
 * Once a week, asks the model whether the mission's work still serves the charter's outcome. The
 * input is the charter's outcome, north star and version goals (read fresh each time) plus the titles
 * and states of recent adopted, in-goal or done backlog items (`recentWorkOf`); never chat history
 * (`DriftInput`). The attempt cap assumes the missions write lock: two ticks running at once could both
 * pass the cap check. The answer is a `DriftResult` with a confidence; it is written as a `fyi` event
 * (`payload.drift`) and returned. Returns null when no model is bound, the charter cannot be read, the
 * last result is under a week old (`now` is the injected clock), or `MAX_DRIFT_ATTEMPTS` answers
 * failed in the past week; a failed answer (throw, wrong shape) writes `payload.drift_failed`, which
 * counts toward the cap (`drift.test.ts`). Limitations: the owner is not told, the result is only on
 * the timeline; no back-off between attempts; the check judges the charter text against titles, not the
 * code or the product; unbound in production until `composeMissions` supplies the ports.
 */
export async function driftCheck(
  missionId: string,
  now: Date,
  deps: DriftDeps,
): Promise<DriftResult | null> {
  if (deps.llm === undefined) return null;
  const charter = deps.charter.read(missionId);
  if (charter === null) return null;
  const weekAgo = now.getTime() - DRIFT_EVERY_MS;
  const events = driftEvents(deps, missionId);
  const results = events.flatMap((e) => ('drift' in e ? [e.drift] : []));
  const last = results.at(-1);
  if (last !== undefined && ms(last.checkedAt) > weekAgo) return null;
  const failures = events.filter((e) => 'drift_failed' in e && ms(e.at) > weekAgo);
  if (failures.length >= MAX_DRIFT_ATTEMPTS) return null;
  const input: DriftInput = {
    missionId,
    outcome: charter.outcome,
    ...(charter.north_star ? { northStar: charter.north_star } : {}),
    versions: charter.versions.map((v) => ({ id: v.id, doneWhen: v.done_when })),
    recentWork: recentWorkOf(deps, missionId),
  };
  const fail = (reason: 'error' | 'unparseable') => {
    deps.audit.append({
      missionId,
      kind: 'fyi',
      actor: 'system',
      payload: { drift_failed: reason, at: now.toISOString() },
    });
    return null;
  };
  let raw: unknown;
  try {
    raw = await deps.llm.assess(input);
  } catch {
    return fail('error');
  }
  const parsed = DriftSchema.safeParse(raw);
  if (!parsed.success) return fail('unparseable');
  const result: DriftResult = { ...parsed.data, checkedAt: now.toISOString() };
  deps.audit.append({ missionId, kind: 'fyi', actor: 'system', payload: { drift: result } });
  return result;
}
