import type { MissionEvent, MissionStore } from '@ethosagent/types';
import { z } from 'zod';
import type { MissionAudit } from '../tell/audit';

/** A brief as Think stores it. Structural: `BriefRow` from `@ethosagent/types` satisfies it. */
export interface IntakeBrief {
  id: string;
  explorationId: string;
  version: number;
  bodyMd: string;
  recommendedOption: string | null;
  partial: boolean;
  /**
   * True while the brief's exploration is still `briefed` (waiting at Gate 2). Only the act bridge
   * reads it: it never decides a brief that is not `decidable === true`. Wiring sets it.
   */
  decidable?: boolean;
}

/**
 * Read side of the Think link (D3). Satisfied by `InitiativeStore.listBriefsForMission`, wired in
 * `composeMissions`; mission-runner never imports initiative-store.
 */
export interface MissionBriefPort {
  listBriefsForMission(missionId: string): IntakeBrief[];
}

export interface BriefIntakeDeps {
  briefs: MissionBriefPort;
  audit: Pick<MissionAudit, 'append'>;
  events: Pick<MissionStore, 'listEvents'>;
}

export interface BriefIntakeResult {
  /** The `suggestion` events written by this run. */
  created: MissionEvent[];
  /** `fyi` events for briefs that carry no options (partial or no `## Options` section). */
  noOptions: MissionEvent[];
  /** Options already recorded by an earlier run. */
  duplicates: number;
}

const IndexPayload = z.object({ index: z.number().int().nonnegative() });

const normalize = (text: string) => text.trim().replace(/\s+/g, ' ').toLowerCase();
/** Namespaced so a custom redaction pattern or a future key kind cannot collide with it. */
const optionKey = (explorationId: string, option: string) =>
  `brief:${explorationId}:${normalize(option)}`;

/**
 * The `## Options` items of a brief body. Only top-level `-`/`*` bullets and `1.` numbered lines
 * count (the number is stripped); paragraphs, nested bullets and fenced code are ignored, and ANY
 * `#` heading ends the section (`brief-intake.test.ts`, "option parsing").
 */
export function briefOptions(bodyMd: string): string[] {
  const lines = bodyMd.split(/\r?\n/);
  const at = lines.findIndex((l) => l.trim().toLowerCase() === '## options');
  if (at === -1) return [];
  const out: string[] = [];
  let fenced = false;
  for (const l of lines.slice(at + 1)) {
    if (/^\s*(```|~~~)/.test(l)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    if (/^\s{0,3}#{1,6}(\s|$)/.test(l)) break;
    const m = /^(?:[-*]|\d+\.)\s+(\S.*)$/.exec(l);
    if (m?.[1] !== undefined) out.push(m[1].trim());
  }
  return out;
}

/**
 * Turns each option of each linked, complete brief into one `suggestion` event (ref: the brief, in
 * `initiatives`). Read-only toward Think: it only calls `listBriefsForMission`.
 * - Dedupe is on (explorationId, normalised option text), so a new brief version that repeats or
 *   reorders options adds nothing (`brief-intake.test.ts`, "option dedupe"). It is computed from the
 *   events' `refId` and `index` plus the brief rows from the port, never from redacted payload text
 *   (`brief-intake.test.ts`, "redaction patterns cannot break dedupe").
 * - A partial brief, or one with no `## Options` section, yields no suggestion and one `fyi` event
 *   per brief, recognised by `refStore`/`refId` (`brief-intake.test.ts`, "no options").
 * - `recommendation` is the brief's raw `recommendedOption`; matching it to an option is left to the
 *   later bridge.
 * With no briefs it returns before reading the timeline (`brief-intake.test.ts`, "no briefs").
 * Limitation: the dedupe scans the mission's events, so it is linear in the timeline.
 */
export function briefIntake(missionId: string, deps: BriefIntakeDeps): BriefIntakeResult {
  const briefs = deps.briefs.listBriefsForMission(missionId);
  if (briefs.length === 0) return { created: [], noOptions: [], duplicates: 0 };
  const byId = new Map(briefs.map((b) => [b.id, b]));
  const seen = new Set<string>();
  const noted = new Set<string>();
  for (const e of deps.events.listEvents(missionId)) {
    if (e.refStore !== 'initiatives' || e.refId === null) continue;
    if (e.kind === 'fyi') noted.add(e.refId);
    if (e.kind !== 'suggestion') continue;
    const brief = byId.get(e.refId);
    let raw: unknown;
    try {
      raw = JSON.parse(e.payloadJson);
    } catch {
      continue;
    }
    const parsed = IndexPayload.safeParse(raw);
    const option = parsed.success
      ? briefOptions(brief?.bodyMd ?? '')[parsed.data.index]
      : undefined;
    if (brief !== undefined && option !== undefined) {
      seen.add(optionKey(brief.explorationId, option));
    }
  }
  const created: MissionEvent[] = [];
  const noOptions: MissionEvent[] = [];
  let duplicates = 0;
  for (const brief of briefs) {
    const options = brief.partial ? [] : briefOptions(brief.bodyMd);
    if (options.length === 0) {
      if (!noted.has(brief.id)) {
        noted.add(brief.id);
        noOptions.push(
          deps.audit.append({
            missionId,
            kind: 'fyi',
            actor: 'system',
            refStore: 'initiatives',
            refId: brief.id,
            payload: {
              note: `brief ${brief.id} has no options`,
              partial: brief.partial,
            },
          }),
        );
      }
      continue;
    }
    options.forEach((option, index) => {
      const key = optionKey(brief.explorationId, option);
      if (seen.has(key)) {
        duplicates++;
        return;
      }
      seen.add(key);
      created.push(
        deps.audit.append({
          missionId,
          kind: 'suggestion',
          actor: 'system',
          refStore: 'initiatives',
          refId: brief.id,
          payload: {
            key,
            briefId: brief.id,
            explorationId: brief.explorationId,
            version: brief.version,
            index,
            option,
            recommendation: brief.recommendedOption,
          },
        }),
      );
    });
  }
  return { created, noOptions, duplicates };
}
