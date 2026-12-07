import type { MissionActor, MissionEvent, MissionStore } from '@ethosagent/types';
import { z } from 'zod';
import type { MissionAudit } from '../tell/audit';

/** Most premortem events one version gets; a model that never maps every risk stops being asked. */
export const MAX_PREMORTEM_ATTEMPTS = 3;

const Id = z.string().min(1).max(64);
const Text = z.string().min(1).max(500);

const PremortemSchema = z.object({
  risks: z.array(z.object({ id: Id, text: Text, checkIds: z.array(Id).max(10) })).max(20),
  checks: z.array(z.object({ id: Id, text: Text })).max(40),
});

/** A risk and the ids of the checks that would catch it. */
export interface PremortemRisk {
  id: string;
  text: string;
  checkIds: string[];
}

export interface PremortemCheck {
  id: string;
  text: string;
}

/** What the Think layer writes before a version after v0 locks: the ways it could fail, and a check for each. */
export interface Premortem {
  risks: PremortemRisk[];
  checks: PremortemCheck[];
}

/** One premortem event as the lock reads it. */
export interface PremortemRecord {
  eventId: string;
  premortem: Premortem;
}

export interface PremortemInput {
  missionId: string;
  versionId: string;
  title: string;
  doneWhenMd: string;
  /** The newest attempt, when it left a risk unmapped: the model is shown what to fix. */
  previous?: Premortem;
}

/**
 * The LLM behind the premortem. The answer is untrusted: `parsePremortem` is the only reader, so a
 * model that returns anything but the shape is the same as no answer. Not bound in production yet.
 */
export interface PremortemPort {
  draft(input: PremortemInput): Promise<unknown>;
}

/** The validated premortem, or null when `raw` is not the shape or reuses an id. */
export function parsePremortem(raw: unknown): Premortem | null {
  const parsed = PremortemSchema.safeParse(raw);
  if (!parsed.success) return null;
  const { risks, checks } = parsed.data;
  const dupe = (ids: string[]) => new Set(ids).size !== ids.length;
  if (dupe(risks.map((r) => r.id)) || dupe(checks.map((c) => c.id))) return null;
  return {
    risks: risks.map((r) => ({ id: r.id, text: r.text, checkIds: [...r.checkIds] })),
    checks: checks.map((c) => ({ id: c.id, text: c.text })),
  };
}

/** The ids of the risks no existing check covers. A premortem with no risk at all is `['*']`: it maps nothing. */
export function unmappedRisks(p: Premortem): string[] {
  if (p.risks.length === 0) return ['*'];
  const known = new Set(p.checks.map((c) => c.id));
  return p.risks.filter((r) => !r.checkIds.some((id) => known.has(id))).map((r) => r.id);
}

/** A risk and its checks as plain lines, for the scope approval the owner reads. */
export function describePremortem(p: Premortem): string {
  const text = new Map(p.checks.map((c) => [c.id, c.text]));
  const lines = p.risks.map((r) => {
    const checks = r.checkIds.flatMap((id) => text.get(id) ?? []);
    return `- ${r.text} -> ${checks.length > 0 ? checks.join('; ') : 'NO CHECK'}`;
  });
  return `Risks, each with its check:\n${lines.join('\n')}`;
}

/** Every premortem event of a version, oldest first. An event that does not parse is skipped. */
export function premortemsOf(events: MissionEvent[], versionId: string): PremortemRecord[] {
  const out: PremortemRecord[] = [];
  for (const e of events) {
    if (e.kind !== 'premortem' || e.refId !== versionId) continue;
    let payload: unknown;
    try {
      payload = JSON.parse(e.payloadJson);
    } catch {
      continue;
    }
    const premortem = parsePremortem(payload);
    if (premortem !== null) out.push({ eventId: e.id, premortem });
  }
  return out;
}

export interface PremortemDeps {
  llm?: PremortemPort | undefined;
  store: Pick<MissionStore, 'listEvents'>;
  audit: Pick<MissionAudit, 'append'>;
}

/**
 * The newest premortem of a version, drafting one when there is none or the newest leaves a risk
 * unmapped. A draft is written as a `premortem` event (actor `actor`, `refId` the version) only when
 * it parses; it is asked at most `MAX_PREMORTEM_ATTEMPTS` times per version, counted in events. A
 * model that throws or answers garbage writes nothing, so it is asked again on the next call
 * (limitation: no back-off). The record returned may still have unmapped risks: `MissionVersions.lock`
 * is what refuses it (`premortem_unmapped`). Pinned by `version-premortem.test.ts`.
 */
export async function ensurePremortem(
  deps: PremortemDeps,
  input: PremortemInput,
  actor: MissionActor,
): Promise<PremortemRecord | null> {
  const existing = premortemsOf(deps.store.listEvents(input.missionId), input.versionId);
  const newest = existing.at(-1) ?? null;
  if (newest !== null && unmappedRisks(newest.premortem).length === 0) return newest;
  if (deps.llm === undefined || existing.length >= MAX_PREMORTEM_ATTEMPTS) return newest;
  let raw: unknown;
  try {
    raw = await deps.llm.draft({ ...input, ...(newest ? { previous: newest.premortem } : {}) });
  } catch {
    return newest;
  }
  const premortem = parsePremortem(raw);
  if (premortem === null) return newest;
  const event = deps.audit.append({
    missionId: input.missionId,
    kind: 'premortem',
    actor,
    refStore: 'missions',
    refId: input.versionId,
    payload: { version_id: input.versionId, ...premortem },
  });
  return { eventId: event.id, premortem };
}
