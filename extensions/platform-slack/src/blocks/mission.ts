// Block Kit builder for a mission card. Pure function, no Slack client. Every button's `action_id`
// and `value` is the compact payload `msn:<verb>:<target>[:<option>]` built by the gateway's
// `buildMissionCard` (extensions/gateway/src/mission-card.ts): an id, never text a model wrote.
// A tap is parsed by ../interactions/mission and decided by the host's mission wiring (2.6a),
// which owns the owner check; nothing here enforces who may tap.
//
// Limits this builder holds, each pinned by ../__tests__/mission-card.test.ts: header text 150
// chars, section text 3000 chars (cut AFTER escaping, never inside an entity), button text 75
// chars, at most 25 buttons in an actions block, 50 blocks per message. Model-written text goes
// through `escapeMrkdwn` so it cannot inject a mention or link.

import { context, escapeMrkdwn, header, type SlackBlock, section, truncate } from './shared';

/** Structural copy of the gateway's `MissionCard`; adapters do not depend on the gateway. */
export interface MissionCardView {
  kind: 'question' | 'fyi' | 'report' | 'milestone';
  missionId: string;
  title: string;
  headline: string;
  body: string[];
  footer?: string;
  buttons: Array<{ label: string; actionId: string; style?: 'primary' }>;
}

const HEADER_MAX = 150;
const SECTION_MAX = 2900;
const BUTTON_TEXT_MAX = 75;
const BUTTONS_MAX = 25;

/** Cut ALREADY-escaped text to `max`, never inside an `&amp;`-style entity. */
function clip(escaped: string, max: number): string {
  if (escaped.length <= max) return escaped;
  return `${escaped.slice(0, max).replace(/&[a-z]*$/, '')}…`;
}

export function missionCardBlocks(card: MissionCardView): SlackBlock[] {
  const blocks: SlackBlock[] = [
    header(truncate(card.headline, HEADER_MAX - 1)),
    section(clip(card.body.map((l) => escapeMrkdwn(l)).join('\n'), SECTION_MAX)),
  ];
  const buttons = card.buttons.slice(0, BUTTONS_MAX).map((b) => ({
    type: 'button',
    action_id: b.actionId,
    text: { type: 'plain_text', text: truncate(b.label, BUTTON_TEXT_MAX - 1), emoji: true },
    value: b.actionId,
    ...(b.style ? { style: b.style } : {}),
  }));
  if (buttons.length > 0) blocks.push({ type: 'actions', elements: buttons });
  if (card.footer) blocks.push(context([clip(escapeMrkdwn(card.footer), SECTION_MAX)]));
  return blocks;
}
