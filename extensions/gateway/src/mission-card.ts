// Mission cards (plan missions, Task 2.6c): the card builder, the text fallback and the ports a
// channel adapter and the host wire against. Pure data and functions: no runner import, no store,
// no gateway state. The button payload codec and the card model are one definition in
// `@ethosagent/types` (mission-card.ts), shared with the Slack and Telegram renderers; they are
// re-exported here so the gateway's own surface is unchanged.
//
// Nothing here checks who tapped: an adapter parses a tap and the host decides
// (`MissionCardTapPort`, below). The owner check is `createMissionTapHandler`
// (apps/ethos/src/lib/mission-wiring.ts), pinned by apps/ethos/src/__tests__/mission-wiring.test.ts.

import type {
  DeliveryResult,
  MissionCard,
  MissionCardAction,
  MissionCardButton,
  PlatformAdapter,
} from '@ethosagent/types';
import { MAX_OPTIONS, missionActionId } from '@ethosagent/types';

export {
  MAX_OPTIONS,
  MISSION_ACTION_PREFIX,
  type MissionActionVerb,
  type MissionCard,
  type MissionCardAction,
  type MissionCardButton,
  type MissionCardKind,
  missionActionId,
  parseMissionAction,
} from '@ethosagent/types';

/** What the host knows when it wants a card. Built from stored rows by the caller (2.6a). */
export type MissionCardInput =
  | {
      kind: 'question';
      missionId: string;
      title: string;
      questionId: string;
      text: string;
      options: Array<{ label: string }>;
      /** Index into `options` of the suggested answer. */
      recommended?: number;
      /** The item that is parked while the question is open. */
      parkedItem?: string;
      /** Option indexes with no button (an approval too long for a card); the rest keep their index. */
      hideOptions?: number[];
    }
  | {
      kind: 'fyi';
      missionId: string;
      title: string;
      /** What was asked. */
      text: string;
      /** What was chosen. */
      decided: string;
      reasoning?: string;
      /** The ledger row an Undo reverses; no Undo button without it. */
      undoActionId?: string;
      /** The FYI event: the Undo button targets it, so the tap writes the owner's override row. */
      fyiId?: string;
    }
  | {
      kind: 'report';
      missionId: string;
      title: string;
      headline: string;
      lines: string[];
    }
  | { kind: 'milestone'; missionId: string; title: string; text: string };

const TITLE_MAX = 80;
const LINE_MAX = 300;
const LABEL_MAX = 40;
const MAX_LINES = 8;

const clip = (s: string, max: number): string => {
  // Control and format characters (bidi override, zero-width) become a space: MSN-004, `mission-card.test.ts`.
  const flat = s.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

function button(label: string, a: MissionCardAction, style?: 'primary'): MissionCardButton | null {
  const actionId = missionActionId(a);
  return actionId === null
    ? null
    : { label: clip(label, LABEL_MAX), actionId, ...(style ? { style } : {}) };
}

const compact = (bs: Array<MissionCardButton | null>): MissionCardButton[] =>
  bs.filter((b): b is MissionCardButton => b !== null);

export function buildMissionCard(input: MissionCardInput): MissionCard {
  const title = clip(input.title, TITLE_MAX);
  const base = { missionId: input.missionId, title };
  const pause = button('Pause mission', { verb: 'pause', target: input.missionId });
  switch (input.kind) {
    case 'question': {
      const options = input.options.slice(0, MAX_OPTIONS);
      const hidden = new Set(input.hideOptions ?? []);
      return {
        ...base,
        kind: 'question',
        headline: `A question about ${title}`,
        body: [
          clip(input.text, LINE_MAX),
          ...(input.parkedItem
            ? [`Waiting on this: ${clip(input.parkedItem, LINE_MAX)}. The rest keeps going.`]
            : []),
          ...(hidden.size > 0
            ? ['Too long to approve here. Read it all and approve on the web page (Missions).']
            : []),
        ],
        buttons: compact([
          ...options.map((o, i) =>
            hidden.has(i)
              ? null
              : button(
                  o.label,
                  { verb: 'answer', target: input.questionId, option: i },
                  i === input.recommended ? 'primary' : undefined,
                ),
          ),
          button('Skip', { verb: 'skip', target: input.questionId }),
          pause,
        ]),
      };
    }
    case 'fyi':
      return {
        ...base,
        kind: 'fyi',
        headline: `Decided for you on ${title}`,
        body: [
          clip(input.text, LINE_MAX),
          `Chose: ${clip(input.decided, LINE_MAX)}`,
          ...(input.reasoning ? [`Why: ${clip(input.reasoning, LINE_MAX)}`] : []),
        ],
        footer: 'You can undo this.',
        buttons: compact([
          input.undoActionId
            ? button('Undo', { verb: 'undo', target: input.fyiId ?? input.undoActionId })
            : null,
          pause,
        ]),
      };
    case 'report':
      return {
        ...base,
        kind: 'report',
        headline: clip(input.headline, LINE_MAX),
        body: input.lines.slice(0, MAX_LINES).map((l) => clip(l, LINE_MAX)),
        buttons: compact([pause]),
      };
    case 'milestone':
      return {
        ...base,
        kind: 'milestone',
        headline: `${title}: milestone reached`,
        body: [clip(input.text, LINE_MAX)],
        buttons: compact([pause]),
      };
  }
}

/**
 * The plain text the delivery ledger holds and an adapter sends when it cannot build the card.
 * Buttons that need a person to use them are named, so a text-only channel loses nothing.
 */
export function missionCardText(c: MissionCard): string {
  const lines = [c.headline, ...c.body];
  if (c.footer) lines.push(c.footer);
  if (c.buttons.length > 0) lines.push(`Options: ${c.buttons.map((b) => b.label).join(' / ')}`);
  return lines.join('\n');
}

/**
 * The optional card surface of an adapter. Structural, like `InitiativeCardAdapter`, so the
 * channel adapter contract in `@ethosagent/types` is unchanged. `fallback.text` is
 * `missionCardText(card)`.
 */
export interface MissionCardAdapter {
  sendMissionCard(
    chatId: string,
    card: MissionCard,
    fallback: { text: string; threadId?: string },
  ): Promise<DeliveryResult>;
}

export const isMissionCardAdapter = (
  a: PlatformAdapter,
): a is PlatformAdapter & MissionCardAdapter =>
  typeof (a as Partial<MissionCardAdapter>).sendMissionCard === 'function';

/** A tap, as the host receives it from any adapter. `userId` is the platform's own id for the tapper. */
export interface MissionCardTap {
  platform: string;
  userId: string | undefined;
  chatId: string;
  action: MissionCardAction;
}

export type MissionCardTapResult = { ok: true; note?: string } | { ok: false; reason: string };

/**
 * A port shape no host implements: taps reach the host as `MissionActionEvent`s through each
 * adapter's `onMissionAction`, handled by `createMissionTapHandler`
 * (apps/ethos/src/lib/mission-wiring.ts). Kept for the gateway's exported surface.
 */
export interface MissionCardTapPort {
  onTap(tap: MissionCardTap): Promise<MissionCardTapResult>;
}
