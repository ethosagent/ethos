// Mission cards: pure text + inline-keyboard builder. The adapter sends it with
// `sendInlineKeyboard`; the tap arrives as a `callback_query` whose data is the compact payload
// `msn:<verb>:<target>[:<option>]` built by the gateway's `buildMissionCard`
// (extensions/gateway/src/mission-card.ts). A button whose payload would pass Telegram's 64-byte
// `callback_data` limit is dropped and the card names the CLI instead, never a truncated id that
// could point at another row (pinned by ./__tests__/mission-card.test.ts). The host's mission
// wiring (Task 2.6a, not written yet) owns the owner check; nothing here enforces who may tap.
//
// The model and the codec are structural copies of the gateway's (adapters do not depend on the
// gateway); both packages' `mission-card.test.ts` pin the same wire strings.

import { CALLBACK_DATA_MAX_BYTES } from '@ethosagent/types';
import type { InlineButton } from './index';

export const MISSION_ACTION_PREFIX = 'msn';
const TARGET = /^[A-Za-z0-9._-]{1,64}$/;
export const MAX_OPTIONS = 4;

export type MissionCardAction =
  | { verb: 'answer'; target: string; option: number }
  | { verb: 'skip'; target: string }
  | { verb: 'pause'; target: string }
  | { verb: 'undo'; target: string };

/** Null for anything that is not a well-formed payload; a malformed tap is dropped, never thrown. */
export function parseMissionAction(data: string): MissionCardAction | null {
  const p = data.split(':');
  if (p[0] !== MISSION_ACTION_PREFIX) return null;
  const [, verb, target, option] = p;
  if (target === undefined || !TARGET.test(target)) return null;
  if (verb === 'answer') {
    if (p.length !== 4 || option === undefined || !/^[0-9]$/.test(option)) return null;
    const n = Number(option);
    return n < MAX_OPTIONS ? { verb, target, option: n } : null;
  }
  if (p.length !== 3) return null;
  if (verb === 'skip' || verb === 'pause' || verb === 'undo') return { verb, target };
  return null;
}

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

/** Structural copy of the gateway's `MissionCard`. */
export interface MissionCardView {
  kind: 'question' | 'fyi' | 'report' | 'milestone';
  missionId: string;
  title: string;
  headline: string;
  body: string[];
  footer?: string;
  buttons: Array<{ label: string; actionId: string; style?: 'primary' }>;
}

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
