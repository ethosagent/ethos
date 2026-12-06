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
  created: MissionEvent[];
  /** Options already recorded by an earlier run. */
  duplicates: number;
}

const KeyPayload = z.object({ key: z.string() });

/** The `## Options` bullets of a brief body (the same section the owner digest reads). */
export function briefOptions(bodyMd: string): string[] {
  const lines = bodyMd.split('\n');
  const at = lines.findIndex((l) => l.trim().toLowerCase() === '## options');
  if (at === -1) return [];
  const out: string[] = [];
  for (const l of lines.slice(at + 1)) {
    if (l.startsWith('## ')) break;
    const text = l.replace(/^\s*[-*]\s+/, '').trim();
    if (text.length > 0) out.push(text);
  }
  return out;
}

/**
 * Turns each option of each linked brief into one `suggestion` event (ref: the brief, in
 * `initiatives`). Idempotent: an option already recorded under the same `<briefId>#<index>` key is
 * skipped (`brief-intake.test.ts`, "no duplicates on re-run"). Read-only toward Think: it only
 * calls `listBriefsForMission`. Limitations: a brief with no `## Options` section yields no event;
 * the dedupe scans the mission's events, so it is linear in the timeline.
 */
export function briefIntake(missionId: string, deps: BriefIntakeDeps): BriefIntakeResult {
  const seen = new Set<string>();
  for (const e of deps.events.listEvents(missionId)) {
    if (e.kind !== 'suggestion') continue;
    let raw: unknown;
    try {
      raw = JSON.parse(e.payloadJson);
    } catch {
      continue;
    }
    const parsed = KeyPayload.safeParse(raw);
    if (parsed.success) seen.add(parsed.data.key);
  }
  const created: MissionEvent[] = [];
  let duplicates = 0;
  for (const brief of deps.briefs.listBriefsForMission(missionId)) {
    briefOptions(brief.bodyMd).forEach((option, index) => {
      const key = `${brief.id}#${index}`;
      if (seen.has(key)) {
        duplicates++;
        return;
      }
      seen.add(key);
      created.push(
        deps.audit.append({
          missionId,
          kind: 'suggestion',
          actor: 'mission:auto',
          refStore: 'initiatives',
          refId: brief.id,
          payload: {
            key,
            briefId: brief.id,
            explorationId: brief.explorationId,
            version: brief.version,
            index,
            option,
            recommended: brief.recommendedOption === option,
            partial: brief.partial,
          },
        }),
      );
    });
  }
  return { created, duplicates };
}
