import type { MissionActor, MissionEvent } from '@ethosagent/types';
import { z } from 'zod';
import { isOwnerActor } from '../actor';

/** The owner's draft to active move, as `MissionStateMachine` writes it (`charter_sha256` is the activation sha). */
const ActivationPayload = z.object({
  state: z.object({ from: z.literal('draft'), to: z.literal('active') }),
  charter_sha256: z.string(),
});

/** The owner event whose charter sha signs v0, and who wrote it. */
export interface ActivationSignature {
  actor: MissionActor;
  eventId: string;
}

/**
 * The newest draft to active `state_changed` event written by an OWNER actor (`isOwnerActor`) whose
 * `charter_sha256` equals `rowSha256`, the sha the mission row carries now; null when there is none
 * (a charter saved after activation moved the row, so nothing signs it). Pure over `events`, so the
 * lock can run it again inside its own transaction. Enforces "v0 locks only on the owner's
 * activation sha" together with `MissionVersions.advance`; pinned by `version-v0-activation.test.ts`.
 */
export function signedActivation(
  events: readonly MissionEvent[],
  rowSha256: string,
): ActivationSignature | null {
  let found: ActivationSignature | null = null;
  for (const e of events) {
    if (e.kind !== 'state_changed' || !isOwnerActor({ id: e.actor })) continue;
    let json: unknown;
    try {
      json = JSON.parse(e.payloadJson);
    } catch {
      continue;
    }
    const p = ActivationPayload.safeParse(json);
    if (p.success && p.data.charter_sha256 === rowSha256) found = { actor: e.actor, eventId: e.id };
  }
  return found;
}
