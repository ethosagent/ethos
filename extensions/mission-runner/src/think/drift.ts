import type { BacklogState, MissionCharter, MissionStore } from '@ethosagent/types';
import { z } from 'zod';
import type { MissionAudit } from '../tell/audit';

/** The drift check runs once a week. */
export const DRIFT_EVERY_MS = 7 * 24 * 60 * 60 * 1000;
/** Most failed model answers in one week; failed attempts count, so the cap holds across ticks. */
export const MAX_DRIFT_ATTEMPTS = 3;
/** Most backlog items shown to the model. */
const MAX_RECENT_WORK = 30;

// No control character or line/paragraph separator in model text: the note is shown to the owner, and a
// newline would forge a line. Enforced by this regex, pinned by `drift.test.ts` ("refuses ... a forged line").
const NO_CONTROL = /^[^\p{Cc}\p{Zl}\p{Zp}]*$/u;
const DriftSchema = z.object({
  aligned: z.boolean(),
  confidence: z.number().min(0).max(1),
  note: z.string().min(1).max(500).regex(NO_CONTROL),
});

/**
 * What the model is shown: the charter's outcome and versions, and the backlog titles. There is no
 * field for chat history, and `driftCheck` has no port that could read it (`drift.test.ts`, "reads the
 * charter, not chat history", pins the exact input).
 */
export interface DriftInput {
  missionId: string;
  outcome: string;
  northStar?: { metric: string; target: number };
  versions: { id: string; doneWhen: string }[];
  recentWork: { title: string; state: BacklogState }[];
}

/** The LLM behind the check. Its answer is untrusted: `DriftSchema` is the only reader. Not bound in production yet. */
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

interface DriftEventPayload {
  drift?: DriftResult;
  drift_failed?: string;
  at?: string;
}

/** The drift events of the mission, oldest first. An event that does not parse is skipped. */
function driftEvents(deps: DriftDeps, missionId: string): DriftEventPayload[] {
  const out: DriftEventPayload[] = [];
  for (const e of deps.store.listEvents(missionId)) {
    if (e.kind !== 'fyi') continue;
    try {
      const p = JSON.parse(e.payloadJson) as DriftEventPayload;
      if (p.drift !== undefined || p.drift_failed !== undefined) out.push(p);
    } catch {
      // An unreadable event is not ours.
    }
  }
  return out;
}

const ms = (iso: string | undefined): number => (iso === undefined ? Number.NaN : Date.parse(iso));

/**
 * Once a week, asks the model whether the mission's work still serves the charter's outcome. The
 * input is built from the charter (read fresh each time) and the backlog, never from chat history
 * (`DriftInput`). The answer is a `DriftResult` with a confidence; it is written as a `fyi` event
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
  const last = events.filter((e) => e.drift !== undefined).at(-1);
  if (last?.drift !== undefined && ms(last.drift.checkedAt) > weekAgo) return null;
  const failures = events.filter((e) => e.drift_failed !== undefined && ms(e.at) > weekAgo);
  if (failures.length >= MAX_DRIFT_ATTEMPTS) return null;
  const input: DriftInput = {
    missionId,
    outcome: charter.outcome,
    ...(charter.north_star ? { northStar: charter.north_star } : {}),
    versions: charter.versions.map((v) => ({ id: v.id, doneWhen: v.done_when })),
    recentWork: deps.store
      .listBacklog(missionId)
      .slice(-MAX_RECENT_WORK)
      .map((i) => ({ title: i.title, state: i.state })),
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
