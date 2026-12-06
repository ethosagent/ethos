import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import {
  ChannelOverrideStore,
  type ChannelPresenceResolver,
  evaluateChannelMode,
  mentionsPersonalityName,
} from '@ethosagent/core';
import { slashCommandsForSurface } from '@ethosagent/surface-kit';
import type {
  AdapterCapabilities,
  AdapterVoiceCaps,
  ApprovalCapableAdapter,
  ApprovalDecisionEvent,
  Attachment,
  AttachmentCache,
  CardCapableAdapter,
  DeliveryResult,
  InboundMessage,
  InitiativeDigest,
  Logger,
  OutboundMessage,
  PlatformAdapter,
  SendVoiceNoteOptions,
  Storage,
  VoiceOutboundAdapter,
} from '@ethosagent/types';
import { INITIATIVE_ACTION_PREFIX, parseInitiativeAction } from '@ethosagent/types';
import { CardEnvelopeSchema } from '@ethosagent/web-contracts';
import type { Bot, InputFile } from 'grammy';
import { formatApprovalCardText } from './blocks/approval';
import { CARD_ACTION_PREFIX, parseCardCallback } from './cards/callback';
import { htmlToPlainText, renderCardForTelegram, renderSettledChoice } from './cards/render';
import { chunkText } from './chunk';
import {
  CHANNEL_MODES,
  type ChannelMode,
  ChannelModeSchema,
  DEFAULT_CHANNEL_MODE,
  type RoomModeDefault,
} from './config';
import { chunkHash, markdownToTelegramHtml } from './format';
import { digestPieces, type InitiativeActionEvent } from './initiative-card';
import type {
  OutboxCardBody,
  OutboxCardInput,
  OutboxCardKind,
  OutboxCardStatus,
  OutboxDecisionEvent,
} from './outbox-card';
import {
  outboxCardText,
  outboxNoticeText,
  outboxSettledText,
  parseOutboxCallback,
} from './outbox-card';
import { grammy } from './sdk';
import { CardActionStore } from './store/card-actions';
import { ThreadStateStore } from './store/thread-state';

// ---------------------------------------------------------------------------
// Clarify interactive shapes — used by the Telegram clarify surface to post
// inline-keyboard prompts and force-reply prompts. Defined here so the
// surface module depends on a structural shape on the adapter rather than
// reaching into grammy itself.
// ---------------------------------------------------------------------------

/** One button in an inline keyboard row. */
export interface InlineButton {
  label: string;
  /** Telegram `callback_data` — must be 1..64 bytes UTF-8. */
  data: string;
}

/** Inbound callback-query event surfaced to the clarify surface. */
export interface CallbackQueryEvent {
  /** Telegram callback_query id — used to dismiss the spinner. */
  queryId: string;
  data: string;
  chatId: string;
  /** Message id of the keyboard the user tapped (the prompt). */
  messageId: string;
  userId: string | undefined;
  username: string | undefined;
  /** Dismiss the loading spinner on the button. Idempotent best-effort. */
  answer: (text?: string) => Promise<void>;
}

// grammy's ReactionTypeEmoji.emoji is a strict union of specific emoji
// literals. We define a type alias so config strings can be cast cleanly.
type TelegramEmoji = '👀';

/**
 * Every emoji the Bot API accepts as a `ReactionTypeEmoji` — copied from the
 * `emoji` union on grammy's `ReactionTypeEmoji` (@grammyjs/types
 * `message.d.ts`), which mirrors the Bot API documentation. A chat can narrow
 * this further (`available_reactions`); that refusal is handled at the call.
 */
const TELEGRAM_REACTION_EMOJI: ReadonlySet<string> = new Set(
  `👍 👎 ❤ 🔥 🥰 👏 😁 🤔 🤯 😱 🤬 😢 🎉 🤩 🤮
   💩 🙏 👌 🕊 🤡 🥱 🥴 😍 🐳 ❤‍🔥 🌚 🌭 💯 🤣 ⚡
   🍌 🏆 💔 🤨 😐 🍓 🍾 💋 🖕 😈 😴 😭 🤓 👻 👨‍💻
   👀 🎃 🙈 😇 😨 🤝 ✍ 🤗 🫡 🎅 🎄 ☃ 💅 🤪 🗿
   🆒 💘 🙉 🦄 😘 💊 🙊 😎 👾 🤷‍♂ 🤷 🤷‍♀ 😡`.split(/\s+/),
);

/**
 * The receipt reaction for a personality whose `display.emoji` is `emoji`
 * (plan personality-presence-and-initiative §3): the emoji itself when the
 * Bot API accepts it as a reaction, else `fallback` (the platform default 👀).
 * Consulted only when the operator configured no `receiptReaction`, which
 * wins outright (`TelegramAdapter.reactOnReceipt`). Variation selector 16 is
 * dropped before the lookup because Telegram's list spells ❤, ✍, ☃ and 🕊
 * without it. Pinned by `__tests__/presence.test.ts`.
 */
export function telegramReceiptEmoji(emoji: string | undefined, fallback: string): string {
  if (!emoji) return fallback;
  const bare = emoji.replace(/\uFE0F/g, '');
  return TELEGRAM_REACTION_EMOJI.has(bare) ? bare : fallback;
}

/** Most reacted-but-unanswered messages remembered per chat and topic. */
const PENDING_REACTIONS_PER_CHAT = 32;

/** `pendingReactions` key: a forum topic is its own conversation. */
function pendingReactionKey(chatId: string, threadId: string | undefined): string {
  return threadId ? `${chatId}:${threadId}` : chatId;
}

// ---------------------------------------------------------------------------
// Truncation utility — BotFather fields have strict char limits
// ---------------------------------------------------------------------------

export function truncateWithEllipsis(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1)}…`;
}

// ---------------------------------------------------------------------------
// Text chunking — Telegram has a 4096 char limit per message
// ---------------------------------------------------------------------------

/**
 * Re-flow `newChunks` over `existingIds`. Edits the first N chunks in place,
 * appends extras, and deletes trailing existing chunks no longer needed.
 * Delete failures are swallowed (best-effort).
 */
export async function reflowChunks(
  newChunks: string[],
  existingIds: string[],
  ops: {
    edit: (id: string, text: string) => Promise<string>;
    append: (text: string) => Promise<string>;
    deleteId: (id: string) => Promise<void>;
  },
): Promise<string[]> {
  const updated: string[] = [];
  for (let i = 0; i < newChunks.length; i++) {
    if (i < existingIds.length) {
      updated.push(await ops.edit(existingIds[i], newChunks[i]));
    } else {
      updated.push(await ops.append(newChunks[i]));
    }
  }
  for (let i = newChunks.length; i < existingIds.length; i++) {
    try {
      await ops.deleteId(existingIds[i]);
    } catch {
      // best-effort delete
    }
  }
  return updated;
}

// ---------------------------------------------------------------------------
// Media helpers — detect + download inbound file attachments
// ---------------------------------------------------------------------------

/** Maximum file size in bytes that we'll download into memory. */
export const MAX_FILE_SIZE = 25 * 1024 * 1024; // 25 MB

interface MediaDescriptor {
  fileId: string;
  type: Attachment['type'];
  mimeType: string;
  filename?: string;
  fileSize?: number;
}

/** Map Telegram media type placeholders for captionless messages. */
const MEDIA_PLACEHOLDER: Record<Attachment['type'], string> = {
  image: '(attached image)',
  file: '(attached file)',
  audio: '(voice message)',
};

/**
 * Does this Telegram message @mention the bot? Reads the text OR the caption
 * (a captioned photo carries its words in `caption`), and compares
 * case-insensitively — Telegram usernames are case-insensitive, so
 * `@ethosbot` addresses `EthosBot`. A `mention` entity (`entities` /
 * `caption_entities`) naming the bot counts, and so does the handle anywhere
 * in the text not followed by another handle character — which covers a
 * `/cmd@EthosBot` command and refuses a longer handle (`@EthosBot2`).
 * UBP-015, pinned by `__tests__/inbound-mention-media.test.ts`.
 */
export function mentionsBot(msg: Record<string, unknown>, username: string | undefined): boolean {
  if (!username) return false;
  const text = typeof msg.text === 'string' ? msg.text : msg.caption;
  if (typeof text !== 'string' || text === '') return false;
  const handle = `@${username.toLowerCase()}`;
  const entities = Array.isArray(msg.entities) ? msg.entities : msg.caption_entities;
  const byEntity =
    Array.isArray(entities) &&
    entities.some((e: { type?: unknown; offset?: unknown; length?: unknown }) => {
      if (e.type !== 'mention' || typeof e.offset !== 'number' || typeof e.length !== 'number') {
        return false;
      }
      return text.slice(e.offset, e.offset + e.length).toLowerCase() === handle;
    });
  if (byEntity) return true;
  const lower = text.toLowerCase();
  for (let at = lower.indexOf(handle); at !== -1; at = lower.indexOf(handle, at + 1)) {
    if (!/[a-z0-9_]/.test(lower.charAt(at + handle.length))) return true;
  }
  return false;
}

/**
 * Telegram's `date` is the message's send time in whole SECONDS. Scale to the
 * epoch-milliseconds `InboundMessage.sentAt` is specified in.
 *
 * An absent or non-finite `date` leaves `sentAt` unset, which the contract says
 * means "this adapter has no platform timestamp" — the consumer then falls back
 * to its own clock. The same rule Slack's `tsToSentAt` and WhatsApp's
 * `resolveSentAt` already follow, duplicated here rather than imported: an
 * adapter must not depend on a sibling adapter's package.
 *
 * It matters that this can never be `NaN`. `sentAt` is persisted to
 * `SQLiteChannelTranscriptStore`, whose `transcript.sent_at` is `INTEGER NOT
 * NULL` in a STRICT table. SQLite has no NaN in its numeric domain, so a bound
 * NaN arrives as NULL and the INSERT aborts with `NOT NULL constraint failed`
 * — and the gateway's `message.sentAt ?? Date.now()` does not catch it, because
 * NaN is not nullish.
 */
function resolveSentAt(date: unknown): number | undefined {
  if (typeof date !== 'number' || !Number.isFinite(date) || date <= 0) return undefined;
  return Math.round(date * 1000);
}

/**
 * Extract media descriptors from a Telegram message object.
 * Photo → image, document → file, voice/audio → audio.
 * Video, animation, and sticker are intentionally dropped —
 * the inbound caption still reaches the agent, just no attachment is created.
 * Returns an empty array when the message has no supported media.
 */
function extractMedia(msg: Record<string, unknown>): MediaDescriptor[] {
  const results: MediaDescriptor[] = [];

  // photo → array of PhotoSize; pick the last (highest resolution)
  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    const largest = msg.photo[msg.photo.length - 1] as Record<string, unknown>;
    results.push({
      fileId: String(largest.file_id),
      type: 'image',
      mimeType: 'image/jpeg',
      fileSize: typeof largest.file_size === 'number' ? largest.file_size : undefined,
    });
  }

  // document
  if (msg.document && typeof msg.document === 'object') {
    const doc = msg.document as Record<string, unknown>;
    results.push({
      fileId: String(doc.file_id),
      type: 'file',
      mimeType: typeof doc.mime_type === 'string' ? doc.mime_type : 'application/octet-stream',
      filename: typeof doc.file_name === 'string' ? doc.file_name : undefined,
      fileSize: typeof doc.file_size === 'number' ? doc.file_size : undefined,
    });
  }

  // voice note (audio/ogg with OPUS codec)
  if (msg.voice && typeof msg.voice === 'object') {
    const voice = msg.voice as Record<string, unknown>;
    results.push({
      fileId: String(voice.file_id),
      type: 'audio' as Attachment['type'],
      mimeType: 'audio/ogg',
      fileSize: typeof voice.file_size === 'number' ? voice.file_size : undefined,
    });
  }

  // audio file (e.g. MP3, forwarded music)
  if (msg.audio && typeof msg.audio === 'object') {
    const audio = msg.audio as Record<string, unknown>;
    results.push({
      fileId: String(audio.file_id),
      type: 'audio' as Attachment['type'],
      mimeType: typeof audio.mime_type === 'string' ? audio.mime_type : 'audio/mpeg',
      filename: typeof audio.file_name === 'string' ? audio.file_name : undefined,
      fileSize: typeof audio.file_size === 'number' ? audio.file_size : undefined,
    });
  }

  return results;
}

/**
 * V-GC-2 — the deadline for ONE file: its `getFile` round-trip, the fetch and
 * the whole body. The message handler awaits the download before grammY acks
 * the update (UBP-016), and grammY's built-in polling handles updates one at a
 * time, so without a bound one stalled download held up every chat on the bot.
 * 30s moves the Bot API's 20 MB download ceiling at ~700 KB/s, from Telegram's
 * own file servers. Past it the download counts as failed and the message goes
 * on without the file.
 * Pinned by `__tests__/inbound-mention-media.test.ts` ('download deadline').
 */
export const MEDIA_DOWNLOAD_TIMEOUT_MS = 30_000;

/**
 * Download a single file from the Telegram Bot API. Returns a Buffer on
 * success, null on failure — including a download still unfinished at
 * `timeoutMs` ({@link MEDIA_DOWNLOAD_TIMEOUT_MS}). Best-effort — callers handle
 * the null case.
 */
export async function downloadTelegramFile(
  botApi: { getFile: (fileId: string) => Promise<{ file_path?: string; file_size?: number }> },
  token: string,
  descriptor: MediaDescriptor,
  maxBytes: number = MAX_FILE_SIZE,
  timeoutMs: number = MEDIA_DOWNLOAD_TIMEOUT_MS,
): Promise<{ data: Buffer; fileSize: number } | null> {
  const controller = new AbortController();
  // The race ends the wait for both calls. The signal also cancels the file
  // fetch itself; `getFile` goes through grammY, whose AbortSignal type is the
  // `abort-controller` polyfill's, so it is bounded by the race alone.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort(new Error(`telegram media download timed out after ${timeoutMs}ms`));
      resolve(null);
    }, timeoutMs);
  });
  const download = async (): Promise<{ data: Buffer; fileSize: number } | null> => {
    const signal = controller.signal;
    const fileInfo = await botApi.getFile(descriptor.fileId);
    const fileSize = fileInfo.file_size ?? descriptor.fileSize ?? 0;

    if (fileSize > maxBytes) return null;

    if (!fileInfo.file_path) return null;

    const url = `https://api.telegram.org/file/bot${token}/${fileInfo.file_path}`;
    const resp = await fetch(url, { signal });
    if (!resp.ok) return null;

    const arrayBuf = await resp.arrayBuffer();
    // Post-download guard: the pre-check trusts the *declared* size, which is
    // `0` (and thus passes) when Telegram omits `file_size`. Re-check the
    // actual byte length so an undeclared-size file can't bypass the cap.
    if (arrayBuf.byteLength > maxBytes) return null;
    return { data: Buffer.from(arrayBuf), fileSize };
  };
  try {
    return await Promise.race([download().catch(() => null), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// TelegramAdapter
// ---------------------------------------------------------------------------

export interface TelegramAdapterConfig {
  token: string;
  /**
   * Attachment cache used to persist downloaded media as `file://` URLs.
   * Required — inbound photo/document attachments are written here.
   */
  cache: AttachmentCache;
  /**
   * Stable identifier of the bot this adapter is bound to. Stamped on every
   * inbound `InboundMessage.botKey` so the Gateway can route to the right
   * `AgentLoop` in multi-bot deployments. Required — computed once in wiring
   * (`deriveBotKey`); the adapter no longer derives its own key, so the
   * routing identity has a single source of truth.
   */
  botKey: string;
  /**
   * Whether to drop updates that arrived while the bot was offline. Default
   * `false` (D3, UBP-002): the backlog Telegram queued while a poll-mode bot
   * was down (Telegram keeps it at most 24h) is delivered after the restart
   * and enters through the gateway's `acceptInbound` like any live message.
   * Only poll mode reads this — `bot.start()` is never called in webhook mode.
   */
  dropPendingUpdates?: boolean;
  /**
   * Bot identity pushed to BotFather at start(). Personality-bound bots
   * populate this from the personality config so the Telegram profile
   * reflects the agent's name and description. Best-effort — failures
   * are swallowed. Omit for team bindings (don't change BotFather settings).
   */
  identity?: {
    name: string;
    shortDescription: string;
    description: string;
  };
  /**
   * Emoji reaction set on inbound messages to acknowledge receipt.
   * Cleared when the agent's reply lands. When set it wins over the bound
   * personality's `display.emoji`; absent = that emoji when Telegram allows
   * it, else '👀'.
   */
  receiptReaction?: string;
  /**
   * Count a group message that names the bound personality (a whole word,
   * case-insensitive — `mentionsPersonalityName` in `@ethosagent/core`) as a
   * mention, exactly like an @mention of the bot. Opt-in; default `false`.
   * The name comes from the presence resolver the gateway binds
   * (`setPresenceResolver`), so it follows a `/personality` switch.
   */
  mentionByName?: boolean;
  /**
   * How long after the original message an edit is still accepted for
   * re-processing (milliseconds). Edits outside this window are ignored.
   * Default 60 000 (60 seconds).
   */
  editWindowMs?: number;
  /**
   * Outbound parse mode. `'html'` (default) translates agent Markdown to
   * Telegram HTML. `'plain'` skips translation and HTML escaping entirely.
   */
  parseMode?: 'html' | 'plain';
  /**
   * Storage backend for JSONL-based persistence (channel overrides,
   * thread state). When omitted, no persistence is available — the
   * adapter operates statelessly.
   */
  storage?: Storage;
  /**
   * Base directory name under the Storage root for Telegram data files.
   * Default `'telegram'`. The final path is `<telegramDir>/<botKey>/`.
   */
  telegramDir?: string;
  /**
   * Default channel mode for groups. Per-channel overrides take precedence.
   * Default `'mention_only'`.
   */
  defaultChannelMode?: ChannelMode;
  /**
   * Room config's default reply mode (plan channel-prompts L12), injected by
   * `buildAdapters`. Precedence: runtime override > this > `defaultChannelMode`
   * > built-in. Absent: today's behaviour.
   */
  roomModeDefault?: RoomModeDefault;
  /**
   * Enable webhook mode instead of long-polling. Requires `webhookUrl`.
   * When enabled, the adapter registers the webhook with Telegram and
   * exposes a `webhook` getter for the host app to mount on an HTTP route.
   */
  useWebhook?: boolean;
  /**
   * Public URL that Telegram should POST updates to. Required when
   * `useWebhook` is true.
   */
  webhookUrl?: string;
  /**
   * Secret token for webhook request verification. When set, Telegram sends
   * this value in the `X-Telegram-Bot-Api-Secret-Token` header; the adapter
   * validates it before processing updates. Required when `useWebhook` is true.
   */
  webhookSecretToken?: string;
  /**
   * Override for the largest inbound attachment this adapter will download
   * (bytes). Absent = {@link MAX_FILE_SIZE}, Telegram's own Bot-API ceiling.
   * Set from `gateway.maxInboundMediaBytes`.
   */
  maxInboundMediaBytes?: number;
  /**
   * Logger for adapter diagnostics — the observe-mode privacy-mode warning,
   * a stopped polling loop and the HTML-parse fallback. Absent means those
   * diagnostics are not reported and the checks behind them are skipped.
   * Matches `SlackAdapterConfig.logger`.
   */
  logger?: Logger;
}

/**
 * Resolve an outbound `Attachment` into a grammy `InputFile`. `url` is either
 * a `data:<mime>;base64,<...>` URI (inline bytes) or a local filesystem path,
 * per the W3.2 outbound-media convention.
 */
function toTelegramInputFile(att: Attachment): InputFile {
  const m = att.url.match(/^data:[^;,]+;base64,(.*)$/s);
  const name = att.filename ?? att.ref;
  if (m?.[1] !== undefined) {
    const { InputFile } = grammy();
    return new InputFile(Buffer.from(m[1], 'base64'), name);
  }
  // Local path — grammy streams it lazily.
  const { InputFile } = grammy();
  return new InputFile(att.url, name);
}

/**
 * The built-in half of Telegram's `/` menu, derived from the shared registry's
 * `gateway` surface (`SLASH_COMMANDS` in @ethosagent/surface-kit) — the same
 * list the gateway executes (`PLATFORM_COMMANDS`, pinned by
 * extensions/gateway/src/__tests__/slash-registry-drift.test.ts), so a newly
 * registered channel command appears here without a second edit. Aliases
 * (`/reset`) and the owner's pairing commands (`/allow`, `/deny`,
 * `/communications`) stay out of a menu every chat member sees; they still run
 * when typed. Pinned by `__tests__/phase1.test.ts` ('Commands menu').
 */
const MENU_EXCLUDED = new Set(['allow', 'deny', 'communications']);

/** Bound on `TelegramAdapter.approvalDeciders` — distinct recent clickers. */
const APPROVAL_DECIDER_CAP = 256;
/**
 * Bot API 400 descriptions that no retry fixes: the chat is gone, or the bot
 * lacks the right to post in it until an operator changes that.
 */
const PERMANENT_TELEGRAM_400 =
  /chat not found|not enough rights to send|need administrator rights|CHAT_WRITE_FORBIDDEN|CHAT_RESTRICTED/i;

/**
 * Does `err` (grammy's `GrammyError`, read by shape: `error_code` +
 * `description`) say this bot can never post to this chat as things stand?
 * Every 403 does — blocked, kicked, user deactivated, can't initiate, not a
 * member — and so do the 400s in {@link PERMANENT_TELEGRAM_400}. A 429 or a
 * 5xx is transient, and any other 400 (message too long, bad markup) is about
 * this message, not the chat.
 */
function isPermanentTelegramError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const code = 'error_code' in err ? err.error_code : undefined;
  const description = 'description' in err ? err.description : undefined;
  if (code === 403) return true;
  return (
    code === 400 && typeof description === 'string' && PERMANENT_TELEGRAM_400.test(description)
  );
}

/**
 * Did the Bot API refuse the bot TOKEN itself? It answers a wrong or revoked
 * token with 401 Unauthorized and a malformed one with 404 Not Found, on every
 * method. Read by grammy's `GrammyError` shape (`error_code`); a network
 * failure has no `error_code` and is never this.
 */
function isRejectedTelegramToken(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const code = 'error_code' in err ? err.error_code : undefined;
  return code === 401 || code === 404;
}

/**
 * The error `start()` throws for a refused token: carries `permanent: true`,
 * so the gateway's adapter-start retry (`isPermanentAdapterStartError`,
 * apps/ethos/src/commands/gateway-adapters.ts) gives up instead of retrying for ever.
 */
function telegramTokenRejected(err: unknown): Error & { permanent: true } {
  const detail = err instanceof Error ? err.message : String(err);
  return Object.assign(new Error(`Telegram refused the bot token: ${detail}`, { cause: err }), {
    permanent: true as const,
  });
}

/**
 * Telegram's 400 for an edit whose text and markup equal what is on screen.
 * The content is already there, so callers treat it as success (plan
 * telegram-live-cards D14; pinned by `__tests__/edit-not-modified.test.ts`).
 */
export function isNotModifiedTelegramError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return /message is not modified/i.test(message);
}

/** `{ ok: false }` for a failed Bot API call, marked `permanent` when it is. */
function telegramFailure(err: unknown): DeliveryResult {
  const error = err instanceof Error ? err.message : String(err);
  return isPermanentTelegramError(err)
    ? { ok: false, error, permanent: true }
    : { ok: false, error };
}

/**
 * Once any part of a reply has reached the chat, report it delivered: the
 * gateway's delivery sweep redelivers a whole `ok: false` reply, which would
 * re-post the parts that landed on every retry. The lost tail is named in
 * `error`.
 */
function telegramPartial(ids: string[], total: number, err: unknown): DeliveryResult {
  const error = err instanceof Error ? err.message : String(err);
  return {
    ok: true,
    messageId: ids[0],
    error: `partial: ${ids.length} of ${total} chunks delivered; ${error}`,
  };
}

function telegramMenuCommands(): Array<{ command: string; description: string }> {
  return slashCommandsForSurface('gateway')
    .filter((c) => !c.aliasOf && !MENU_EXCLUDED.has(c.name))
    .map((c) => ({ command: c.name, description: c.description }));
}

export class TelegramAdapter
  implements PlatformAdapter, ApprovalCapableAdapter, CardCapableAdapter, VoiceOutboundAdapter
{
  readonly id: string;
  readonly displayName = 'Telegram';
  readonly canSendTyping = true;
  readonly canEditMessage = true;
  readonly canReact = true;
  readonly canSendFiles = true;
  readonly maxMessageLength = 4096;

  /**
   * What Telegram says this bot is, from ONE `getMe` at `start()`.
   *
   * `undefined` before start resolves it, and for the adapter's whole life if
   * that call failed (bad token, network). Nothing waits on it: every reader
   * has a fallback, because a bot that cannot name itself must still run.
   */
  private me: { id?: number; username?: string; can_read_all_group_messages?: boolean } | undefined;

  /**
   * Declared voice capabilities. `opus` leads the outbound list because
   * `sendVoice` with Ogg/Opus bytes is what makes Telegram render a playable
   * voice bubble; anything else degrades to `sendAudio` (still playable, but
   * an audio card rather than a bubble).
   */
  readonly voiceCaps: AdapterVoiceCaps = {
    inbound: ['opus', 'ogg', 'mp3', 'm4a'],
    outbound: {
      formats: ['opus', 'ogg', 'mp3'],
      kind: 'voice_note',
      maxBytes: 50 * 1024 * 1024,
    },
  };

  get capabilities(): AdapterCapabilities {
    return {
      platform: 'telegram',
      typing: true,
      editDetection: true,
      replyToThreading: true,
      persistence: !!this.channelOverrides,
      channelModes: !!this.channelOverrides,
      outboundFiles: true,
      webhookMode: !!this.config.useWebhook,
    };
  }

  readonly botKey: string;
  private readonly bot: Bot;
  private readonly cache: AttachmentCache;
  private readonly config: TelegramAdapterConfig;
  private readonly dropPendingUpdates: boolean;
  private readonly identity: TelegramAdapterConfig['identity'];
  private readonly receiptReaction: string;
  private readonly parseMode: 'html' | 'plain';
  /** Resolved inbound-attachment ceiling, bytes. Defaults to MAX_FILE_SIZE. */
  private readonly maxInboundMediaBytes: number;
  private messageHandler?: (message: InboundMessage) => void;
  /** Set on the first `start()`; see `registerHandlers`. */
  private handlersRegistered = false;
  /** Registered by the clarify surface to receive inline-keyboard taps. */
  private callbackQueryHandler?: (event: CallbackQueryEvent) => void;
  /** Approval-card button-click handler, wired by the approval coordinator. */
  private approvalDecisionHandler?: (event: ApprovalDecisionEvent) => void;
  /**
   * Display names of approval-card clickers, keyed by their numeric id.
   * `ApprovalDecisionEvent.decidedBy` must stay the numeric id (the
   * coordinator binds on it), so `updateApprovalCard` resolves it back to a
   * human-readable name here. Bounded: oldest entry evicted past
   * `APPROVAL_DECIDER_CAP`.
   */
  private readonly approvalDeciders = new Map<string, { username?: string; firstName?: string }>();
  /** Outbox-card button-click handler, wired by the outbox wiring. */
  private outboxDecisionHandler?: (event: OutboxDecisionEvent) => void | Promise<void>;
  /** Initiative digest / brief button handler, wired by the app's initiative wiring. */
  private initiativeActionHandler?: (event: InitiativeActionEvent) => void | Promise<void>;
  /** Chunk-id ledger so editMessage can re-flow multi-chunk responses. */
  private readonly chunkMap = new Map<string, string[]>();
  private readonly chunkMapMaxEntries = 1024;
  /**
   * Inbound message ids carrying a receipt reaction, oldest first, per chat
   * and topic (`pendingReactionKey`), cleared as replies land. A list, not one
   * id, so a second message in the chat cannot overwrite — and orphan — the
   * first one's reaction. Pinned by `__tests__/presence.test.ts`.
   */
  private readonly pendingReactions = new Map<string, number[]>();
  /** Who this bot speaks as per chat — bound by the gateway
   *  (`Gateway.bindPresence`). Absent = the plain receipt reaction and no
   *  mention-by-name. */
  private presence?: ChannelPresenceResolver;
  private readonly editWindowMs: number;
  /** Anti-thrashing debounce timers for edited_message, keyed by messageId. */
  private readonly editDebounce = new Map<string, ReturnType<typeof setTimeout>>();
  /** JSONL-backed channel mode overrides (Gap 4). */
  private readonly channelOverrides?: ChannelOverrideStore<ChannelMode>;
  /** JSONL-backed thread-follow tracking (Gap 4). */
  private readonly threadState?: ThreadStateStore;
  /** `rca:` token map for `recommend_actions` cards; memory-only without `config.storage` (D12). */
  private readonly cardActions: CardActionStore;
  /** Startup diagnostics sink. Absent = the diagnostics do not run at all. */
  private readonly logger?: Logger;
  /** Webhook callback for external HTTP server wiring (Gap 6). */
  private webhookCb?: (req: IncomingMessage, res: ServerResponse) => Promise<void>;

  constructor(config: TelegramAdapterConfig) {
    const { Bot } = grammy();
    this.bot = new Bot(config.token);
    this.cache = config.cache;
    this.config = config;
    this.dropPendingUpdates = config.dropPendingUpdates ?? false;
    this.botKey = config.botKey;
    this.identity = config.identity;
    this.receiptReaction = config.receiptReaction ?? '👀';
    this.editWindowMs = config.editWindowMs ?? 60_000;
    this.parseMode = config.parseMode ?? 'html';
    this.maxInboundMediaBytes = config.maxInboundMediaBytes ?? MAX_FILE_SIZE;
    // Multi-bot logs disambiguate by including the botKey. Single-bot
    // deployments still pass a botKey (computed once in wiring) and see
    // `telegram:<key>` — the shape is identical, the value carries the
    // routing identity.
    this.id = `telegram:${this.botKey}`;
    // `child` rather than the logger as given, so a warning from here carries
    // the platform tag whatever the host installed. Optional throughout: no
    // logger means no startup diagnostics.
    this.logger = config.logger?.child({ component: 'telegram' });

    const baseDir = join(config.telegramDir ?? 'telegram', this.botKey);
    this.cardActions = new CardActionStore(config.storage, baseDir, {
      onLoadError: (err) =>
        this.logger?.warn(
          `[telegram] card buttons are memory-only this run (card-actions.jsonl unreadable): ${
            err instanceof Error ? err.message : String(err)
          }`,
        ),
    });

    // --- Persistence stores (Gap 4) ---
    if (config.storage) {
      // The shared store (`@ethosagent/core`) takes the PER-BOT directory —
      // which Telegram's deleted copy already did — plus the adapter's own
      // mode enum, which is new.
      this.channelOverrides = new ChannelOverrideStore(config.storage, baseDir, ChannelModeSchema);
      this.threadState = new ThreadStateStore(config.storage, baseDir);
    }
  }

  /** Remember a reacted inbound message; the oldest is forgotten past
   *  `PENDING_REACTIONS_PER_CHAT` (its reaction simply stays). */
  private trackPendingReaction(key: string, messageId: number): void {
    const ids = this.pendingReactions.get(key) ?? [];
    ids.push(messageId);
    if (ids.length > PENDING_REACTIONS_PER_CHAT) ids.shift();
    this.pendingReactions.set(key, ids);
  }

  /** The reacted message a reply answers: the one it replies to when that is
   *  pending, else the oldest — a lane answers its messages in arrival order. */
  private takePendingReaction(key: string, replyToId: string | undefined): number | undefined {
    const ids = this.pendingReactions.get(key);
    if (!ids || ids.length === 0) return undefined;
    const wanted = replyToId !== undefined ? ids.indexOf(Number(replyToId)) : -1;
    const [taken] = ids.splice(Math.max(wanted, 0), 1);
    if (ids.length === 0) this.pendingReactions.delete(key);
    return taken;
  }

  /** Gateway hook (`Gateway.bindPresence`): who this bot speaks as per chat.
   *  Read by the receipt reaction and by `mentionByName`. */
  setPresenceResolver(resolve: ChannelPresenceResolver): void {
    this.presence = resolve;
  }

  /** `mentionByName` (plan personality-presence-and-initiative §3): a GROUP
   *  message naming the bound personality counts as a mention. Off unless
   *  configured; a DM never needs it. */
  private mentionsByName(isDm: boolean, text: string, name: string | undefined): boolean {
    if (!this.config.mentionByName || isDm || !name) return false;
    return mentionsPersonalityName(text, name);
  }

  /**
   * The receipt reaction: an explicitly configured `receiptReaction`, else
   * the personality's emoji when Telegram accepts it (`telegramReceiptEmoji`),
   * else 👀. A chat can still refuse
   * an emoji the Bot API allows (its `available_reactions`), so a refusal is
   * retried once with `receiptReaction` — the reaction is never dropped for
   * the personality's sake. Best-effort and non-blocking, as before.
   */
  private reactOnReceipt(chatId: number, messageId: number, emoji: string | undefined): void {
    // Operator config → personality emoji → 👀 (the explicit value wins).
    const chosen = this.config.receiptReaction ?? telegramReceiptEmoji(emoji, this.receiptReaction);
    const react = (e: string) =>
      this.bot.api.setMessageReaction(chatId, messageId, [
        { type: 'emoji' as const, emoji: e as TelegramEmoji },
      ]);
    react(chosen)
      .catch(() => (chosen !== this.receiptReaction ? react(this.receiptReaction) : undefined))
      .catch(() => {});
  }

  /**
   * The one shared reply/record decision (`evaluateChannelMode` in
   * `@ethosagent/core`), not a Telegram-local matrix. Note what it can answer
   * that a boolean could not: `observe` says do NOT reply but DO record.
   *
   * Both inbound paths — `message` and `edited_message` — go through here, so
   * an edit in an observed chat is gated exactly like the message it edits.
   */
  private channelDecision(input: {
    chatIdStr: string;
    isDm: boolean;
    isGroupMention: boolean;
    threadId: string | undefined;
    text: string;
  }): {
    shouldReply: boolean;
    shouldRecord: boolean;
    mode: string;
    source: NonNullable<InboundMessage['channelModeSource']>;
  } {
    const override = this.channelOverrides?.get(input.chatIdStr);
    // `string`, not `ChannelMode`: a stored override this build's enum cannot
    // read is preserved verbatim by the shared store rather than dropped, so
    // it reaches `evaluateChannelMode` and fails closed there instead of
    // being replaced by the answering default. Precedence (plan channel-prompts
    // L12): runtime override > room config `mode` > platform default > built-in.
    // A room mode outside `CHANNEL_MODES` fails closed the same way.
    const room = override
      ? undefined
      : this.config.roomModeDefault?.({
          chatId: input.chatIdStr,
          ...(input.threadId ? { threadId: input.threadId } : {}),
          isDm: input.isDm,
        });
    const channelMode: string =
      override?.mode ?? room ?? this.config.defaultChannelMode ?? DEFAULT_CHANNEL_MODE;
    const source: NonNullable<InboundMessage['channelModeSource']> = override
      ? 'runtime'
      : room !== undefined
        ? 'room'
        : this.config.defaultChannelMode !== undefined
          ? 'platform'
          : 'default';
    const hasBotPosted =
      input.threadId !== undefined && this.threadState !== undefined
        ? this.threadState.hasBotPosted(input.chatIdStr, input.threadId)
        : false;

    const decision = evaluateChannelMode({
      isDm: input.isDm,
      isGroupMention: input.isGroupMention,
      channelMode,
      supportedModes: CHANNEL_MODES,
      hasBotPosted,
      // A thunk, invoked only in `regex_match` mode: the shared evaluator
      // never compiles a pattern, so the guard that turns a bad
      // user-supplied pattern into a non-match — rather than a throw on
      // every message in the chat — stays here with the compile.
      matchesPattern: () => {
        const pattern = override?.regexPattern;
        if (!pattern) return false;
        try {
          return new RegExp(pattern).test(input.text);
        } catch {
          return false; // invalid regex stored — treat as no match
        }
      },
    });
    return { ...decision, mode: channelMode, source };
  }

  /** Diagnostic mode + source, only when room policies configure this adapter (L12). */
  private modeStamp(decision: {
    mode: string;
    source: NonNullable<InboundMessage['channelModeSource']>;
  }): Pick<InboundMessage, 'channelMode' | 'channelModeSource'> {
    return this.config.roomModeDefault
      ? { channelMode: decision.mode, channelModeSource: decision.source }
      : {};
  }

  /**
   * Warn when a stored override carries a mode this build cannot read.
   *
   * `warnIfPrivacyModeHidesObserved` below tests `entry.mode === 'observe'`,
   * which is a LITERAL and therefore matches only a readable `observe`. That is
   * correct for what it reports — BotFather's privacy setting — but it means
   * the one chat state with no diagnostic anywhere is also the quietest one: a
   * chat whose stored mode is outside `CHANNEL_MODES` is neither answered nor
   * recorded (`evaluateChannelMode` in `@ethosagent/core` fails closed on it),
   * and from outside that is indistinguishable from a bot that was never added
   * to the group. Telegram has no `/ethos channel-mode` to read the value back
   * from the way Slack does, so this log line is the whole diagnostic surface.
   *
   * Synchronous and free — it reads the already-loaded index, no API call — so
   * unlike the privacy check it needs no evidence-gathering round trip before
   * it is worth firing.
   */
  private warnIfOverridesUnreadable(): void {
    const logger = this.logger;
    if (!logger) return;
    const unreadable = (this.channelOverrides?.entries() ?? []).filter(
      ([, entry]) => !(CHANNEL_MODES as readonly string[]).includes(entry.mode),
    );
    if (unreadable.length === 0) return;
    const listed = unreadable.map(([chat, entry]) => `${chat}=${JSON.stringify(entry.mode)}`);
    logger.warn(
      `Telegram: ${unreadable.length} chat override(s) store a channel mode this build ` +
        `cannot read (${listed.join(', ')}). Those chats are neither replied to nor ` +
        'recorded — fix the mode in the override file, or upgrade to a build that knows it.',
    );
  }

  /**
   * Warn when this bot watches a chat it cannot actually hear.
   *
   * Telegram bots are created with BotFather's Group Privacy ON, and a bot in
   * privacy mode is delivered only the group messages that mention it, reply
   * to it, or are commands. An `observe` chat under that setting records
   * nothing, forever, with no error anywhere — the transcript just stays
   * empty, which reads as a bug in Ethos rather than a setting in BotFather.
   *
   * `getMe` answers it outright: `can_read_all_group_messages` is documented
   * as "True, if privacy mode is disabled for the bot", so this fires on the
   * bot's real setting rather than on the mere presence of observe config. A
   * warning that also fired on correctly configured bots would teach
   * operators to scroll past it. For the same reason only an explicit `false`
   * warns: an absent field is not evidence of privacy mode.
   *
   * Reads {@link me}, which `start()` resolved — this check spends no API call
   * of its own. Best-effort: a `getMe` that failed leaves `me` undefined and
   * this check silent, and a bad token is the polling loop's problem to
   * report, not this check's.
   */
  private warnIfPrivacyModeHidesObserved(): void {
    const logger = this.logger;
    if (!logger) return;

    const observed =
      (this.config.defaultChannelMode ?? DEFAULT_CHANNEL_MODE) === 'observe' ||
      (this.channelOverrides?.entries().some(([, entry]) => entry.mode === 'observe') ?? false);
    if (!observed) return;

    const me = this.me;
    if (me?.can_read_all_group_messages !== false) return;

    logger.warn(
      `Telegram privacy mode is ON for @${me.username} — chats set to observe will record ` +
        'nothing. Disable it in BotFather (/setprivacy → select the bot → Disable), then ' +
        'remove and re-add the bot to each observed group.',
    );
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async start(): Promise<void> {
    // --- Bot identity from Telegram (best-effort, once per adapter) ---
    // One `getMe` for the adapter's life, with two readers: the observe-mode
    // privacy warning below, and `senderHandle`, which is how an outbox
    // approval card names the account that will actually post. A transient
    // failure here is not fatal — start continues and the card falls back to
    // the botKey. A refused token is: no later call can succeed, so start
    // fails with a `permanent` error the gateway does not retry.
    this.me = await this.bot.api.getMe().catch((err: unknown) => {
      if (isRejectedTelegramToken(err)) throw telegramTokenRejected(err);
      return undefined;
    });

    // --- Bot identity from personality (best-effort) ---
    if (this.identity) {
      const id = this.identity;
      await this.bot.api.setMyName(truncateWithEllipsis(id.name, 64)).catch(() => {});
      await this.bot.api
        .setMyShortDescription(truncateWithEllipsis(id.shortDescription, 120))
        .catch(() => {});
      await this.bot.api
        .setMyDescription(truncateWithEllipsis(id.description, 512))
        .catch(() => {});
    }

    // --- Commands menu (best-effort) ---
    await this.bot.api.setMyCommands(telegramMenuCommands()).catch(() => {});

    // --- Load persistence stores (Gap 4) ---
    await this.channelOverrides?.load();
    await this.threadState?.load();
    await this.cardActions.load();

    // --- Observe-mode prerequisite (R11) --- after the override store loads,
    // because a per-chat `observe` override is one of the two things that make
    // the warning apply. Reads the identity resolved at the top of `start()`;
    // it makes no API call of its own.
    this.warnIfPrivacyModeHidesObserved();
    this.warnIfOverridesUnreadable();

    if (!this.handlersRegistered) {
      this.handlersRegistered = true;
      this.registerHandlers();
    }

    // --- Start: webhook or long-polling (Gap 6) ---
    if (this.config.useWebhook && !this.config.webhookUrl) {
      throw new Error('TelegramAdapter: useWebhook requires webhookUrl to be set');
    }
    if (this.config.useWebhook && !this.config.webhookSecretToken) {
      throw new Error(
        'TelegramAdapter: useWebhook requires webhookSecretToken for request verification',
      );
    }
    if (this.config.useWebhook && this.config.webhookUrl) {
      await this.bot.api
        .setWebhook(this.config.webhookUrl, {
          secret_token: this.config.webhookSecretToken,
        })
        .catch((err: unknown) => {
          throw isRejectedTelegramToken(err) ? telegramTokenRejected(err) : err;
        });
      this.webhookCb = grammy().webhookCallback(this.bot, 'http', {
        secretToken: this.config.webhookSecretToken,
      });
    } else {
      // Non-blocking: bot.start() runs the polling loop in the background.
      // grammy's start() rejects on init failure (e.g. invalid token -> getMe 404)
      // and on terminal polling errors. Without a .catch() the rejection becomes
      // an unhandled promise rejection, which Node 24 treats as fatal — killing
      // the whole gateway and any other adapters running with it. Attach a
      // handler so a bad Telegram token degrades to a logged warning instead.
      this.bot.start({ drop_pending_updates: this.dropPendingUpdates }).catch((err) => {
        const detail = err instanceof Error ? err.message : String(err);
        this.logger?.error(`[telegram] bot polling stopped: ${detail}`);
      });
    }
  }

  /**
   * The grammY update handlers. Registered ONCE per instance (V2-RT-1): the
   * gateway's adapter-start retry (`retryAdapterStart`,
   * apps/ethos/src/commands/gateway-adapters.ts) calls `start()` again on this same
   * instance after a transient `setWebhook` failure. None of these handlers
   * calls `next()`, so a duplicate would never run today, but a second copy
   * of every handler on each retry is one `next()` away from dispatching each
   * update twice. Pinned by `__tests__/start-permanent-error.test.ts`
   * ('registers each update handler once across a retried start').
   */
  private registerHandlers(): void {
    // Async on purpose (UBP-016): grammY awaits this handler before it acks
    // the update (poll mode advances the offset, webhook mode answers the
    // request), so a media message reaches `messageHandler` — the gateway's
    // `acceptInbound`, which spools it synchronously — before the ack, not
    // after a background download a restart could lose.
    this.bot.on('message', async (ctx) => {
      if (!this.messageHandler) return;

      const rawMsg = ctx.message as unknown as Record<string, unknown>;
      const media = extractMedia(rawMsg);
      const caption = (ctx.message.text ?? ctx.message.caption ?? '') as string;
      const hasMedia = media.length > 0;

      // A message with neither text nor media is unprocessable.
      if (!caption && !hasMedia) return;

      // For captionless media messages, use a type-appropriate placeholder.
      const text = caption || (hasMedia ? MEDIA_PLACEHOLDER[media[0].type] : '');

      const chatId = ctx.chat.id;
      const messageId = ctx.message.message_id;

      // --- Forum-mode topic isolation (3.2) ---
      const rawThreadId =
        typeof rawMsg.message_thread_id === 'number' ? rawMsg.message_thread_id : undefined;
      // General topic (id 1) is treated as no thread for backward compat.
      const threadId =
        rawThreadId !== undefined && rawThreadId !== 1 ? String(rawThreadId) : undefined;

      // --- Channel-mode gating (Gap 5) ---
      const isDm = ctx.chat.type === 'private';
      const chatIdStr = String(chatId);
      const presence = this.presence?.(chatIdStr, threadId);
      const atMention = mentionsBot(rawMsg, ctx.me.username);
      const nameOnly = !atMention && this.mentionsByName(isDm, text, presence?.name);
      const isGroupMention = atMention || nameOnly;
      const decision = this.channelDecision({ chatIdStr, isDm, isGroupMention, threadId, text });

      // Only a message that is neither answered nor recorded is dropped here.
      if (!decision.shouldRecord) return;
      const recordOnly = !decision.shouldReply;

      // --- Reaction on receipt (best-effort, non-blocking) ---
      // Skipped for an observed message: a 👀 landing on every message in a
      // chat the operator told the agent to be silent in is the bot
      // answering — visibly, to everyone in the room. Silent means silent (R11).
      // Nor for a message that reaches the bot ONLY because it names the
      // personality (`mentionByName`): the channel filter may still drop it (a
      // non-allowlisted member), and nothing would clear a reaction on a
      // message that is never answered. It reacts exactly when the message
      // would have been answered without the name match.
      const reacts =
        !recordOnly &&
        (!nameOnly ||
          this.channelDecision({ chatIdStr, isDm, isGroupMention: false, threadId, text })
            .shouldReply);
      if (reacts) {
        this.reactOnReceipt(chatId, messageId, presence?.emoji);
        this.trackPendingReaction(pendingReactionKey(chatIdStr, threadId), messageId);
      }

      // --- Build initial message (attachments filled async below) ---
      const sentAt = resolveSentAt(ctx.message.date);
      const msg: InboundMessage = {
        platform: 'telegram',
        botKey: this.botKey,
        chatId: chatIdStr,
        userId: ctx.from ? String(ctx.from.id) : undefined,
        username: ctx.from?.username,
        text,
        isDm,
        isGroupMention,
        messageId: String(messageId),
        threadId,
        replyToId: ctx.message.reply_to_message
          ? String(ctx.message.reply_to_message.message_id)
          : undefined,
        replyToUserId: ctx.message.reply_to_message?.from
          ? String(ctx.message.reply_to_message.from.id)
          : undefined,
        // Recorded, not answered. The gateway reads this flag, writes the
        // transcript row and returns before the channel filter ever runs.
        recordOnly,
        ...this.modeStamp(decision),
        // Telegram's own send time, in seconds. Not a clock reading here: a
        // message delayed in transit still orders by when it was sent. Omitted
        // rather than stamped non-finite when Telegram sends no usable `date`.
        ...(sentAt !== undefined ? { sentAt } : {}),
        raw: ctx,
      };

      // No download for a recorded-only message: the gateway's transcript row
      // is TEXT, so the bytes would be fetched and cached only to be thrown
      // away — and a third party's media would sit in the attachment cache
      // under a lifetime the transcript's retention never touches. `text` is
      // already the caption (or the media placeholder) and is unaffected.
      if (!hasMedia || recordOnly) {
        this.messageHandler(msg);
        return;
      }

      // Media download — best-effort, awaited so the ack waits for it (see
      // above). A failed download, or a throw from the attachment cache,
      // forwards the message without attachments so the agent still sees the
      // caption. Pinned by `__tests__/inbound-mention-media.test.ts`.
      const enriched = await this.downloadAndAttachOrPlain(msg, media);
      this.messageHandler?.(enriched);
    });

    // --- edited_message handler (3.3) ---
    this.bot.on('edited_message', (ctx) => {
      if (!this.messageHandler) return;

      const rawMsg = ctx.editedMessage as unknown as Record<string, unknown>;
      const caption = (rawMsg.text ?? rawMsg.caption ?? '') as string;
      const media = extractMedia(rawMsg);
      const hasMedia = media.length > 0;

      if (!caption && !hasMedia) return;

      const text = caption || (hasMedia ? MEDIA_PLACEHOLDER[media[0].type] : '');

      const date = typeof rawMsg.date === 'number' ? rawMsg.date : 0;
      const editDate = typeof rawMsg.edit_date === 'number' ? rawMsg.edit_date : 0;
      const ageMs = (editDate - date) * 1000;

      // Reject edits outside the configured window.
      if (ageMs > this.editWindowMs) return;

      const chatId = ctx.chat.id;
      const messageId = typeof rawMsg.message_id === 'number' ? rawMsg.message_id : 0;

      // Forum-mode thread isolation
      const rawThreadId =
        typeof rawMsg.message_thread_id === 'number' ? rawMsg.message_thread_id : undefined;
      const threadId =
        rawThreadId !== undefined && rawThreadId !== 1 ? String(rawThreadId) : undefined;

      // --- Channel-mode gating ---
      // An edit is a message arriving in the same chat under the same mode, so
      // it takes the same decision. Ungated, an edit in an `observe` chat was
      // delivered answerable and the bot replied in a chat it was configured
      // only to watch (R11), and the transcript's upsert-on-edit had no mode
      // to stamp (R8). `isGroupMention` is computed rather than assumed false:
      // in `mention_only` a false would drop an edit that mentions the bot.
      const isDm = ctx.chat.type === 'private';
      const chatIdStr = String(chatId);
      const isGroupMention =
        mentionsBot(rawMsg, ctx.me.username) ||
        this.mentionsByName(isDm, text, this.presence?.(chatIdStr, threadId)?.name);
      const decision = this.channelDecision({ chatIdStr, isDm, isGroupMention, threadId, text });
      if (!decision.shouldRecord) return;
      const recordOnly = !decision.shouldReply;

      // Telegram keeps the original send time on an edited message; using it
      // rather than `edit_date` keeps the row where it was in the transcript
      // when the store upserts on (lane, message_id).
      const sentAt = resolveSentAt(rawMsg.date);

      const msg: InboundMessage = {
        platform: 'telegram',
        botKey: this.botKey,
        chatId: chatIdStr,
        userId: ctx.from ? String(ctx.from.id) : undefined,
        username: ctx.from?.username,
        text,
        isEdit: true,
        isDm,
        isGroupMention,
        messageId: String(messageId),
        threadId,
        replyToId: rawMsg.reply_to_message
          ? String((rawMsg.reply_to_message as Record<string, unknown>).message_id)
          : undefined,
        recordOnly,
        ...this.modeStamp(decision),
        ...(sentAt !== undefined ? { sentAt } : {}),
        raw: ctx,
      };

      // Anti-thrashing: debounce rapid edits for the same messageId (200ms).
      const debounceKey = `${chatId}:${messageId}`;
      const existing = this.editDebounce.get(debounceKey);
      if (existing) clearTimeout(existing);

      this.editDebounce.set(
        debounceKey,
        setTimeout(() => {
          this.editDebounce.delete(debounceKey);
          if (!hasMedia || recordOnly) {
            this.messageHandler?.(msg);
            return;
          }
          void this.downloadAndAttachOrPlain(msg, media).then((enriched) => {
            this.messageHandler?.(enriched);
          });
        }, 200),
      );
    });

    // Inline-keyboard taps arrive as `callback_query` updates — a separate
    // channel from `message`. Route by callback_data prefix:
    //   clr:*         → clarify surface (via callbackQueryHandler)
    //   approve:*     → approval handler
    //   deny:*        → approval handler
    //   obx:*         → outbox handler
    //   rca:*         → live-card tap (settle, edit in place, user turn)
    //   (other)       → clarify surface (backward compat)
    this.bot.on('callback_query:data', (ctx) => {
      const cq = ctx.callbackQuery;
      const messageId = cq.message?.message_id;
      const chatId = cq.message?.chat?.id;
      if (messageId === undefined || chatId === undefined) return;

      const data = cq.data;
      const event: CallbackQueryEvent = {
        queryId: cq.id,
        data,
        chatId: String(chatId),
        messageId: String(messageId),
        userId: cq.from ? String(cq.from.id) : undefined,
        username: cq.from?.username,
        answer: async (text) => {
          await ctx.answerCallbackQuery(text ? { text } : undefined).catch(() => {});
        },
      };

      // Route approval callbacks to the approval handler.
      if (data.startsWith('approve:') || data.startsWith('deny:')) {
        if (this.approvalDecisionHandler) {
          const isApprove = data.startsWith('approve:');
          const approvalId = data.slice(isApprove ? 8 : 5);
          if (approvalId) {
            const decision: 'allow' | 'deny' = isApprove ? 'allow' : 'deny';
            if (event.userId !== undefined) {
              this.approvalDeciders.delete(event.userId);
              this.approvalDeciders.set(event.userId, {
                username: cq.from?.username,
                firstName: cq.from?.first_name,
              });
              if (this.approvalDeciders.size > APPROVAL_DECIDER_CAP) {
                const oldest = this.approvalDeciders.keys().next().value;
                if (oldest !== undefined) this.approvalDeciders.delete(oldest);
              }
            }
            const decisionEvent: ApprovalDecisionEvent = {
              approvalId,
              decision,
              // The numeric id, the same value `InboundMessage.userId` carries:
              // `ApprovalCoordinator.settle` (apps/ethos) compares it to the
              // bound requester/owner and drops any other decider, so a
              // @username here left every approval hanging to its timeout.
              decidedBy: event.userId ?? 'unknown',
              channelId: event.chatId,
              messageTs: event.messageId,
            };
            void Promise.resolve()
              .then(() => this.approvalDecisionHandler?.(decisionEvent))
              .then(() => event.answer())
              .catch(() => event.answer());
          } else {
            void event.answer();
          }
        } else {
          void event.answer('No approval handler registered.');
        }
        return;
      }

      // `recommend_actions` buttons: the tap is a user message (plan telegram-live-cards D9).
      if (data.startsWith(`${CARD_ACTION_PREFIX}:`)) {
        void this.handleCardTap(event, cq.message?.chat?.type === 'private').catch((err) => {
          // handleCardTap answers its own failures; this is the last line if even that threw.
          this.logger?.warn(
            `[telegram] card tap failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
        return;
      }

      // Route outbox-card taps to the outbox handler. Parsing is the whole of
      // the adapter's job here: the owner check and the revision check live in
      // the outbox wiring, which is the side that has the store.
      if (data.startsWith('obx:')) {
        const parsed = parseOutboxCallback(data);
        if (!parsed) {
          void event.answer('Unrecognised button.');
          return;
        }
        const handler = this.outboxDecisionHandler;
        if (!handler) {
          void event.answer('No outbox handler registered.');
          return;
        }
        let answered = false;
        const decisionEvent: OutboxDecisionEvent = {
          itemId: parsed.itemId,
          revision: parsed.revision,
          decision: parsed.decision,
          userId: event.userId,
          username: event.username,
          chatId: event.chatId,
          messageId: event.messageId,
          answer: async (text) => {
            answered = true;
            await event.answer(text);
          },
        };
        void (async () => {
          try {
            await handler(decisionEvent);
          } catch {
            // A failing handler must not leave the spinner turning.
          }
          if (!answered) await event.answer();
        })();
        return;
      }

      // Initiative digest / brief buttons. Parsing is the adapter's whole job: the owner check
      // and the decision live in the app's initiative wiring (`parseInitiativeAction`).
      if (data.startsWith(`${INITIATIVE_ACTION_PREFIX}:`)) {
        const parsed = parseInitiativeAction(data);
        const handler = this.initiativeActionHandler;
        if (!parsed || !handler) {
          void event.answer(parsed ? 'No initiative handler registered.' : 'Unrecognised button.');
          return;
        }
        let answered = false;
        const actionEvent: InitiativeActionEvent = {
          verb: parsed.verb,
          target: parsed.target,
          userId: event.userId,
          chatId: event.chatId,
          messageId: event.messageId,
          answer: async (text) => {
            answered = true;
            await event.answer(text);
          },
          reply: async (text) => {
            try {
              await this.bot.api.sendMessage(Number(event.chatId), text);
              return true;
            } catch {
              return false;
            }
          },
        };
        void (async () => {
          try {
            await handler(actionEvent);
          } catch {
            // A failing handler must not leave the spinner turning.
          }
          if (!answered) await event.answer();
        })();
        return;
      }

      // Everything else → clarify surface.
      if (this.callbackQueryHandler) {
        this.callbackQueryHandler(event);
      }
    });
  }

  async stop(): Promise<void> {
    if (this.config.useWebhook) {
      await this.bot.api.deleteWebhook().catch(() => {});
    } else {
      await this.bot.stop();
    }
  }

  /**
   * Webhook callback for external HTTP server wiring (Gap 6).
   * Returns a plain `node:http` request handler when webhook mode is enabled,
   * `undefined` when polling. grammy's `'http'` adapter reads the raw request
   * body itself and answers the response, so the host must mount it without
   * pre-parsing the body:
   * ```ts
   * createServer((req, res) => { void adapter.webhook?.(req, res); });
   * ```
   */
  get webhook(): ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined {
    return this.webhookCb;
  }

  onMessage(handler: (message: InboundMessage) => void): void {
    this.messageHandler = handler;
  }

  /**
   * Register a handler for inline-keyboard taps (callback queries). Used by
   * the Telegram clarify surface to receive button clicks; not part of the
   * cross-platform `PlatformAdapter` contract.
   */
  onCallbackQuery(handler: (event: CallbackQueryEvent) => void): void {
    this.callbackQueryHandler = handler;
  }

  // ---------------------------------------------------------------------------
  // Media download helper
  // ---------------------------------------------------------------------------

  /**
   * {@link downloadAndAttach}, but never rejects: any throw (the attachment
   * cache's `write`, most likely) is logged and the message is forwarded as it
   * arrived — caption or media placeholder, no attachments — rather than lost
   * to an unhandled rejection.
   */
  private async downloadAndAttachOrPlain(
    msg: InboundMessage,
    media: MediaDescriptor[],
  ): Promise<InboundMessage> {
    try {
      return await this.downloadAndAttach(msg, media);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.logger?.warn(`[telegram] media attach failed, forwarding without it: ${detail}`);
      return msg;
    }
  }

  /**
   * Download media descriptors and attach them to the message. Best-effort:
   * files that exceed the size cap get a text note appended; files that fail
   * to download are silently skipped. Returns the enriched message.
   */
  private async downloadAndAttach(
    msg: InboundMessage,
    media: MediaDescriptor[],
  ): Promise<InboundMessage> {
    const attachments: Attachment[] = [];
    let textSuffix = '';
    const sessionKey = `telegram:${this.botKey}:${msg.chatId}`;
    const limitMb = Math.round(this.maxInboundMediaBytes / (1024 * 1024));
    const tooLargeNote = `\n(File too large — ${limitMb} MB limit)`;

    for (let i = 0; i < media.length; i++) {
      const m = media[i];
      // Early size check from the descriptor (before getFile round-trip)
      if (m.fileSize !== undefined && m.fileSize > this.maxInboundMediaBytes) {
        textSuffix += tooLargeNote;
        continue;
      }

      const result = await downloadTelegramFile(
        this.bot.api,
        this.bot.token,
        m,
        this.maxInboundMediaBytes,
      );

      if (result === null) {
        // getFile told us it's too large, or network failure
        if (m.fileSize !== undefined && m.fileSize > this.maxInboundMediaBytes) {
          textSuffix += tooLargeNote;
        }
        continue;
      }

      const filename = m.filename ?? `att-${i}.jpg`;
      const bytes = new Uint8Array(result.data);
      const url = await this.cache.write(bytes, {
        sessionKey,
        messageId: String(msg.messageId),
        filename,
        mime: m.mimeType,
      });

      attachments.push({
        type: m.type,
        ref: `att-${i}`,
        url,
        mimeType: m.mimeType,
        filename: m.filename,
        sizeBytes: result.fileSize,
      });
    }

    const enrichedText = textSuffix ? `${msg.text}${textSuffix}` : msg.text;
    return {
      ...msg,
      text: enrichedText,
      attachments: attachments.length > 0 ? attachments : undefined,
    };
  }

  // ---------------------------------------------------------------------------
  // Sending
  // ---------------------------------------------------------------------------

  async send(chatId: string, message: OutboundMessage): Promise<DeliveryResult> {
    // W3.2 — outbound media. When the gateway attaches native media
    // (OutboundMessage.attachments), deliver it as photos/documents.
    if (message.attachments && message.attachments.length > 0) {
      return this.sendWithAttachments(chatId, message);
    }
    const useHtml = this.parseMode === 'html';
    const chunks = chunkText(message.text, this.maxMessageLength);
    const totalChunks = chunks.length;
    const ids: string[] = [];
    const threadOpt = message.threadId ? { message_thread_id: Number(message.threadId) } : {};

    for (let i = 0; i < chunks.length; i++) {
      const raw = chunks[i];
      const body = useHtml ? markdownToTelegramHtml(raw) : raw;
      const parseOpt = useHtml ? ('HTML' as const) : undefined;

      const baseOpts = {
        ...(parseOpt ? { parse_mode: parseOpt } : {}),
        ...threadOpt,
      };
      const replyOpts = message.replyToId
        ? { ...baseOpts, reply_parameters: { message_id: Number(message.replyToId) } }
        : baseOpts;

      try {
        const sent = await this.bot.api.sendMessage(Number(chatId), body, replyOpts);
        ids.push(String(sent.message_id));
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);

        // --- Gap 8: deleted reply crash fix ---
        // If the message we're replying to was deleted, retry without reply_parameters.
        if (
          message.replyToId &&
          (errMsg.includes('message to be replied not found') ||
            errMsg.includes('replied message not found'))
        ) {
          try {
            const sent = await this.bot.api.sendMessage(Number(chatId), body, baseOpts);
            ids.push(String(sent.message_id));
          } catch (retryErr) {
            if (ids.length > 0) return this.partialSend(ids, totalChunks, retryErr);
            return telegramFailure(retryErr);
          }
        } else if (errMsg.includes('parse')) {
          // HTML/Markdown parse errors — retry as plain text (observable fallback)
          this.logger?.warn(
            `[telegram] HTML parse fallback chunk=${i + 1}/${totalChunks} hash=${chunkHash(raw)}`,
          );
          // A fallback that also fails is a missing chunk, never success:
          // partial when an earlier chunk landed, else a (possibly
          // permanent) failure. Pinned by `__tests__/send-delivery.test.ts`.
          try {
            const sent = await this.bot.api.sendMessage(Number(chatId), raw, threadOpt);
            ids.push(String(sent.message_id));
          } catch (fallbackErr) {
            if (ids.length > 0) return this.partialSend(ids, totalChunks, fallbackErr);
            return telegramFailure(fallbackErr);
          }
        } else {
          if (ids.length > 0) return this.partialSend(ids, totalChunks, err);
          return telegramFailure(err);
        }
      }
    }

    // Clear receipt reaction now that the reply has landed.
    const trackedMsgId = this.takePendingReaction(
      pendingReactionKey(chatId, message.threadId),
      message.replyToId,
    );
    if (trackedMsgId !== undefined) {
      this.bot.api.setMessageReaction(Number(chatId), trackedMsgId, []).catch(() => {});
    }

    // --- Track thread state for thread_follow mode (Gap 4) ---
    if (message.threadId && this.threadState) {
      void this.threadState.recordPost(chatId, message.threadId);
    }

    this.rememberChunkIds(ids);
    return { ok: true, messageId: ids[0] };
  }

  /**
   * Send one or more attachments natively (W3.2). The text, when short enough
   * for a Telegram caption (≤1024 chars), rides on the first attachment;
   * otherwise it is posted as a leading message so no content is lost. Images
   * go via `sendPhoto`, everything else via `sendDocument`.
   */
  private async sendWithAttachments(
    chatId: string,
    message: OutboundMessage,
  ): Promise<DeliveryResult> {
    const atts = message.attachments ?? [];
    const threadOpt = message.threadId ? { message_thread_id: Number(message.threadId) } : {};
    const caption = message.text?.trim() ?? '';
    const captionFitsFirst = caption.length > 0 && caption.length <= 1024;
    const ids: string[] = [];

    try {
      if (caption.length > 0 && !captionFitsFirst) {
        // Too long for a caption — post the text first as its own message.
        const lead = await this.send(chatId, {
          text: caption,
          ...(message.threadId ? { threadId: message.threadId } : {}),
        });
        if (lead.ok && lead.messageId) ids.push(lead.messageId);
      }

      for (let i = 0; i < atts.length; i++) {
        const att = atts[i];
        if (!att) continue;
        const input = toTelegramInputFile(att);
        const cap = i === 0 && captionFitsFirst ? caption : undefined;
        const opts = { ...threadOpt, ...(cap ? { caption: cap } : {}) };
        const sent =
          att.type === 'image'
            ? await this.bot.api.sendPhoto(Number(chatId), input, opts)
            : await this.bot.api.sendDocument(Number(chatId), input, opts);
        ids.push(String(sent.message_id));
      }
      return { ok: true, messageId: ids[0] };
    } catch (err) {
      const leadPart = caption.length > 0 && !captionFitsFirst ? 1 : 0;
      if (ids.length > 0) return telegramPartial(ids, atts.length + leadPart, err);
      return telegramFailure(err);
    }
  }

  /** {@link telegramPartial}, remembering the ids that did land. */
  private partialSend(ids: string[], total: number, err: unknown): DeliveryResult {
    this.rememberChunkIds(ids);
    return telegramPartial(ids, total, err);
  }

  /**
   * The declared voice sink. Ogg/Opus goes through `sendVoice` (voice bubble);
   * every other declared format goes through `sendAudio` (playable audio card).
   * Neither path may throw — `{ok:true}` is the delivery ledger's only proof of
   * delivery, so a platform failure must surface as `{ok:false}`.
   */
  async sendVoiceNote(
    chatId: string,
    audio: Uint8Array,
    opts: SendVoiceNoteOptions,
  ): Promise<DeliveryResult> {
    const sendOpts = {
      ...(opts.caption ? { caption: opts.caption } : {}),
      ...(opts.threadId ? { message_thread_id: Number(opts.threadId) } : {}),
    };
    const { InputFile } = grammy();
    const input = new InputFile(audio, opts.filename);
    try {
      const sent =
        opts.format === 'opus' || opts.format === 'ogg'
          ? await this.bot.api.sendVoice(Number(chatId), input, sendOpts)
          : await this.bot.api.sendAudio(Number(chatId), input, sendOpts);
      return { ok: true, messageId: String(sent.message_id) };
    } catch (err) {
      return telegramFailure(err);
    }
  }

  /**
   * Send playable audio that is NOT a voice note. This used to call
   * `sendDocument`, which is why TTS replies arrived as a downloadable file
   * instead of an audio player — that was the document-arrival bug.
   *
   * `opts.mimeType` is accepted but has no Bot API parameter to ride on:
   * `sendAudio` takes no mimetype and grammy's `InputFile` takes only bytes and
   * a filename, so Telegram infers the type from the filename extension. The
   * caller therefore supplies an extension that matches the mime type.
   */
  async sendAudio(
    chatId: string,
    audio: Uint8Array,
    filename: string,
    opts?: { threadId?: string; caption?: string; mimeType?: string },
  ): Promise<DeliveryResult> {
    try {
      const { InputFile } = grammy();
      const sent = await this.bot.api.sendAudio(Number(chatId), new InputFile(audio, filename), {
        ...(opts?.caption ? { caption: opts.caption } : {}),
        ...(opts?.threadId ? { message_thread_id: Number(opts.threadId) } : {}),
      });
      return { ok: true, messageId: String(sent.message_id) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** `opts.threadId` puts the indicator in that forum topic, not General (UBP-017). */
  async sendTyping(chatId: string, opts?: { threadId?: string }): Promise<void> {
    const threadOpt = opts?.threadId ? { message_thread_id: Number(opts.threadId) } : {};
    await this.bot.api.sendChatAction(Number(chatId), 'typing', threadOpt).catch(() => {});
  }

  /**
   * Edits address a message by id alone, so `opts.threadId` matters only for
   * the overflow chunks a longer re-flow appends: they land in the same topic
   * as the message they continue (UBP-017).
   */
  async editMessage(
    chatId: string,
    messageId: string,
    text: string,
    opts?: { final?: boolean; threadId?: string },
  ): Promise<DeliveryResult> {
    const useHtml = this.parseMode === 'html';
    const threadOpt = opts?.threadId ? { message_thread_id: Number(opts.threadId) } : {};
    try {
      const newChunks = chunkText(text, this.maxMessageLength);
      const existingIds = this.chunkMap.get(messageId) ?? [messageId];

      const updatedIds = await reflowChunks(newChunks, existingIds, {
        edit: async (id, chunk) => {
          const body = useHtml ? markdownToTelegramHtml(chunk) : chunk;
          try {
            await this.bot.api.editMessageText(Number(chatId), Number(id), body, {
              ...(useHtml ? { parse_mode: 'HTML' as const } : {}),
            });
          } catch (err) {
            // D14: already on screen is success, not a failed delivery.
            if (!isNotModifiedTelegramError(err)) throw err;
          }
          return id;
        },
        append: async (chunk) => {
          const body = useHtml ? markdownToTelegramHtml(chunk) : chunk;
          const sent = await this.bot.api.sendMessage(Number(chatId), body, {
            ...(useHtml ? { parse_mode: 'HTML' as const } : {}),
            ...threadOpt,
          });
          return String(sent.message_id);
        },
        deleteId: async (id) => {
          await this.bot.api.deleteMessage(Number(chatId), Number(id));
        },
      });

      this.chunkMap.delete(messageId);
      this.rememberChunkIds(updatedIds);
      return { ok: true, messageId: updatedIds[0] };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private rememberChunkIds(ids: string[]): void {
    if (ids.length === 0) return;
    const primary = ids[0];
    while (this.chunkMap.size >= this.chunkMapMaxEntries && !this.chunkMap.has(primary)) {
      const oldestKey = this.chunkMap.keys().next().value;
      if (oldestKey === undefined) break;
      this.chunkMap.delete(oldestKey);
    }
    this.chunkMap.set(primary, ids);
  }

  async health(): Promise<{ ok: boolean; latencyMs?: number }> {
    const start = Date.now();
    try {
      await this.bot.api.getMe();
      return { ok: true, latencyMs: Date.now() - start };
    } catch {
      return { ok: false };
    }
  }

  // ---------------------------------------------------------------------------
  // Clarify interactive sends — used by the Telegram clarify surface. Not on
  // the cross-platform `PlatformAdapter` contract; the surface treats the
  // adapter structurally.
  // ---------------------------------------------------------------------------

  /**
   * Send a message with an inline keyboard. `rows` is row-major: each inner
   * array is one row of buttons. Returns the message id so the surface can
   * later edit it in place to the resolved state.
   */
  async sendInlineKeyboard(
    chatId: string,
    text: string,
    rows: InlineButton[][],
  ): Promise<DeliveryResult> {
    try {
      const { InlineKeyboard } = grammy();
      const kb = new InlineKeyboard();
      for (let r = 0; r < rows.length; r++) {
        const row = rows[r];
        if (!row) continue;
        for (const btn of row) kb.text(btn.label, btn.data);
        if (r < rows.length - 1) kb.row();
      }
      const sent = await this.bot.api.sendMessage(Number(chatId), text, {
        reply_markup: kb,
      });
      return { ok: true, messageId: String(sent.message_id) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * The owner digest as inline-keyboard cards (`init:` buttons), called by `Gateway.notifyTracked`
   * (extensions/gateway/src/initiative-card.ts) inside the delivery ledger's send. Any failure to
   * build the card sends `fallback.text` through {@link send}; once one card has landed a later
   * failure is reported partial-delivered, like a chunked reply.
   */
  async sendInitiativeDigest(
    chatId: string,
    digest: InitiativeDigest,
    fallback: { text: string; threadId?: string },
  ): Promise<DeliveryResult> {
    let pieces: ReturnType<typeof digestPieces> = null;
    try {
      pieces = digestPieces(digest, this.maxMessageLength);
    } catch (err) {
      this.logger?.warn(
        `[telegram] initiative card build failed, sending text: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!pieces) return this.send(chatId, fallback);
    const threadOpt = fallback.threadId ? { message_thread_id: Number(fallback.threadId) } : {};
    const ids: string[] = [];
    for (const piece of pieces) {
      try {
        const { InlineKeyboard } = grammy();
        const kb = new InlineKeyboard();
        piece.rows.forEach((row, r) => {
          for (const btn of row) kb.text(btn.label, btn.data);
          if (r < piece.rows.length - 1) kb.row();
        });
        const sent = await this.bot.api.sendMessage(Number(chatId), piece.text, {
          ...(piece.rows.length > 0 ? { reply_markup: kb } : {}),
          ...threadOpt,
        });
        ids.push(String(sent.message_id));
      } catch (err) {
        return ids.length > 0 ? telegramPartial(ids, pieces.length, err) : telegramFailure(err);
      }
    }
    return { ok: true, messageId: ids[0] };
  }

  /**
   * Send a force-reply prompt. Telegram clients auto-open the user's keyboard
   * with a "Replying to..." indicator; the inbound reply's `replyToId` is the
   * id returned here, which the surface uses to correlate.
   */
  async sendForceReply(chatId: string, text: string): Promise<DeliveryResult> {
    try {
      const sent = await this.bot.api.sendMessage(Number(chatId), text, {
        reply_markup: { force_reply: true, selective: true },
      });
      return { ok: true, messageId: String(sent.message_id) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Edit a previously-sent prompt to a plain-text resolved state, stripping
   * any inline keyboard. Used when a clarify is answered, times out, or is
   * cancelled — the buttons go away and the message reads e.g.
   * "Which database? → postgres".
   */
  async editToPlainText(chatId: string, messageId: string, text: string): Promise<DeliveryResult> {
    try {
      await this.bot.api.editMessageText(Number(chatId), Number(messageId), text, {
        reply_markup: { inline_keyboard: [] },
      });
      return { ok: true, messageId };
    } catch (err) {
      // D14: the settled text is already on screen.
      if (isNotModifiedTelegramError(err)) return { ok: true, messageId };
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // ---------------------------------------------------------------------------
  // Tool-approval cards (ApprovalCapableAdapter)
  //
  // Mirrors the Slack adapter's approval surface. The gateway's approval
  // coordinator drives these methods: post a card when a dangerous tool call
  // is gated, update it in place once the user decides. The adapter never
  // imports the gateway — the coordinator hands it a plain chatId/threadId.
  // ---------------------------------------------------------------------------

  /** Post the pending approval card with Approve/Deny inline buttons.
   *  Returns the message id (as `messageTs` for interface compat with Slack). */
  async postApprovalCard(input: {
    chatId: string;
    threadId?: string;
    approvalId: string;
    toolName: string;
    reason: string | null;
    args: unknown;
  }): Promise<{ messageTs: string } | { error: string }> {
    const text = formatApprovalCardText(input.toolName, input.reason, input.args);

    const rows: InlineButton[][] = [
      [
        { label: '✅ Approve', data: `approve:${input.approvalId}` },
        { label: '❌ Deny', data: `deny:${input.approvalId}` },
      ],
    ];
    const threadOpt = input.threadId ? { message_thread_id: Number(input.threadId) } : {};

    try {
      const { InlineKeyboard } = grammy();
      const kb = new InlineKeyboard();
      for (const btn of rows[0]) kb.text(btn.label, btn.data);
      const sent = await this.bot.api.sendMessage(Number(input.chatId), text, {
        reply_markup: kb,
        ...threadOpt,
      });
      return { messageTs: String(sent.message_id) };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Replace a posted approval card with its resolved state — removes the
   *  buttons so the card can't be clicked twice. */
  async updateApprovalCard(input: {
    chatId: string;
    messageTs: string;
    toolName: string;
    decision: 'allow' | 'deny';
    decidedBy: string;
  }): Promise<DeliveryResult> {
    const verb = input.decision === 'allow' ? 'Approved' : 'Denied';
    const prefix = `Tool: ${input.toolName} — ${verb} by `;
    // A non-numeric decider (the coordinator's system/timeout decider) is
    // rendered as before. A numeric one is a Telegram user id — the value S9
    // made `decidedBy` — and is shown by the name the clicker carried.
    if (!/^\d+$/.test(input.decidedBy)) {
      return this.editToPlainText(input.chatId, input.messageTs, `${prefix}@${input.decidedBy}`);
    }
    const who = this.approvalDeciders.get(input.decidedBy);
    if (who?.username) {
      return this.editToPlainText(input.chatId, input.messageTs, `${prefix}@${who.username}`);
    }
    // No @username to autolink: link the name (or the bare id) to the user so
    // the card still names a tappable person. Offsets are UTF-16 code units,
    // which is what JS string lengths count.
    const label = who?.firstName || `user ${input.decidedBy}`;
    try {
      await this.bot.api.editMessageText(
        Number(input.chatId),
        Number(input.messageTs),
        `${prefix}${label}`,
        {
          reply_markup: { inline_keyboard: [] },
          entities: [
            {
              type: 'text_link',
              offset: prefix.length,
              length: label.length,
              url: `tg://user?id=${input.decidedBy}`,
            },
          ],
        },
      );
      return { ok: true, messageId: input.messageTs };
    } catch (err) {
      // D14: the decision text is already on screen.
      if (isNotModifiedTelegramError(err)) return { ok: true, messageId: input.messageTs };
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Register the approval-card button-click handler. The coordinator wires
   *  this to its approve() / deny() calls. */
  onApprovalDecision(handler: (event: ApprovalDecisionEvent) => void): void {
    this.approvalDecisionHandler = handler;
  }

  // ---------------------------------------------------------------------------
  // Outbox approval cards (Part 2, O-T8)
  //
  // The sending bot DMs the operator the publication it wants to send. Three
  // methods and one accessor are the whole adapter surface: post, edit in
  // place, a handler slot the outbox wiring plugs into, and the bot's own
  // handle for the card to name it by.
  // ---------------------------------------------------------------------------

  /**
   * The bot's own `@username`, as the operator sees it in Telegram.
   *
   * The card's whole promise is "THIS account will speak", so naming it with a
   * config key (`botKey`) undercuts the promise the card exists to make.
   * Resolved once at `start()` and cached for the adapter's life — a card is
   * never held up on a network call, and a `getMe` that failed leaves this
   * `undefined` so callers fall back to the botKey.
   */
  get senderHandle(): string | undefined {
    return this.me?.username ? `@${this.me.username}` : undefined;
  }

  /**
   * Post an outbox card to the operator's DM. Returns the message id so the
   * wiring can store `chatId`/`messageId` on the item and edit the card later —
   * including after a restart, since nothing about the card lives in memory.
   *
   * OVER-LENGTH IS A SAFETY RULE, NOT A NICETY. The card is posted only when
   * the whole of it — header, publication text and reviewer verdict — fits in
   * ONE message (`maxMessageLength`). The text is never truncated and never
   * split across messages: nobody should approve text they cannot see, and
   * splitting would put the buttons on a message that does not show what they
   * approve. When it does not fit, the operator gets a notice pointing at the
   * web UI, which can show the whole draft. `kind` says which was posted.
   *
   * Sent without `parse_mode`, so the publication renders byte-for-byte as the
   * agent drafted it rather than as Telegram HTML.
   */
  async postOutboxCard(
    input: OutboxCardInput,
  ): Promise<{ messageId: string; kind: OutboxCardKind } | { error: string }> {
    const body = outboxCardText(input);
    const fits = body.length <= this.maxMessageLength;
    const text = fits ? body : outboxNoticeText(input);
    const rows: InlineButton[][] = fits
      ? [
          [
            { label: '✅ Approve & send', data: `obx:a:${input.itemId}:${input.revision}` },
            { label: '❌ Reject', data: `obx:r:${input.itemId}:${input.revision}` },
          ],
        ]
      : [];
    const threadOpt = input.threadId ? { message_thread_id: Number(input.threadId) } : {};

    try {
      const { InlineKeyboard } = grammy();
      const kb = new InlineKeyboard();
      for (const btn of rows[0] ?? []) kb.text(btn.label, btn.data);
      const sent = await this.bot.api.sendMessage(Number(input.chatId), text, {
        ...(fits ? { reply_markup: kb } : {}),
        ...threadOpt,
      });
      return { messageId: String(sent.message_id), kind: fits ? 'card' : 'notice' };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Edit a posted outbox card to its settled state, dropping the buttons so it
   * cannot be tapped twice. The wiring calls this on approve, send, reject,
   * supersede (an edit made a new revision), expiry, a failed delivery and an
   * unconfirmed one.
   *
   * Pass `card` to keep the header and the draft above the status line — see
   * {@link outboxSettledText} for what happens when the two together no longer
   * fit in one message.
   */
  async updateOutboxCard(input: {
    chatId: string;
    messageId: string;
    status: OutboxCardStatus;
    /** What this card showed, to re-render above the status line. The adapter
     *  stores nothing, so the wiring supplies it from the durable card map.
     *  Omitted — an over-length notice, or a body the wiring no longer has —
     *  leaves the status line alone. */
    card?: OutboxCardBody;
  }): Promise<DeliveryResult> {
    return this.editToPlainText(
      input.chatId,
      input.messageId,
      outboxSettledText(input.status, input.card, this.maxMessageLength),
    );
  }

  // ---------------------------------------------------------------------------
  // Live cards (CardCapableAdapter) — plan telegram-live-cards
  // ---------------------------------------------------------------------------

  /**
   * Draw an `emit_card` card as Telegram HTML. The gateway is the only caller
   * (`Gateway` card hook); a failure here loses the card, never the answer (D4).
   * A `recommend_actions` card also registers its buttons in `CardActionStore`,
   * keyed by the id of the message that carries the keyboard.
   */
  async postCard(input: {
    chatId: string;
    threadId?: string;
    card: unknown;
  }): Promise<DeliveryResult> {
    const parsed = CardEnvelopeSchema.safeParse(input.card);
    if (!parsed.success) return { ok: false, error: 'postCard: not a valid card envelope' };
    const card = parsed.data;
    const token = card.kind === 'recommend_actions' ? this.cardActions.newToken() : undefined;
    const rendered = renderCardForTelegram(card, {
      maxLength: this.maxMessageLength,
      ...(token ? { token } : {}),
    });
    const threadOpt = input.threadId ? { message_thread_id: Number(input.threadId) } : {};
    const ids: string[] = [];
    const failed = (err: unknown): DeliveryResult =>
      ids.length > 0 ? telegramPartial(ids, rendered.chunks.length, err) : telegramFailure(err);
    for (let i = 0; i < rendered.chunks.length; i++) {
      const html = rendered.chunks[i] ?? '';
      const last = i === rendered.chunks.length - 1;
      const markup = last && rendered.keyboard ? this.keyboardMarkup(rendered.keyboard) : undefined;
      const opts = { ...threadOpt, ...(markup ? { reply_markup: markup } : {}) };
      try {
        const sent = await this.bot.api.sendMessage(Number(input.chatId), html, {
          parse_mode: 'HTML' as const,
          ...opts,
        });
        ids.push(String(sent.message_id));
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        if (!errMsg.includes('parse')) return failed(err);
        // D18: Telegram rejected the markup — send the same chunk as plain text.
        this.logger?.warn(
          `[telegram] card HTML parse fallback chunk=${i + 1}/${rendered.chunks.length} kind=${card.kind}`,
        );
        try {
          const sent = await this.bot.api.sendMessage(
            Number(input.chatId),
            htmlToPlainText(html),
            opts,
          );
          ids.push(String(sent.message_id));
        } catch (fallbackErr) {
          return failed(fallbackErr);
        }
      }
    }
    const messageId = ids[ids.length - 1];
    if (messageId === undefined) return { ok: false, error: 'postCard: nothing to send' };
    if (input.threadId && this.threadState)
      void this.threadState.recordPost(input.chatId, input.threadId);
    if (token && card.kind === 'recommend_actions') {
      try {
        await this.cardActions.put(token, {
          chatId: input.chatId,
          ...(input.threadId ? { threadId: input.threadId } : {}),
          messageId,
          ...(card.payload.question ? { question: card.payload.question } : {}),
          actions: card.payload.actions,
        });
      } catch (err) {
        // The card is on screen but its buttons will read as expired (D12 limitation).
        this.logger?.warn(
          `[telegram] card buttons not persisted: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return { ok: true, messageId };
  }

  private keyboardMarkup(
    rows: Array<Array<{ label: string; data: string }>>,
  ): InstanceType<ReturnType<typeof grammy>['InlineKeyboard']> {
    const { InlineKeyboard } = grammy();
    const kb = new InlineKeyboard();
    rows.forEach((row, r) => {
      for (const btn of row) kb.text(btn.label, btn.data);
      if (r < rows.length - 1) kb.row();
    });
    return kb;
  }

  /**
   * An `rca:<token>:<index>` tap. Every path answers the callback query. A valid first tap
   * settles the card (single-use, D11), edits it to `question → label` with no keyboard, and
   * emits the action's prompt as a user message from the tapper (D9, D16). The message id is
   * `cbq:<callback_query.id>` so a redelivered update is dropped by gateway inbound dedup
   * (D10); the adapter adds no dedup of its own. Pinned by `__tests__/live-card.test.ts`.
   */
  private async handleCardTap(event: CallbackQueryEvent, isDm: boolean): Promise<void> {
    try {
      await this.settleCardTap(event, isDm);
    } catch (err) {
      this.logger?.warn(
        `[telegram] card tap failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      await event.answer('Something went wrong — type the request instead.');
    }
  }

  // Limitation (D16): admission is the gateway's and runs after this. A group member the gateway
  // will not admit still spends the card here, so the buttons settle and no turn runs. There is
  // no admission pre-check by design; see docs/content/building/reference/card-catalog-telegram.md.
  private async settleCardTap(event: CallbackQueryEvent, isDm: boolean): Promise<void> {
    const parsed = parseCardCallback(event.data);
    if (!parsed) {
      await event.answer('Unrecognised button.');
      return;
    }
    await this.cardActions.load();
    const result = await this.cardActions.settle(parsed.token, parsed.index);
    if (result.status === 'invalid') {
      await event.answer('Unrecognised button.');
      return;
    }
    if (result.status === 'already') {
      await event.answer('Already chosen.');
      return;
    }
    if (result.status === 'expired') {
      await event.answer('This button has expired — type the request instead.');
      await this.stripKeyboard(event.chatId, event.messageId);
      return;
    }
    await event.answer();
    const { record } = result;
    const action = record.actions[parsed.index];
    if (!action) return;
    await this.editSettledCard(event.chatId, event.messageId, record.question, action.label);
    this.messageHandler?.({
      platform: 'telegram',
      botKey: this.botKey,
      chatId: event.chatId,
      userId: event.userId,
      username: event.username,
      text: action.prompt,
      isDm,
      // The tapper chose this in a room the bot is already in; it must pass mention-only gating.
      isGroupMention: true,
      messageId: `cbq:${event.queryId}`,
      threadId: record.threadId,
      replyToId: record.messageId,
      ...(this.me?.id !== undefined ? { replyToUserId: String(this.me.id) } : {}),
      raw: event,
    });
  }

  private async editSettledCard(
    chatId: string,
    messageId: string,
    question: string | undefined,
    label: string,
  ): Promise<void> {
    try {
      await this.bot.api.editMessageText(
        Number(chatId),
        Number(messageId),
        renderSettledChoice(question, label),
        { parse_mode: 'HTML', reply_markup: { inline_keyboard: [] } },
      );
    } catch (err) {
      // D14: not-modified is done. Anything else leaves the buttons up; the store still says
      // settled, so a later tap reads "Already chosen." and the turn is not lost.
      if (isNotModifiedTelegramError(err)) return;
      this.logger?.warn(
        `[telegram] card settle edit failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async stripKeyboard(chatId: string, messageId: string): Promise<void> {
    try {
      await this.bot.api.editMessageReplyMarkup(Number(chatId), Number(messageId), {
        reply_markup: { inline_keyboard: [] },
      });
    } catch (err) {
      if (isNotModifiedTelegramError(err)) return;
      this.logger?.warn(
        `[telegram] card keyboard strip failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Register the initiative digest / brief button handler (`init:<verb>:<target>` taps). */
  onInitiativeAction(handler: (event: InitiativeActionEvent) => void | Promise<void>): void {
    this.initiativeActionHandler = handler;
  }

  /** Register the outbox-card button-click handler. The outbox wiring plugs in
   *  here and owns the owner check, the revision check and the store writes. */
  onOutboxDecision(handler: (event: OutboxDecisionEvent) => void | Promise<void>): void {
    this.outboxDecisionHandler = handler;
  }

  /** `getMe` identity for the room prompt's identity line (plan channel-prompts §3.8). */
  selfIdentity(): { handle: string; platformUserId?: string } | undefined {
    const handle = this.me?.username;
    if (!handle) return undefined;
    return { handle, ...(this.me?.id !== undefined ? { platformUserId: String(this.me.id) } : {}) };
  }

  async registerCommands(cmds: { name: string; description: string }[]): Promise<void> {
    const builtins = telegramMenuCommands();
    const pluginEntries = cmds.map((c) => ({
      command: c.name
        .toLowerCase()
        .replace(/[^a-z0-9_]/g, '_')
        .slice(0, 32),
      description: c.description.slice(0, 256),
    }));
    await this.bot.api.setMyCommands([...builtins, ...pluginEntries]).catch(() => {});
  }
}

export { chunkText } from './chunk';
export { CHANNEL_MODES, type RoomModeDefault } from './config';
export type { InitiativeActionEvent } from './initiative-card';
export {
  type MissionActionEvent,
  type MissionCardAction,
  type MissionCardMessage,
  type MissionCardView,
  missionCardMessage,
  parseMissionAction,
} from './mission-card';
export type {
  OutboxCardBody,
  OutboxCardDestination,
  OutboxCardInput,
  OutboxCardKind,
  OutboxCardReview,
  OutboxCardStatus,
  OutboxDecisionEvent,
} from './outbox-card';
export { loadTelegramSdk } from './sdk';
