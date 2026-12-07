// Mission cards: pure text + inline-keyboard builder. The adapter sends it with
// `sendInlineKeyboard`; the tap arrives as a `callback_query` whose data is the compact payload
// `msn:<verb>:<target>[:<option>]` built by the gateway's `buildMissionCard`
// (extensions/gateway/src/mission-card.ts). A button whose payload would pass Telegram's 64-byte
// `callback_data` limit is dropped and the card names the CLI instead, never a truncated id that
// could point at another row (pinned by ./__tests__/mission-card.test.ts). The host's mission
// wiring (Task 2.6a, apps/ethos/src/lib/mission-wiring.ts `createMissionTapHandler`) owns the owner
// check; nothing here enforces who may tap. `TelegramAdapter.sendMissionCard` posts the card
// through `sendMissionCardMessage` (below) and `TelegramAdapter.onMissionAction` receives the tap (routed
// by `msn:` prefix before the clarify fallback, pinned by ./__tests__/mission-adapter.test.ts).
// The card goes out as plain text (no parse mode), so nothing a model wrote can become markup.
//
// Limitations: a card's buttons are not edited after an answer (a replayed tap is safe: the host
// answers `already_answered`); a toast (`answerCallbackQuery`) that fails after Telegram's callback
// expiry is swallowed (./tap-dispatch.ts), so a slow answer can show no toast.
//
// The model and the codec are one definition in `@ethosagent/types` (mission-card.ts).

import {
  CALLBACK_DATA_MAX_BYTES,
  type DeliveryResult,
  MAX_OPTIONS,
  MISSION_ACTION_PREFIX,
  type MissionCard,
  type MissionCardAction,
  parseMissionAction,
} from '@ethosagent/types';
import { telegramFailure } from './delivery-errors';
import type { InlineButton } from './index';
import type { TapEvent } from './tap-dispatch';

export { MAX_OPTIONS, MISSION_ACTION_PREFIX, type MissionCardAction, parseMissionAction };

/** An owner tap on a mission card button, surfaced to the host's mission wiring. */
export type MissionActionEvent = TapEvent<{ action: MissionCardAction }>;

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

/**
 * Post a mission card as one message with its inline keyboard, in the topic the notice belongs to.
 * A failed post is `{ ok: false }` (the delivery ledger redelivers it, extensions/gateway/src/
 * delivery-ledger-sweep.ts); `fallback.text` is the ledger's text and is not sent here.
 */
export async function sendMissionCardMessage(
  api: {
    sendMessage(
      chatId: number,
      text: string,
      other?: Record<string, unknown>,
    ): Promise<{ message_id: number }>;
  },
  chatId: string,
  card: MissionCardView,
  fallback: { text: string; threadId?: string },
): Promise<DeliveryResult> {
  const { text, rows } = missionCardMessage(card);
  try {
    const sent = await api.sendMessage(Number(chatId), text, {
      ...(rows.length > 0
        ? {
            reply_markup: {
              inline_keyboard: rows.map((r) =>
                r.map((b) => ({ text: b.label, callback_data: b.data })),
              ),
            },
          }
        : {}),
      ...(fallback.threadId ? { message_thread_id: Number(fallback.threadId) } : {}),
    });
    return { ok: true, messageId: String(sent.message_id) };
  } catch (err) {
    return telegramFailure(err);
  }
}
