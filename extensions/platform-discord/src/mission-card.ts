// Mission cards on Discord: one message with button components whose `custom_id` is the shared
// `msn:<verb>:<target>[:<option>]` payload (`@ethosagent/types` mission-card.ts), and the tap
// router. The adapter enforces nothing about WHO taps: the host's mission wiring owns the owner
// check (apps/ethos/src/lib/mission-wiring.ts `createMissionTapHandler`, pinned by
// apps/ethos/src/__tests__/mission-wiring.test.ts). Model-written text is escaped with
// `escapeMarkdown` and the message carries `allowedMentions: { parse: [] }`, so it cannot format or
// ping. Pinned by ./__tests__/mission-card.test.ts. Kept out of `index.ts` (size gate).

import {
  type DeliveryResult,
  MISSION_ACTION_PREFIX,
  type MissionCard,
  type MissionCardAction,
  parseMissionAction,
} from '@ethosagent/types';
import type { Interaction } from 'discord.js';
import {
  actionRow,
  button,
  type DiscordActionRow,
  escapeMarkdown,
  truncate,
} from './blocks/shared';
import { isPermanentDiscordError } from './errors';
import { toActionRowBuilder } from './events/interactions';

export { MISSION_ACTION_PREFIX };

/** The shared card model. */
export type MissionCardView = MissionCard;

/** A button tap on a mission card, surfaced to the host's mission wiring. */
export interface MissionActionEvent {
  action: MissionCardAction;
  /** Discord user id of whoever clicked. The wiring compares it to `channel_filter.discord.ownerUserId`. */
  userId: string;
  channelId: string;
  messageId: string;
  /** A message only the tapper sees. Resolves true when it was sent. */
  reply: (text: string) => Promise<boolean>;
  /** Same as `reply`: the tap is already acknowledged, so there is no separate spinner to dismiss. */
  answer: (text?: string) => Promise<void>;
}

/** Discord's message content cap, and the per-row and per-message component caps. */
const CONTENT_MAX = 2000;
const LABEL_MAX = 80;
const ROW_MAX = 5;
const ROWS_MAX = 5;
const EPHEMERAL = 64;

export interface MissionCardMessage {
  content: string;
  components: DiscordActionRow[];
}

export function missionCardMessage(card: MissionCardView): MissionCardMessage {
  const lines = [`**${escapeMarkdown(card.headline)}**`, ...card.body.map(escapeMarkdown)];
  if (card.footer) lines.push(escapeMarkdown(card.footer));
  const buttons = card.buttons.map((b) =>
    button(truncate(b.label, LABEL_MAX), b.actionId, b.style === 'primary' ? 1 : 2),
  );
  const components: DiscordActionRow[] = [];
  for (let i = 0; i < buttons.length && components.length < ROWS_MAX; i += ROW_MAX) {
    components.push(actionRow(...buttons.slice(i, i + ROW_MAX)));
  }
  return { content: truncate(lines.join('\n'), CONTENT_MAX), components };
}

interface Sendable {
  send(payload: unknown): Promise<{ id: string }>;
}

const isSendable = (c: unknown): c is Sendable =>
  typeof c === 'object' && c !== null && 'send' in c && typeof c.send === 'function';

export class DiscordMissionCards {
  private handler?: (event: MissionActionEvent) => void | Promise<void>;

  constructor(
    private readonly client: () => { channels: { fetch(id: string): Promise<unknown> } },
  ) {}

  /** Register the mission card button handler (`msn:<verb>:<target>` taps). */
  readonly onAction = (handler: (event: MissionActionEvent) => void | Promise<void>): void => {
    this.handler = handler;
  };

  /** Post a card; a failed post is `{ ok: false }` so the delivery ledger retries it. */
  readonly send = async (
    chatId: string,
    card: MissionCardView,
    fallback: { text: string; threadId?: string },
  ): Promise<DeliveryResult> => {
    try {
      const channel = await this.client().channels.fetch(fallback.threadId ?? chatId);
      if (!isSendable(channel)) {
        return { ok: false, error: 'Channel not found or not sendable', permanent: true };
      }
      const { content, components } = missionCardMessage(card);
      const sent = await channel.send({
        content,
        components: components.map(toActionRowBuilder),
        allowedMentions: { parse: [] },
      });
      return { ok: true, messageId: String(sent.id) };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return isPermanentDiscordError(err)
        ? { ok: false, error, permanent: true }
        : { ok: false, error };
    }
  };

  /** Route one button interaction whose id starts with `msn:`. Never throws into the event loop. */
  readonly tap = (interaction: Interaction): void => {
    if (!interaction.isButton()) return;
    const action = parseMissionAction(interaction.customId);
    const handler = this.handler;
    const say = async (text: string, replied: boolean): Promise<boolean> => {
      const options = { content: text, flags: EPHEMERAL, allowedMentions: { parse: [] } };
      try {
        await (replied ? interaction.followUp(options) : interaction.reply(options));
        return true;
      } catch {
        return false;
      }
    };
    if (!action || !handler) {
      void say(action ? 'No mission handler registered.' : 'Unrecognised button.', false);
      return;
    }
    // Acknowledge at once (Discord allows 3 seconds); answers arrive as private follow-ups.
    void (async () => {
      await interaction.deferUpdate().catch(() => undefined);
      const reply = (text: string) => say(text, true);
      try {
        await handler({
          action,
          userId: interaction.user.id,
          channelId: interaction.channelId ?? '',
          messageId: interaction.message?.id ?? '',
          reply,
          answer: async (text) => {
            if (text) await reply(text);
          },
        });
      } catch {
        // A failing handler must not wedge the interaction.
      }
    })();
  };
}
