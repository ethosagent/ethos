// Mission cards: pure text + inline-keyboard builder. The adapter sends it with
// `sendInlineKeyboard`; the tap arrives as a `callback_query` whose data is the compact payload
// `msn:<verb>:<target>[:<option>]` built by the gateway's `buildMissionCard`
// (extensions/gateway/src/mission-card.ts). A button whose payload would pass Telegram's 64-byte
// `callback_data` limit is dropped and the card names the CLI instead, never a truncated id that
// could point at another row (pinned by ./__tests__/mission-card.test.ts). The host's mission
// wiring (Task 2.6a, apps/ethos/src/lib/mission-wiring.ts `createMissionTapHandler`) owns the owner
// check; nothing here enforces who may tap. This adapter does not yet send a card or forward a tap
// to it (Task 2.6b), so questions reach Telegram as text.
//
// The model and the codec are one definition in `@ethosagent/types` (mission-card.ts).

import {
  CALLBACK_DATA_MAX_BYTES,
  MAX_OPTIONS,
  MISSION_ACTION_PREFIX,
  type MissionCard,
  type MissionCardAction,
  parseMissionAction,
} from '@ethosagent/types';
import type { InlineButton } from './index';

export { MAX_OPTIONS, MISSION_ACTION_PREFIX, type MissionCardAction, parseMissionAction };

/** An owner tap on a mission card button, surfaced to the host's mission wiring. */
export interface MissionActionEvent {
  action: MissionCardAction;
  /** The tapping Telegram user. The wiring compares it to `channel_filter.telegram.ownerUserId`. */
  userId: string | undefined;
  chatId: string;
  messageId: string;
  /** Dismiss the spinner with an optional toast. If the handler does not call it, the adapter does. */
  answer: (text?: string) => Promise<void>;
  /** A follow-up message in the same chat. Resolves true when it was sent. */
  reply: (text: string) => Promise<boolean>;
}

/** The shared card model. */
export type MissionCardView = MissionCard;

export interface MissionCardMessage {
  text: string;
  rows: InlineButton[][];
}

/** Telegram caps a message at 4096 characters. */
const TEXT_MAX = 4000;
const LABEL_MAX = 40;

export function missionCardMessage(card: MissionCardView): MissionCardMessage {
  const fits = card.buttons.filter(
    (b) => Buffer.byteLength(b.actionId, 'utf8') <= CALLBACK_DATA_MAX_BYTES,
  );
  const dropped = card.buttons.length - fits.length;
  const lines = [card.headline, '', ...card.body];
  if (card.footer) lines.push('', card.footer);
  if (dropped > 0) lines.push('', `Use: ethos missions show ${card.missionId}`);
  const text = lines.join('\n');

  const btn = (b: MissionCardView['buttons'][number]): InlineButton => ({
    label: b.label.length > LABEL_MAX ? `${b.label.slice(0, LABEL_MAX - 1)}…` : b.label,
    data: b.actionId,
  });
  // Answers two to a row; every other button on its own row.
  const rows: InlineButton[][] = [];
  const answers = fits.filter((b) => b.actionId.startsWith(`${MISSION_ACTION_PREFIX}:answer:`));
  for (let i = 0; i < answers.length; i += 2) rows.push(answers.slice(i, i + 2).map(btn));
  const rest = fits.filter((b) => !answers.includes(b));
  if (rest.length > 0) rows.push(rest.map(btn));
  return { text: text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX)}…` : text, rows };
}
