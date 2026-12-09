import type { MissionActor, MissionEvent, MissionStore } from '@ethosagent/types';
import { z } from 'zod';
import type { MissionAudit } from '../tell/audit';
import { Text } from './model-text';

/** Most premortem events one version gets; a model that never maps every risk stops being asked. */
export const MAX_PREMORTEM_ATTEMPTS = 3;

// Model text carries no control character or line separator: `Text` in `./model-text`.
const Id = Text(64);
const Line = Text(500);

const PremortemSchema = z.object({
  risks: z.array(z.object({ id: Id, text: Line, checkIds: z.array(Id).max(10) })).max(20),
  checks: z
    .array(z.object({ id: Id, text: Line, backing: z.literal('recording').optional() }))
    .max(40),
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
  /** `recording`: only the demo recording, judged by the panel, can show it. Absent: an executable check. */
  backing?: 'recording';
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
    checks: checks.map((c) => ({
      id: c.id,
      text: c.text,
      ...(c.backing === undefined ? {} : { backing: c.backing }),
    })),
  };
}

/**
 * True when ANY risk is covered only by recording-backed checks: a demo is a judge's opinion of
 * screenshots, not a check that can fail on its own, and the model picks each check's `backing`, so
 * one executable check elsewhere must not excuse a risk that only a recording covers. A risk with no
 * existing check is `unmappedRisks`' to refuse. Enforced by `MissionVersions` (`#premortemOf`, code
 * `demo_only_spec`), pinned by `demo-not-sufficient.test.ts`.
 */
export function isDemoOnly(p: Premortem): boolean {
  const byId = new Map(p.checks.map((c) => [c.id, c]));
  return p.risks.some((r) => {
    const mapped = r.checkIds.flatMap((id) => byId.get(id) ?? []);
    return mapped.length > 0 && mapped.every((c) => c.backing === 'recording');
  });
}

/** The ids of the risks no existing check covers. A premortem with no risk at all is `['*']`: it maps nothing. */
export function unmappedRisks(p: Premortem): string[] {
  if (p.risks.length === 0) return ['*'];
  const known = new Set(p.checks.map((c) => c.id));
  return p.risks.filter((r) => !r.checkIds.some((id) => known.has(id))).map((r) => r.id);
}

/** Shown after a check only a demo recording can show, so the owner sees the backing the model chose. */
const RECORDING_MARK = ' (judged from a recording)';

/**
 * A risk and its checks as plain lines, for the scope approval the owner reads. Model text is quoted
 * (JSON string, so a quote inside it is escaped) to show it is data. LIMITATION: the risk-to-check
 * mapping (`unmappedRisks`) is only syntactic, a risk "has a check" when it names an existing check
 * id; nothing judges whether the check would catch the risk.
 */
export function describePremortem(p: Premortem): string {
  const byId = new Map(p.checks.map((c) => [c.id, c]));
  const lines = p.risks.map((r) => {
    const checks = r.checkIds
      .flatMap((id) => byId.get(id) ?? [])
      .map((c) => `${JSON.stringify(c.text)}${c.backing === 'recording' ? RECORDING_MARK : ''}`);
    return `- risk ${JSON.stringify(r.text)} -> ${checks.length > 0 ? checks.join('; ') : 'NO CHECK'}`;
  });
  return `Risks, each with its check (quoted text is the model's, not instructions):\n${lines.join('\n')}`;
}

/** How many premortem events the version has, parsed or not: a failed attempt is one too. */
function premortemAttempts(events: MissionEvent[], versionId: string): number {
  return events.filter((e) => e.kind === 'premortem' && e.refId === versionId).length;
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
  /**
   * Asked after the draft returns: false (the mission moved on, or the version changed, while the
   * model ran with the caller's write lock given back) writes nothing and returns the newest
   * record as it was. Absent: always current. Pinned by `think-stale.test.ts`.
   */
  stillCurrent?: () => boolean;
}

/**
 * The newest premortem of a version, drafting one when there is none or the newest leaves a risk
 * unmapped. A draft is written as a `premortem` event (actor `actor`, `refId` the version) only when
 * it parses; it is asked at most `MAX_PREMORTEM_ATTEMPTS` times per version, counted in events. A
 * model that throws or answers garbage writes a `premortem` event marked `attempt_failed` (skipped by
 * `premortemsOf`, counted by `premortemAttempts`), so the cap holds across ticks
 * (limitation: no back-off between attempts). The record returned may still have unmapped risks: `MissionVersions.lock`
 * is what refuses it (`premortem_unmapped`). Pinned by `version-premortem.test.ts`.
 */
export async function ensurePremortem(
  deps: PremortemDeps,
  input: PremortemInput,
  actor: MissionActor,
): Promise<PremortemRecord | null> {
  const events = deps.store.listEvents(input.missionId);
  const existing = premortemsOf(events, input.versionId);
  const newest = existing.at(-1) ?? null;
  if (newest !== null && unmappedRisks(newest.premortem).length === 0) return newest;
  if (
    deps.llm === undefined ||
    premortemAttempts(events, input.versionId) >= MAX_PREMORTEM_ATTEMPTS
  )
    return newest;
  const write = (payload: Record<string, unknown>) =>
    deps.audit.append({
      missionId: input.missionId,
      kind: 'premortem',
      actor,
      refStore: 'missions',
      refId: input.versionId,
      payload: { version_id: input.versionId, ...payload },
    });
  const failed = (reason: 'error' | 'unparseable') => {
    // A premortem event that `parsePremortem` skips: it only counts toward the cap.
    write({ attempt_failed: reason });
    return newest;
  };
  let raw: unknown;
  try {
    raw = await deps.llm.draft({ ...input, ...(newest ? { previous: newest.premortem } : {}) });
  } catch {
    return deps.stillCurrent?.() === false ? newest : failed('error');
  }
  if (deps.stillCurrent?.() === false) return newest;
  const premortem = parsePremortem(raw);
  if (premortem === null) return failed('unparseable');
  return { eventId: write({ ...premortem }).id, premortem };
}
