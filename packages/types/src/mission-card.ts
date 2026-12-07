/**
 * Mission card contracts: the button payload codec and the platform-neutral card model. One
 * definition for the gateway (which builds cards) and the adapters that render them and parse taps:
 * `platform-slack`, `platform-telegram` and `platform-discord` as buttons, WhatsApp and email as the
 * text fallback (no tap). Zero dependencies (contracts layer). Plan missions, Task 2.6a.
 *
 * A button carries `msn:<verb>:<target>[:<option>]` and nothing else. `<target>` is a question,
 * mission or ledger-row id (`TARGET`), never text a model wrote; an answer carries the INDEX of an
 * option on the stored question, so what a tap decides is read back from the question, not from the
 * payload. An id that cannot be encoded gets no button (never a truncated id).
 *
 * Nothing here checks who tapped: an adapter parses a tap and the host decides (the owner check is
 * `createMissionTapHandler`, apps/ethos/src/lib/mission-wiring.ts, pinned by
 * apps/ethos/src/__tests__/mission-wiring.test.ts). The three packages' `mission-card.test.ts` pin
 * the same wire strings.
 */

export const MISSION_ACTION_PREFIX = 'msn';

/** A question, mission or ledger-row id. No colon, so a fixed split is exact. */
const TARGET = /^[A-Za-z0-9._-]{1,64}$/;
/** An option index on the stored question. One digit: a card shows at most `MAX_OPTIONS`. */
export const MAX_OPTIONS = 4;
const OPTION = /^[0-9]$/;

export type MissionCardAction =
  | { verb: 'answer'; target: string; option: number }
  | { verb: 'skip'; target: string }
  | { verb: 'pause'; target: string }
  | { verb: 'undo'; target: string };

export type MissionActionVerb = MissionCardAction['verb'];

/** Null when the id cannot be encoded as a button payload. */
export function missionActionId(a: MissionCardAction): string | null {
  if (!TARGET.test(a.target)) return null;
  if (a.verb === 'answer') {
    return Number.isInteger(a.option) && a.option >= 0 && a.option < MAX_OPTIONS
      ? `${MISSION_ACTION_PREFIX}:answer:${a.target}:${a.option}`
      : null;
  }
  return `${MISSION_ACTION_PREFIX}:${a.verb}:${a.target}`;
}

/** Null for anything that is not a well-formed payload; a malformed tap is dropped, never thrown. */
export function parseMissionAction(data: string): MissionCardAction | null {
  const p = data.split(':');
  if (p[0] !== MISSION_ACTION_PREFIX) return null;
  const [, verb, target, option] = p;
  if (target === undefined || !TARGET.test(target)) return null;
  if (verb === 'answer') {
    if (p.length !== 4 || option === undefined || !OPTION.test(option)) return null;
    const n = Number(option);
    return n < MAX_OPTIONS ? { verb, target, option: n } : null;
  }
  if (p.length !== 3) return null;
  if (verb === 'skip' || verb === 'pause' || verb === 'undo') return { verb, target };
  return null;
}

export type MissionCardKind = 'question' | 'fyi' | 'report' | 'milestone';

export interface MissionCardButton {
  label: string;
  /** The encoded payload (`missionActionId`). */
  actionId: string;
  style?: 'primary';
}

/** What a renderer draws. Every string is already clipped; escaping is the renderer's job. */
export interface MissionCard {
  kind: MissionCardKind;
  missionId: string;
  title: string;
  headline: string;
  body: string[];
  footer?: string;
  buttons: MissionCardButton[];
}
