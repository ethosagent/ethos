import {
  COMPACTION_MARKER,
  COMPACTION_ROW_TOOL_NAME,
  unstreamedAnswer,
  VOICE_ORIGIN_TAG,
} from '@ethosagent/types';
import {
  type ApprovalRequest,
  type BackgroundJobStatusWire,
  type CardEnvelope,
  CardEnvelopeSchema,
  type ClarifyRequestEvent,
  type CredentialRequiredEvent,
  type SessionCard,
  type SessionDecision,
  type SseEvent,
  type SseEventType,
  type StoredMessage,
} from '@ethosagent/web-contracts';
import type { MessageAttachment } from './attachments';
import {
  applyClarifyEvent,
  type ClarifyQueueState,
  emptyClarifyQueue,
  noteAnswer,
  seedClarify,
} from './clarify-queue';
import { parseDesktopFrame } from './desktop-frame';
import { applyRunEvent, emptyRunsState, type RunsState, seedRun } from './pi-run-reducer';
import { promptTokensOf } from './prompt-tokens';
import {
  appendTrailEntry,
  applyTrailEvent,
  closeTrail,
  decisionStatusLabel,
  type TrailAction,
  type TrailEntry,
  type TrailState,
  toolLabel,
} from './trail';

// Pure reducer that maps SSE events → ChatState. Extracted from the
// `useChat` hook so we can test the state machine in isolation, without
// React or `EventSource` infrastructure.
//
// W2b extends the W2a shape: an assistant turn is no longer a flat
// string. It's an ordered sequence of "blocks" — text segments and the
// artifacts a tool produced (image, html, pdf, card, run anchor) — that
// render in arrival order.
//
// Tool CALLS are not blocks. The feedback & activity contract
// (plan/phases/feedback-activity-contract.md §1) says the answer is content
// only: the machinery goes to `state.trail`, keyed by turn id, which the
// footer under the bubble and the right drawer both render.

export interface UserMessage {
  id: string;
  role: 'user';
  content: string;
  /** Wall-clock when the user pressed Send. */
  timestamp: number;
  isSteer?: boolean;
  /** Optimistically-rendered attachments shown as chips in the user bubble.
   *  Carries no base64 data — render-only metadata. */
  attachments?: MessageAttachment[];
  /**
   * W1 — a send the server refused. The bubble STAYS (DESIGN.md item 7,
   * nothing vanishes) with a `⚠ not sent · Retry · Discard` row under it;
   * `error` is the refusal, verbatim.
   */
  status?: 'failed';
  error?: string;
  /**
   * How the turn ARRIVED. `'voice'` means the user spoke it; absent means they
   * typed it.
   *
   * The transcript never overwrites the audio marker (voice-V2's hard
   * invariant): `content` holds what was said and this holds the fact that it
   * was SAID, so the bubble can show both. Recording it here rather than
   * folding it into `content` is what keeps the two separable.
   *
   * `StoredMessage` carries no origin field, so a turn re-read from history
   * recovers this by detecting the voice-origin annotation the agent loop baked
   * into `content` — see `parseUserContent`.
   */
  origin?: 'voice';
}

export interface TextBlock {
  kind: 'text';
  content: string;
}

export interface ImageBlock {
  kind: 'image';
  toolCallId: string;
  src: string;
  alt?: string;
  title?: string;
}

export interface HtmlBlock {
  kind: 'html';
  toolCallId: string;
  html: string;
  title?: string;
  height?: number;
}

export interface PdfBlock {
  kind: 'pdf';
  toolCallId: string;
  src: string;
  title?: string;
}

/**
 * A typed UI card emitted by a tool (`emit_card` / `render_ui`). The envelope
 * is schema-validated before it lands here — on the live path by
 * `CardEnvelopeSchema` below, on the replay path by the server.
 */
export interface CardBlock {
  kind: 'card';
  toolCallId: string;
  card: CardEnvelope;
}

/**
 * Anchor for a delegated run's card (pi-delegation §4.1). It carries the job
 * id and nothing else on purpose: the run's live state lives in `ChatState.runs`
 * (a `RunsState`, fed by the `run.update` digest), so a digest arriving at 1 Hz
 * does not rewrite the transcript. The block only records WHERE the handoff
 * happened, which is the one thing the transcript owns.
 */
export interface RunBlock {
  kind: 'run';
  jobId: string;
  runner: string;
}

/**
 * A frame of the agent's desktop (`tool_end.structured._uiType === 'desktop_frame'`).
 * Only the reference is kept; the bytes come from `/desktop/frames/…`
 * (`desktopFrameUrl`), which the recorder serves through Storage.
 */
export interface DesktopFrameBlock {
  kind: 'desktop_frame';
  toolCallId: string;
  sessionId: string;
  runSeq: number;
  step: number;
}

export type AssistantBlock =
  | TextBlock
  | ImageBlock
  | HtmlBlock
  | PdfBlock
  | CardBlock
  | RunBlock
  | DesktopFrameBlock;

export interface AssistantTurn {
  id: string;
  role: 'assistant';
  blocks: AssistantBlock[];
  timestamp: number;
}

export type ChatMessage = UserMessage | AssistantTurn;

/**
 * A3 — a turn error as the banner renders it: the raw message, the loop's
 * error `code` (the key into `describeChatError`'s shared map), and the turn's
 * trace id when its `run_start` carried one.
 */
export interface ChatError {
  message: string;
  code?: string;
  traceId?: string;
}

/** The deviation shape `run_start` may carry (`ModelDeviationSchema`). */
export type RunDeviation = NonNullable<Extract<SseEvent, { type: 'run_start' }>['deviation']>;

/**
 * A4 — what the turn actually ran on, from its `run_start`. The trail footer
 * renders `{provider} · {model}`; a deviation additionally lands as a notice
 * row in the turn's trail the moment it arrives.
 */
export interface TurnRunMeta {
  provider: string;
  model: string;
  deviation?: RunDeviation;
  traceId?: string;
}

/** W2 — where the shared SSE connection stands, as `lib/sse.ts` reports it. */
export type ChatConnectionState = 'open' | 'reconnecting' | 'closed';

export interface ChatState {
  /** Finalised history. Most recent at the end. */
  messages: ChatMessage[];
  /** In-flight assistant turn — accumulates blocks until `done`. */
  currentTurn: AssistantTurn | null;
  /**
   * Open approval requests waiting on user input. Modal renders the
   * head of this list; multi-tab flows clear via approval.resolved.
   */
  pendingApprovals: ApprovalRequest[];
  /**
   * Open `clarify` requests — the agent asked the user a question mid-turn.
   * The card renders the head of this list; resolution clears via the
   * `clarify.resolved` SSE event (so every tab collapses the card together).
   */
  pendingClarifies: ClarifyRequestEvent[];
  /**
   * openclaw-9.5 item 1 — the last turn was refused pre-turn because a plugin
   * is missing a credential. The chat pane draws a masked prompt for it. This
   * holds only WHICH credential is missing and the message to resend — the
   * value the user types lives in `CredentialCard`'s local state and never
   * enters this store. Cleared by the next submission (the resend included),
   * by `dismiss-credential`, and by `reset`.
   */
  pendingCredential: CredentialRequiredEvent | null;
  /**
   * The optimistic user bubble of the turn `pendingCredential` refused. The
   * resend (`submit-user-message` with `replacesRefused`) takes its place
   * instead of appending a second bubble with the same text; a store that
   * fails resends nothing, so the bubble simply stays. Cleared with
   * `pendingCredential`.
   */
  credentialRefusedMessageId: string | null;
  isStreaming: boolean;
  error: ChatError | null;
  /** Wall-clock ms of the most recent streaming event (text_delta, tool_start, tool_end).
   *  Null when not streaming. Used to detect stall in the UI. */
  lastStreamEventAt: number | null;
  /** Current operation label for the turn status bar. */
  currentOp: string | null;
  /** Wall-clock timestamp when the current turn started. Null when idle. */
  turnStartedAt: number | null;
  /**
   * Input-token count from the most recent `usage` event — the size of the
   * context sent to the model on the last turn. Null before the first turn.
   * Resets with the session (via `reset`), not per turn.
   */
  contextTokens: number | null;
  /**
   * Delegated runs seen on this session's stream (pi-delegation D9/D11). The
   * transcript holds a `RunBlock` anchor; the live state is here, so the card
   * stays live off the digest alone without a second SSE connection.
   */
  runs: RunsState;
  /**
   * Questions asked by those runs, queued per lane (D9/G1). Separate from
   * `pendingClarifies`, which stays the foreground `clarify` tool's floating
   * card — a run's question is drawn inside its own card instead (§4.5).
   */
  clarifyQueue: ClarifyQueueState;
  /**
   * Per-turn activity trail, keyed by `AssistantTurn.id` — every tool call and
   * finding this surface saw (feedback-activity-contract §4, "one trail, two
   * renderers"). Built from live `tool_start`/`tool_end`/`tool_progress` AND
   * from persisted tool rows on history load, so yesterday's replies have
   * trails too (durations show `—` when history lacks them).
   */
  trail: TrailState;
  /**
   * Coarse phase of the in-flight turn, for the status line above the composer.
   * Null when idle — the footer under the bubble takes over from there.
   */
  phase: TurnPhase | null;
  /** Turns the user stopped. Their footer reads `✗ stopped · N actions`. */
  stoppedTurnIds: string[];
  /**
   * A5 — a capped preview of the live turn's extended thinking, for the
   * collapsed `thinking ▸ "…"` line in the STATUS SLOT (never in the bubble,
   * DESIGN.md item 1). Null when the turn is not reasoning.
   */
  thinking: string | null;
  /** A4 — the live turn's `run_start` facts. Moved into `turnMeta` under the
   *  turn's final id when the turn finalises. */
  runMeta: TurnRunMeta | null;
  /** A4 — per-finalised-turn run meta, keyed like `trail`. */
  turnMeta: Record<string, TurnRunMeta>;
  /** W2 — the SSE connection's health, from `subscribeToSession`. */
  connection: ChatConnectionState;
  /**
   * The user pressed Stop and the events already on the wire have not drained.
   *
   * An abort is a local decision plus an RPC: the server keeps streaming until
   * it hears, so turn-advancing events keep arriving for a turn that is over.
   * While this is set they are dropped (see `TURN_ADVANCING_EVENTS`). Cleared
   * when a new generation starts — a submission, a history load, a reset.
   */
  abortedTurn: boolean;
  /**
   * Whether this stream saw the in-flight turn FROM ITS START — the client
   * submitted it, or `run_start` arrived (packages/core's turn-setup yields it
   * before any text).
   *
   * It gates `withUnstreamedAnswer`, which needs the whole streamed text to
   * tell what `done.text` still owes. A client that joined a long turn
   * mid-stream — a remount, or an SSE replay whose head the ring buffer evicted
   * (`SessionStreamBuffer`, capacity 1000) — holds only the tail, and applying
   * the rule there re-appends the whole answer as a visible duplicate.
   */
  streamAnchored: boolean;
}

/**
 * Status-line phases (feedback-activity-contract §2). `received` is set on send,
 * BEFORE any event, so every request is visibly acknowledged. `decision` is an
 * `on` decision site holding the loop (plan decision-provider-personality
 * §15.1, PD20); shadow never blocks, so it never sets it.
 */
export type TurnPhase = 'received' | 'thinking' | 'tool' | 'decision' | 'writing';

export const initialChatState: ChatState = {
  messages: [],
  currentTurn: null,
  pendingApprovals: [],
  pendingClarifies: [],
  pendingCredential: null,
  credentialRefusedMessageId: null,
  isStreaming: false,
  error: null,
  lastStreamEventAt: null,
  currentOp: null,
  turnStartedAt: null,
  contextTokens: null,
  runs: emptyRunsState,
  clarifyQueue: emptyClarifyQueue,
  trail: {},
  phase: null,
  stoppedTurnIds: [],
  thinking: null,
  runMeta: null,
  turnMeta: {},
  connection: 'open',
  abortedTurn: false,
  streamAnchored: false,
};

/**
 * State updates that don't come from SSE — UI actions (the user pressing
 * Send) and lifecycle events (history loaded, error cleared).
 */
export type ChatAction =
  | {
      type: 'submit-user-message';
      id: string;
      text: string;
      timestamp: number;
      attachments?: MessageAttachment[];
      /** `'voice'` when the turn was spoken. Typed sends omit it. */
      origin?: 'voice';
      /** The resend after a credential was stored: replace the refused
       *  turn's bubble (`credentialRefusedMessageId`) rather than add one. */
      replacesRefused?: true;
    }
  | { type: 'steer-user-message'; id: string; text: string; timestamp: number }
  | {
      type: 'history-loaded';
      messages: StoredMessage[];
      cards?: SessionCard[];
      decisions?: SessionDecision[];
    }
  /**
   * One next-older page of paged history (`sessions.messages` with a cursor),
   * prepended ahead of what is already loaded. Unlike `history-loaded` it
   * REPLACES nothing: the turn in flight, streaming, runs and clarify state are
   * left exactly as they are.
   */
  | {
      type: 'history-older-loaded';
      messages: StoredMessage[];
      cards?: SessionCard[];
      decisions?: SessionDecision[];
    }
  /**
   * The newest page of history, fetched again because the session grew outside
   * this tab's stream (a `cron.fired` turn). MERGED: when the page starts inside
   * what is loaded, everything from that row to the end is replaced by the page
   * and every older loaded page is kept; otherwise the page replaces the whole
   * history. The turn in flight, streaming, phase, runs and clarify state are
   * left exactly as they are.
   */
  | {
      type: 'history-newest-merged';
      messages: StoredMessage[];
      cards?: SessionCard[];
      decisions?: SessionDecision[];
    }
  | { type: 'send-failed'; userMessageId: string; error: string }
  | { type: 'clear-error' }
  /**
   * W1 — the user discarded a failed send's bubble (its text goes back into
   * the composer, which the hook owns) or is retrying it (the retry submits a
   * fresh bubble, so the failed copy goes first).
   */
  | { type: 'discard-failed-message'; id: string }
  /** W2 — the shared SSE connection changed state. */
  | { type: 'connection-changed'; connection: ChatConnectionState }
  /**
   * Wipe state for a session change — starting a new session, or opening a
   * different one. Without this, the new session would briefly render with
   * the old session's messages until the history fetch completes.
   */
  | { type: 'reset' }
  | { type: 'undo-turns'; count: number }
  /** The user closed the masked credential prompt without storing a value. */
  | { type: 'dismiss-credential' }
  /**
   * Remember the answer this tab just sent for a run's question. `clarify.resolved`
   * carries only the source, so without this the resolved card could say a
   * question was answered but never what the answer was (§4.5).
   */
  | { type: 'note-clarify-answer'; requestId: string; answer: string; timestamp: number }
  /**
   * Runs this session already had going when the page connected, read from the
   * durable job rows (`tasks.list`) rather than from the stream.
   *
   * The `run.update` digest is live-only — no replay, no catch-up (see
   * `sse.ts`: a subscriber joining an open connection gets events from the
   * current point forward). So a chat page that mounts mid-run — a reload, a
   * trip to another tab, the remount a personality switch forces — has missed
   * every digest published so far, and the transcript anchor that only a FIRST
   * digest plants is never planted. Without this the run card is simply absent
   * for the rest of the run's life while the shell's drawer and status pill,
   * whose subscription outlives the page, stay correct.
   */
  | { type: 'runs-restored'; runs: RestoredRun[]; timestamp: number }
  /**
   * Questions this session's restored runs are parked on, read from the durable
   * clarify rows (`clarify.listPending`) rather than from the stream.
   *
   * The sibling of `runs-restored`, and needed for the same reason: the
   * `clarify.request` push is live-only too, so a page that mounts after a run
   * parked draws a card that says "waiting on you" above an empty space where
   * the question and its Allow/Deny buttons should be — the run is visibly
   * blocked and there is no way to unblock it.
   */
  | { type: 'clarify-restored'; pending: ClarifyRequestEvent[] }
  /**
   * The user pressed Stop. Nothing in the SSE stream says a turn was ABANDONED
   * rather than finished, so the surface records it: the trail closes (anything
   * still running did not finish) and the turn is remembered as stopped, which
   * is what makes its footer read `✗ stopped` instead of `✓ N actions`.
   */
  | { type: 'abort-turn' }
  /**
   * The Stop the user was already told had happened did NOT reach the server.
   *
   * `abort-turn` is optimistic — immediate acknowledgement is the point of the
   * contract — and it sets `abortedTurn`, which suppresses every turn-advancing
   * event until the next submission. If the RPC then fails, that guard blinds
   * the surface while the server keeps running tools: the UI says the turn
   * stopped while side effects continue. So the guard is lifted and the user is
   * told, which is the whole of the recovery.
   */
  | { type: 'abort-failed'; reason: string };

/** One durable job row, mapped onto what a run anchor + card need. */
export interface RestoredRun {
  jobId: string;
  runner: string;
  status: BackgroundJobStatusWire;
  spendUsd: number;
  elapsedMs: number;
}

/**
 * The SSE events that advance or resurrect an assistant turn — the ones an
 * aborted turn must not see.
 *
 * The judgement, spelled out because it is the whole of FIX B: suppress only
 * TURN state. `tool.approval_required` is in the set because it calls
 * `ensureTurn` and so mints a turn on its own; `approval.resolved` deliberately
 * is NOT, because it only REMOVES a request from the modal queue — dropping it
 * would strand an approval modal on screen with nothing left to close it.
 * Everything else the stream carries is session-scoped bookkeeping (`usage`,
 * `context_meta`, `message_persisted`, `cron.fired`, `mesh.changed`,
 * `evolve.*`, `run.update`, `clarify.*`, `stream_meta`) and keeps flowing: a
 * delegated run outlives the chat turn that launched it, and silencing those
 * would break surfaces the abort never touched.
 */
const TURN_ADVANCING_EVENTS = new Set<SseEventType>([
  'run_start',
  'text_delta',
  'thinking_delta',
  'tool_start',
  'tool_end',
  'tool_progress',
  'tool.approval_required',
  'decision',
  'tier_escalation',
  // A halt mints a turn (`ensureTurn`) for its trail row, so a stopped turn
  // must not see one.
  'halt',
  // A2 — the loop yields `{ type: 'error', code: 'aborted' }` after a user
  // abort; letting it through painted an error banner over a Stop the user
  // was just told succeeded. A REAL post-Stop failure is not lost: `abort-failed`
  // lifts this guard when the Stop RPC itself fails.
  'error',
  'done',
]);

/** A turn is in flight from the moment the prompt is sent (`phase: 'received'`)
 *  until a terminal transition clears it — `isStreaming` alone only flips on
 *  the first stream event, leaving a gap in which Stop is absent and a rewind
 *  would be refused by the server. */
export function isTurnBusy(state: ChatState): boolean {
  return state.isStreaming || state.phase !== null;
}

export function applyEvent(state: ChatState, event: SseEvent, now: number): ChatState {
  // One guard, one place: a turn the user stopped stays stopped.
  if (state.abortedTurn && TURN_ADVANCING_EVENTS.has(event.type)) return state;

  switch (event.type) {
    case 'text_delta': {
      // Either extend the trailing text block of the current turn, or
      // start a fresh turn if this is the first event after a user
      // message. Tool blocks act as boundaries — a delta arriving after
      // a tool block opens a new text block on the same turn.
      const turn = ensureTurn(state.currentTurn, now);
      const lastBlock = turn.blocks[turn.blocks.length - 1];
      const newBlocks: AssistantBlock[] =
        lastBlock?.kind === 'text'
          ? [...turn.blocks.slice(0, -1), { kind: 'text', content: lastBlock.content + event.text }]
          : [...turn.blocks, { kind: 'text', content: event.text }];
      return {
        ...state,
        currentTurn: { ...turn, blocks: newBlocks },
        isStreaming: true,
        error: null,
        lastStreamEventAt: now,
        currentOp: null,
        phase: 'writing',
      };
    }

    case 'tool_start': {
      const turn = ensureTurn(state.currentTurn, now);
      const trail = applyTrailEvent(state.trail, turn.id, event);
      // Audience-filtered (Lane E): no row, no currentOp churn — but the
      // stream is alive, so refresh the stall clock.
      if (trail === null) return { ...state, lastStreamEventAt: now };
      return {
        ...state,
        currentTurn: turn,
        trail,
        isStreaming: true,
        error: null,
        lastStreamEventAt: now,
        currentOp: toolLabel(event.toolName, event.args),
        phase: 'tool',
      };
    }

    case 'tool_end': {
      const trail = applyTrailEvent(state.trail, state.currentTurn?.id ?? '', event);
      if (trail === null) return { ...state, lastStreamEventAt: now };
      // No matching action means no call this surface saw start; a stray end
      // must not invent a turn.
      if (trail === state.trail) return state;

      // `applyTrailEvent` resolves the call WHEREVER it lives, including a turn
      // `done` already moved into `messages` (the "tool_end races done" case).
      // Live-turn status may only move when the resolved row belongs to the
      // live turn — otherwise a late end paints a `thinking` status line on a
      // turn that already ended, which after the stall window reads
      // `⚠ still working` for ever. The changed key names the turn.
      const liveId = state.currentTurn?.id;
      const resolvedLiveTurn = liveId !== undefined && trail[liveId] !== state.trail[liveId];
      const base: ChatState = resolvedLiveTurn
        ? { ...state, trail, lastStreamEventAt: now, currentOp: null, phase: 'thinking' }
        : { ...state, trail, lastStreamEventAt: now };
      const uiType = event.structured?._uiType;

      if (uiType === 'desktop_frame') {
        const frame = parseDesktopFrame(event.structured);
        if (!frame) return base;
        return appendSiblingBlock(base, {
          kind: 'desktop_frame',
          toolCallId: event.toolCallId,
          ...frame,
        });
      }

      if (uiType === 'image') {
        const content = event.structured?.content as string | undefined;
        const meta = event.structured?.metadata as Record<string, unknown> | undefined;
        if (!content) return base;
        const sibling: ImageBlock = {
          kind: 'image',
          toolCallId: event.toolCallId,
          src: content,
          alt: meta?.alt as string | undefined,
          title: meta?.title as string | undefined,
        };
        return appendSiblingBlock(base, sibling);
      }

      if (uiType === 'html') {
        const content = event.structured?.content as string | undefined;
        const meta = event.structured?.metadata as Record<string, unknown> | undefined;
        if (!content) return base;
        const sibling: HtmlBlock = {
          kind: 'html',
          toolCallId: event.toolCallId,
          html: content,
          title: meta?.title as string | undefined,
          height: meta?.height as number | undefined,
        };
        return appendSiblingBlock(base, sibling);
      }

      if (uiType === 'pdf') {
        const content = event.structured?.content as string | undefined;
        const meta = event.structured?.metadata as Record<string, unknown> | undefined;
        if (!content) return base;
        const sibling: PdfBlock = {
          kind: 'pdf',
          toolCallId: event.toolCallId,
          src: content,
          title: meta?.title as string | undefined,
        };
        return appendSiblingBlock(base, sibling);
      }

      // Typed UI cards (ui-cards-canvas). The server already gates the wire on
      // this same schema; re-parsing here is belt-and-braces — a malformed
      // envelope drops the card and leaves the trail row alone.
      if (event.structured?.card !== undefined) {
        const parsed = CardEnvelopeSchema.safeParse(event.structured.card);
        if (!parsed.success) return base;
        const sibling: CardBlock = {
          kind: 'card',
          toolCallId: event.toolCallId,
          card: parsed.data,
        };
        return appendSiblingBlock(base, sibling);
      }

      return base;
    }

    case 'done':
      // `done` does NOT settle unfinished rows, and neither reducer does. On this
      // stream a `tool_end` legitimately arrives AFTER `done` —
      // `updateTrailActionAnywhere` exists for exactly that case — so a row still
      // `running` at `done` is not evidence the call never reported back, and
      // marking it `failed` would slander a call that answers a beat later.
      //
      // The honesty gap that leaves is closed in the FOOTER, not here:
      // `summariseTrail` counts those rows as `unsettled` and `Trail` withholds
      // its ✓ while any of them is, so a `tool_end` that never arrives reads
      // `N actions`, never `✓ N actions`. Both reducers carry this note; changing
      // one without the other re-creates the divergence contract §4 forbids.
      //
      // `event.text` is handed on for the one answer that arrives ONLY there —
      // see `withUnstreamedAnswer`.
      return finaliseTurn(state, event.text);

    case 'error': {
      // A stream that errored is a turn that ENDED, so it takes the same
      // terminal transition `done` and `abort-turn` take. Clearing the phase
      // alone left every still-`running` action running for ever, on the one
      // path where honest accounting matters most.
      //
      // The streaming buffer is still not dropped — `finaliseTurn` moves it
      // into `messages`, so the user can read and copy what came back before
      // the error, which is what it was always for.
      //
      // The turn is NOT recorded in `stoppedTurnIds`: the user did not stop it.
      // Its actions are `failed`, so the footer leads with ✗ on its own, and a
      // turn that errored before running anything has no footer at all. Any
      // approval it was parked on goes with it — see `closeTurn`.
      const turn = state.currentTurn;
      const closed = turn ? { ...state, ...closeTurn(state, turn.id, 'errored') } : state;
      // A3 — `code` keys the shared error map, and the trace id (from this
      // turn's `run_start`) is what a bug report quotes.
      const traceId = state.runMeta?.traceId;
      return {
        ...finaliseTurn(closed),
        error: { message: event.error, code: event.code, ...(traceId ? { traceId } : {}) },
      };
    }

    case 'tool.approval_required': {
      // The agent is paused on a tool call waiting for a human decision: queue
      // the request so the modal renders it, while the trail acknowledges that
      // the call exists (the row's own transitions are `applyTrailEvent`'s).
      const req = event.request;
      const turn = ensureTurn(state.currentTurn, now);
      return {
        ...state,
        currentTurn: turn,
        trail: applyTrailEvent(state.trail, turn.id, event) ?? state.trail,
        pendingApprovals: dedupeApproval(state.pendingApprovals, req),
        isStreaming: true,
      };
    }

    case 'approval.resolved': {
      // Pop the request from the modal queue. The follow-up `tool_start`
      // (allow) or `tool_end` (deny) transitions the trail row. Multi-tab:
      // when another tab decides, this fires here too and the modal closes.
      return {
        ...state,
        pendingApprovals: state.pendingApprovals.filter((p) => p.approvalId !== event.approvalId),
      };
    }

    case 'clarify.request': {
      // The agent called `clarify` — surface the question as a card. Dedupe
      // by requestId so an SSE reconnect re-delivering the event is a no-op.
      //
      // A question carrying a `jobId` was asked by a delegated run (D22): it
      // goes to the run queue only, because §4.5 draws it inside that run's
      // card. Floating it as well would ask the same question twice.
      const queue = applyClarifyEvent(state.clarifyQueue, event, now);
      if (event.jobId !== undefined) return { ...state, clarifyQueue: queue };
      if (state.pendingClarifies.some((c) => c.requestId === event.requestId)) return state;
      return {
        ...state,
        clarifyQueue: queue,
        pendingClarifies: [...state.pendingClarifies, event],
      };
    }

    case 'clarify.resolved': {
      // The clarify was answered / timed out / cancelled on some tab — drop
      // the card here too so every tab collapses it together.
      return {
        ...state,
        clarifyQueue: applyClarifyEvent(state.clarifyQueue, event, now),
        pendingClarifies: state.pendingClarifies.filter((c) => c.requestId !== event.requestId),
      };
    }

    case 'run.update': {
      // G9 — a delegated run's own events fire on its child session key, which
      // nobody watching this chat is subscribed to. This coalesced digest is
      // the card's ONLY feed, which is why the first one also plants the
      // transcript anchor: the run card renders where the handoff happened.
      const runs = applyRunEvent(state.runs, event, now);
      if (state.runs.byId[event.jobId] !== undefined) return { ...state, runs };
      const turn = ensureTurn(state.currentTurn, now);
      const anchor: RunBlock = { kind: 'run', jobId: event.jobId, runner: event.runner };
      return {
        ...state,
        runs,
        currentTurn: { ...turn, blocks: [...turn.blocks, anchor] },
      };
    }

    case 'credential_required':
      // The turn was refused before it ran; the `done` that follows closes it.
      // Only the latest refusal matters — the resend re-checks every
      // credential, so an older prompt is never still owed.
      return {
        ...state,
        pendingCredential: event,
        credentialRefusedMessageId:
          [...state.messages].reverse().find((m) => m.role === 'user')?.id ?? null,
      };

    case 'run_start': {
      // A4 — keep what the turn actually runs on. A deviation is a finding-
      // class row (DESIGN.md item 5), so it joins the turn's trail NOW — which
      // mints the turn, so the row cannot be lost if the turn never streams.
      const runMeta: TurnRunMeta = {
        provider: event.provider,
        model: event.model,
        ...(event.deviation ? { deviation: event.deviation } : {}),
        ...(event.traceId ? { traceId: event.traceId } : {}),
      };
      const deviated = event.deviation
        ? (() => {
            const turn = ensureTurn(state.currentTurn, now);
            const seq = state.trail[turn.id]?.length ?? 0;
            return {
              currentTurn: turn,
              trail: appendTrailEntry(state.trail, turn.id, {
                kind: 'notice' as const,
                id: `${turn.id}-deviation-${seq}`,
                tone: 'warning' as const,
                word: 'model deviation',
                subject: `${event.deviation.declared} → ${event.deviation.effective}`,
                detail: event.deviation.fix
                  ? `${event.deviation.reason} — ${event.deviation.fix}`
                  : event.deviation.reason,
              }),
            };
          })()
        : {};
      // The clock starts when the user pressed Send, not when the server got
      // round to us — `submit-user-message` already set it.
      return {
        ...state,
        ...deviated,
        runMeta,
        turnStartedAt: state.turnStartedAt ?? now,
        currentOp: null,
        phase: 'thinking',
        // This stream is watching the turn from its beginning — see
        // `streamAnchored`.
        streamAnchored: true,
      };
    }

    case 'usage':
      return { ...state, contextTokens: promptTokensOf(event) };

    case 'tool_progress': {
      const turn = ensureTurn(state.currentTurn, now);
      const trail = applyTrailEvent(state.trail, turn.id, event);
      if (trail === null) return { ...state, lastStreamEventAt: now };
      // A new row means it was a finding (contract §5); anything else is status
      // text, which is this surface's own business.
      if (trail !== state.trail) {
        return { ...state, currentTurn: turn, trail, lastStreamEventAt: now };
      }
      return { ...state, currentOp: event.message, phase: 'tool', lastStreamEventAt: now };
    }

    case 'decision': {
      // plan decision-provider-personality §15.1. A decision in a turn in
      // flight joins that turn (the router's arrives before any other event
      // could mint it). One that settles after `done` (a late shadow reading,
      // PD17) finds its turn by its call or trace (`applyTrailEvent`), else
      // the newest assistant turn — never a fresh one.
      const inFlight = state.phase !== null;
      const turn = inFlight ? ensureTurn(state.currentTurn, now) : null;
      const target = turn?.id ?? lastAssistantId(state.messages) ?? '';
      const trail = applyTrailEvent(state.trail, target, event) ?? state.trail;
      if (!turn) return trail === state.trail ? state : { ...state, trail };
      // The status line names an `on` decision while the loop waits on it, and
      // hands back to `thinking` once none is left open.
      const label = decisionStatusLabel(trail[turn.id] ?? []);
      const status =
        label !== null
          ? { phase: 'decision' as const, currentOp: label }
          : state.phase === 'decision'
            ? { phase: 'thinking' as const, currentOp: null }
            : {};
      return {
        ...state,
        currentTurn: turn,
        trail,
        isStreaming: true,
        lastStreamEventAt: now,
        ...status,
      };
    }

    case 'thinking_delta':
      // A5 — extended reasoning is a live stream: it refreshes the stall
      // clock (20 s of visible thinking is not a stall) and feeds the status
      // slot's collapsed `thinking ▸ "…"` preview. Never the bubble (item 1).
      return {
        ...state,
        isStreaming: true,
        lastStreamEventAt: now,
        phase: 'thinking',
        thinking: appendThinkingPreview(state.thinking, event.thinking),
      };

    case 'halt': {
      // A1 — an early safety stop joins the turn's trail as a finding row
      // (`⚠ stopped early · budget · tool_calls`). A normal `done` follows,
      // so nothing else about the turn moves here.
      const turn = ensureTurn(state.currentTurn, now);
      const trail = applyTrailEvent(state.trail, turn.id, event) ?? state.trail;
      return { ...state, currentTurn: turn, trail, lastStreamEventAt: now };
    }

    case 'tier_escalation': {
      // think-deeper-tier-switch — the next call runs on a different tier's
      // model; the trail row says so and why.
      const turn = ensureTurn(state.currentTurn, now);
      const trail = applyTrailEvent(state.trail, turn.id, event) ?? state.trail;
      return { ...state, currentTurn: turn, trail, lastStreamEventAt: now };
    }

    case 'memory.captured': {
      // W4 — `✓ remembered · "…"` is a trail row on the turn that produced it
      // (item 6, rows not toasts). Capture completes after `done`, so the row
      // usually joins the newest finalised turn rather than a live one.
      const target = state.currentTurn?.id ?? lastAssistantId(state.messages);
      if (!target) return state;
      const trail = applyTrailEvent(state.trail, target, event) ?? state.trail;
      return trail === state.trail ? state : { ...state, trail };
    }

    case 'context_meta':
    case 'message_persisted':
    case 'cron.fired':
    case 'mesh.changed':
    case 'evolve.skill_pending':
    case 'dry_run_summary':
    case 'protocol.upgrade_required':
      return state;
  }
  return state;
}

/** A5 — first ~200 chars of the turn's reasoning; the slot shows 60. */
const THINKING_PREVIEW_CAP = 200;

function appendThinkingPreview(current: string | null, delta: string): string {
  const base = current ?? '';
  if (base.length >= THINKING_PREVIEW_CAP) return base;
  return (base + delta).slice(0, THINKING_PREVIEW_CAP);
}

export function applyAction(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'submit-user-message': {
      const message: UserMessage = {
        id: action.id,
        role: 'user',
        content: action.text,
        timestamp: action.timestamp,
        ...(action.attachments?.length ? { attachments: action.attachments } : {}),
        ...(action.origin === 'voice' ? { origin: 'voice' as const } : {}),
      };
      const hasTrail = (state.trail[state.currentTurn?.id ?? '']?.length ?? 0) > 0;
      const interrupted = state.currentTurn;
      // A credential resend is the refused turn asked again: its bubble is
      // dropped so the new one is the only copy (the refused turn persisted
      // no user message — core refuses before appending it).
      const refusedId = action.replacesRefused ? state.credentialRefusedMessageId : null;
      const kept = keepInterruptedTurn(state.messages, interrupted, hasTrail);
      return {
        ...state,
        messages: [...(refusedId ? kept.filter((m) => m.id !== refusedId) : kept), message],
        // A turn cut off by the next question ENDED, exactly as Stop ends one.
        // Without this its actions stay `running` for ever and its footer leads
        // with a ✓ it never earned.
        ...(interrupted ? stopTurn(state, interrupted.id) : {}),
        currentTurn: null,
        isStreaming: false,
        error: null,
        lastStreamEventAt: null,
        currentOp: null,
        // The next turn's reasoning and run facts are its own.
        thinking: null,
        runMeta: null,
        // Acknowledged before a single byte comes back (contract §2). The clock
        // starts here too, so elapsed measures what the user actually waited.
        phase: 'received',
        turnStartedAt: action.timestamp,
        // A new generation re-arms the stream the abort silenced.
        abortedTurn: false,
        // We are the client that asked for this turn, so we see all of it.
        streamAnchored: true,
        // A new turn re-runs the credential check, so an open prompt is stale.
        pendingCredential: null,
        credentialRefusedMessageId: null,
      };
    }

    case 'dismiss-credential': {
      return { ...state, pendingCredential: null, credentialRefusedMessageId: null };
    }

    case 'steer-user-message': {
      const message: UserMessage = {
        id: action.id,
        role: 'user',
        content: action.text,
        timestamp: action.timestamp,
        isSteer: true,
      };
      return {
        ...state,
        messages: [...state.messages, message],
      };
    }

    case 'history-loaded': {
      // One walk builds both — durations and results live on the stored rows,
      // which the parsed `ChatMessage[]` no longer carries (see trail.ts).
      const parsed = parseHistory(action.messages, action.cards ?? [], action.decisions ?? []);
      return {
        ...state,
        messages: parsed.messages,
        trail: parsed.trail,
        abortedTurn: false,
      };
    }

    case 'history-older-loaded': {
      // A page is whole turns starting at a user row (web-contracts
      // `sessions.messages`), and `parseHistory` flushes at every user row (a
      // steer stays inside its turn) — so the page parses on its own, cards
      // included, with no state from the page after it.
      const parsed = parseHistory(action.messages, action.cards ?? [], action.decisions ?? []);
      const known = new Set(state.messages.map((m) => m.id));
      const older = parsed.messages.filter((m) => !known.has(m.id));
      if (older.length === 0) return state;
      return {
        ...state,
        messages: [...older, ...state.messages],
        // Existing keys win: a trail the live surface has amended since (a
        // `tool_end` after reload) is newer than the page's reading of it.
        trail: { ...parsed.trail, ...state.trail },
      };
    }

    case 'history-newest-merged': {
      const parsed = parseHistory(action.messages, action.cards ?? [], action.decisions ?? []);
      const first = parsed.messages[0];
      if (!first) return state;
      // Contiguous: rows older than the page's first stay as loaded, earlier
      // pages included; from that row on, the page is the newer account — and it
      // carries under persisted ids any row this tab only knew by a local one.
      // Not contiguous: more than a page arrived, so the page is all there is.
      const at = state.messages.findIndex((m) => m.id === first.id);
      const kept = at >= 0 ? state.messages.slice(0, at) : [];
      // Trails follow their turns, plus the in-flight turn's own.
      const keep = new Set(kept.map((m) => m.id));
      if (state.currentTurn) keep.add(state.currentTurn.id);
      const trail: TrailState = {};
      for (const [turnId, entries] of Object.entries(state.trail)) {
        if (keep.has(turnId)) trail[turnId] = entries;
      }
      return {
        ...state,
        messages: [...kept, ...parsed.messages],
        trail: { ...parsed.trail, ...trail },
      };
    }

    case 'send-failed': {
      // A send that failed is a turn that ENDED before it began, so it takes
      // the same terminal transition `done`, `abort-turn` and `error` take.
      // Clearing `isStreaming` alone left `phase` and `turnStartedAt` set, and
      // both of Chat.tsx's timers are gated on those — so the error banner came
      // up beside a status line still reading `received`, its elapsed clock
      // still climbing, and `⚠ still working` arriving at 20 s for a request
      // that was already dead.
      //
      // W1 — the optimistic bubble STAYS (DESIGN.md item 7): it flips to
      // `status: 'failed'` and carries the refusal, so the `⚠ not sent ·
      // Retry · Discard` row renders under the user's own words instead of
      // the words vanishing. On the rare path where the RPC failed only once
      // the stream was already running, `closeTurn` settles what it left in
      // flight rather than dropping the turn's trail on the floor.
      const turn = state.currentTurn;
      const closed = turn ? { ...state, ...closeTurn(state, turn.id, 'errored') } : state;
      const finalised = finaliseTurn(closed);
      return {
        ...finalised,
        messages: finalised.messages.map((m) =>
          m.id === action.userMessageId && m.role === 'user'
            ? { ...m, status: 'failed' as const, error: action.error }
            : m,
        ),
        error: { message: action.error },
      };
    }

    case 'discard-failed-message': {
      // The bubble goes because the user said so — its text returns to the
      // composer (the hook's half of Discard), so nothing is lost.
      return {
        ...state,
        messages: state.messages.filter((m) => m.id !== action.id),
        error: null,
      };
    }

    case 'connection-changed': {
      if (state.connection === action.connection) return state;
      return { ...state, connection: action.connection };
    }

    case 'clear-error': {
      return { ...state, error: null };
    }

    case 'reset': {
      return initialChatState;
    }

    case 'note-clarify-answer': {
      return {
        ...state,
        clarifyQueue: noteAnswer(
          state.clarifyQueue,
          action.requestId,
          action.answer,
          action.timestamp,
        ),
      };
    }

    case 'runs-restored': {
      // Only runs this surface has never seen are restored: a run already in
      // `runs.byId` has a live digest behind it and an anchor already placed,
      // and re-anchoring it would draw the same card twice.
      let runs = state.runs;
      const anchors: RunBlock[] = [];
      for (const row of action.runs) {
        const next = seedRun(runs, row, action.timestamp);
        if (next === runs) continue;
        runs = next;
        anchors.push({ kind: 'run', jobId: row.jobId, runner: row.runner });
      }
      if (anchors.length === 0) return state;
      // A restored anchor lands at the TAIL, not at the handoff. §4.1 puts the
      // card "where the handoff happened", and on a live turn it still does —
      // but nothing in the persisted transcript records where that was, so the
      // honest placement for a rediscovered run is the end of what is on
      // screen, next to the hand-back its completion will write there anyway.
      return { ...state, runs, ...placeRestoredAnchors(state, anchors, action.timestamp) };
    }

    case 'clarify-restored': {
      // No transcript work to do — a question is drawn INSIDE its run's card
      // (§4.5), and `runs-restored` has already placed that card. Seeding is
      // non-destructive: a question the live stream already delivered, or one
      // this tab has answered, is left exactly as it is.
      const queue = seedClarify(state.clarifyQueue, action.pending);
      if (queue === state.clarifyQueue) return state;
      return { ...state, clarifyQueue: queue };
    }

    case 'abort-turn': {
      // Stop is terminal, not a pause: the footer REPLACES the status line
      // (contract §2/§3). Keeping `currentTurn` and `phase: 'stopped'` drew
      // both at once — the `✗ stopped` footer under a status line that never
      // went away, with the elapsed clock still ticking.
      //
      // `currentTurn` is only minted by the first SSE event, so a Stop pressed
      // during `received` — the slow start this contract exists to cover — has
      // no turn and therefore zero actions. §3: "zero actions → no footer",
      // so there is nothing to show and clearing the phase is the whole of it.
      const turn = state.currentTurn;
      const stopped = turn ? { ...state, ...stopTurn(state, turn.id) } : state;
      return { ...finaliseTurn(stopped), abortedTurn: true };
    }

    case 'abort-failed': {
      // The turn stays finalised — its partial answer and trail are what the
      // user has already read, and re-opening it would be a second lie. What is
      // undone is the SUPPRESSION: real events land again, so whatever the
      // server is still doing becomes visible instead of silently dropped.
      return {
        ...state,
        abortedTurn: false,
        error: {
          message: `Stop did not reach the server — the turn may still be running. ${action.reason}`,
        },
      };
    }

    case 'undo-turns': {
      const msgs = state.messages;
      let remaining = action.count;
      let end = msgs.length;
      while (end > 0 && remaining > 0) {
        const last = msgs[end - 1];
        if (end >= 2 && last?.role === 'assistant' && msgs[end - 2]?.role === 'user') {
          end -= 2;
          remaining--;
        } else {
          end--;
        }
      }
      return { ...state, messages: msgs.slice(0, end) };
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function ensureTurn(turn: AssistantTurn | null, now: number): AssistantTurn {
  return turn ?? { id: `asst-${now}`, role: 'assistant', blocks: [], timestamp: now };
}

function lastAssistantId(messages: ChatMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role === 'assistant') return message.id;
  }
  return undefined;
}

/**
 * The one terminal transition for an in-flight turn. `done`, `abort-turn` and
 * `error` all end here, so the three endings cannot disagree about what "the
 * turn is over" means: the finished turn moves into `messages`, and every field
 * that describes a turn in flight is cleared — including `phase` and
 * `turnStartedAt`, which is what hands the status line's slot over to the
 * turn's own footer (contract §2/§3).
 *
 * A turn with neither content nor activity is nothing to keep (e.g. SSE
 * replayed a `done` for a turn already in history) — but a TOOL-ONLY turn has
 * zero blocks and a non-empty trail, and dropping that would lose its footer.
 *
 * Callers that end a turn BADLY apply their own account of why first
 * (`stopTurn`, `closeTrail`) and pass the resulting state in, so the trail this
 * reads is already closed. `done` deliberately does not — see the note on its
 * case; a row still running there stays running, and the footer withholds its
 * ✓ rather than the reducer inventing an outcome.
 */
function finaliseTurn(state: ChatState, doneText?: string): ChatState {
  const streamed = state.currentTurn;
  // The answer rule needs the WHOLE streamed text; `streamAnchored` is whether
  // this stream has it.
  const turn =
    streamed && (state.streamAnchored ? withUnstreamedAnswer(streamed, doneText) : streamed);
  const cleared = {
    currentTurn: null,
    isStreaming: false,
    lastStreamEventAt: null,
    currentOp: null,
    phase: null,
    turnStartedAt: null,
    thinking: null,
    runMeta: null,
    streamAnchored: false,
  } as const;
  // A4 — the live turn's run meta follows the turn into history under its
  // FINAL id, so the footer keeps naming what the turn ran on.
  const keepMeta = (finalId: string): Partial<Pick<ChatState, 'turnMeta'>> =>
    state.runMeta ? { turnMeta: { ...state.turnMeta, [finalId]: state.runMeta } } : {};
  if (!turn || (turn.blocks.length === 0 && (state.trail[turn.id]?.length ?? 0) === 0)) {
    return { ...state, ...cleared };
  }

  // Replay defense: if the most recent message in history matches this turn's
  // content, drop the live copy — but move its trail onto the history turn's id
  // first. The live copy is the one with real durations; the persisted rows
  // have none.
  // A returnDirect answer is persisted as its own assistant row after the
  // tool_result (`persistReturnDirect`, packages/core/src/agent-loop/stages/
  // return-direct.ts), so `parseHistory` gives its twin any streamed preamble
  // PLUS the answer as a separate block — the shape `withUnstreamedAnswer`
  // gives the live turn — and this one comparison covers it.
  const last = state.messages[state.messages.length - 1];
  if (last?.role === 'assistant' && turnsMatch(last, turn)) {
    return { ...state, ...rekeyTrail(state, turn.id, last.id), ...keepMeta(last.id), ...cleared };
  }
  // History written before core persisted that row: the twin cannot carry the
  // answer (it exists only as a tool_result row, which `parseHistory` files in
  // the trail), so it matches the turn as it STREAMED. Keep the twin's id, give
  // it the answer — one turn, and it shows what the user was told.
  if (last?.role === 'assistant' && streamed && turn !== streamed && turnsMatch(last, streamed)) {
    const messages = [...state.messages.slice(0, -1), { ...last, blocks: turn.blocks }];
    return {
      ...state,
      messages,
      ...rekeyTrail(state, turn.id, last.id),
      ...keepMeta(last.id),
      ...cleared,
    };
  }

  return { ...state, messages: [...state.messages, turn], ...keepMeta(turn.id), ...cleared };
}

/**
 * The turn with the answer its `done` alone carries appended as its own text
 * block — or unchanged when nothing is owed.
 *
 * A `returnDirect` tool result reaches the turn only as `done.text`, possibly
 * after a preamble the model streamed before the call; in every other turn
 * `done.text` IS the streamed text. `unstreamedAnswer` (@ethosagent/types) is
 * the one rule, applied to the text this turn streamed. A separate block, not
 * an extension of the preamble, because that is how `parseHistory` rebuilds the
 * persisted turn — so the replay defense's `turnsMatch` sees the same shape.
 * Applied only on a stream anchored to the turn's start (`streamAnchored`).
 * Pinned by `__tests__/chat-reducer.test.ts` ('arrives only as `done.text`').
 */
function withUnstreamedAnswer(turn: AssistantTurn, doneText: string | undefined): AssistantTurn {
  const streamed = turn.blocks.map((b) => (b.kind === 'text' ? b.content : '')).join('');
  const answer = unstreamedAnswer(streamed, doneText);
  if (!answer) return turn;
  return { ...turn, blocks: [...turn.blocks, { kind: 'text', content: answer }] };
}

/**
 * The trail half of a turn the USER ended: anything still running is marked
 * failed, and the turn is remembered as stopped so its footer reads
 * `✗ stopped · N actions`.
 *
 * Both of those endings share it — the user pressing Stop, and the user simply
 * asking the next question over the top of a live turn. A turn the SERVER ended
 * badly does not: `error` closes the trail without the stopped marker, because
 * nobody stopped it.
 *
 * Returns only the keys it changes, so the caller can spread it.
 */
function stopTurn(
  state: ChatState,
  turnId: string,
): Pick<ChatState, 'trail' | 'pendingApprovals' | 'stoppedTurnIds'> {
  return {
    ...closeTurn(state, turnId, 'stopped'),
    stoppedTurnIds: state.stoppedTurnIds.includes(turnId)
      ? state.stoppedTurnIds
      : [...state.stoppedTurnIds, turnId],
  };
}

/**
 * A turn that ended without finishing, in both places that outlive it: its
 * unfinished rows settle as failed (`closeTrail`), and the approval requests
 * that belong to it leave the modal queue.
 *
 * The second half is not optional. A call parked on `pending-approval` has an
 * open request in `pendingApprovals`, and once the turn is over nothing is left
 * alive to resolve it — leaving it queued strands the approval modal on screen
 * above a finalised `✗ stopped` turn, with Allow and Deny that answer nobody.
 *
 * `ApprovalRequest` carries no turn id, so the turn's own trail rows are the
 * attribution: a request whose `toolCallId` is a row of THIS turn dies with it,
 * and one that is not is left alone.
 *
 * Returns only the keys it changes, so the caller can spread it.
 */
function closeTurn(
  state: ChatState,
  turnId: string,
  reason: 'stopped' | 'errored',
): Pick<ChatState, 'trail' | 'pendingApprovals'> {
  const owned = new Set(
    (state.trail[turnId] ?? []).flatMap((e) => (e.kind === 'action' ? [e.toolCallId] : [])),
  );
  return {
    trail: closeTrail(state.trail, turnId, reason),
    pendingApprovals: state.pendingApprovals.filter((p) => !owned.has(p.toolCallId)),
  };
}

/**
 * Move a live turn's trail onto the history turn the replay defense kept, and
 * carry the stopped marker with it. Returns only the keys it changes.
 *
 * The history turn's decision rows survive the move. A replayed `decision`
 * event resolves the row that carries its id WHEREVER it lives
 * (`applyTrailEvent`), so on a replay over loaded history it updates the
 * history turn's row in place and never joins the live turn — replacing the
 * history trail wholesale would drop every decision of the turn. Each one the
 * live trail lacks is placed back by the one placement rule.
 */
function rekeyTrail(
  state: ChatState,
  fromTurnId: string,
  toTurnId: string,
): Pick<ChatState, 'trail' | 'stoppedTurnIds'> {
  const { [fromTurnId]: live, ...rest } = state.trail;
  if (!live || live.length === 0)
    return { trail: state.trail, stoppedTurnIds: state.stoppedTurnIds };
  const stoppedTurnIds = state.stoppedTurnIds.includes(fromTurnId)
    ? [...state.stoppedTurnIds.filter((id) => id !== fromTurnId), toTurnId]
    : state.stoppedTurnIds;
  let moved: TrailState = { [toTurnId]: live };
  for (const entry of rest[toTurnId] ?? []) {
    if (entry.kind !== 'decision') continue;
    if (live.some((e) => e.kind === 'decision' && e.id === entry.id)) continue;
    moved = applyTrailEvent(moved, toTurnId, entry.event) ?? moved;
  }
  return { trail: { ...rest, ...moved }, stoppedTurnIds };
}

/**
 * Put restored run anchors at the tail of the transcript: onto the in-flight
 * turn if one is running, else onto the last assistant message, else as a turn
 * of their own so a session whose whole history is a single user message still
 * shows its run.
 *
 * Returns only the keys it changes, so the caller can spread it.
 */
function placeRestoredAnchors(
  state: ChatState,
  anchors: RunBlock[],
  now: number,
): Pick<ChatState, 'messages'> | Pick<ChatState, 'currentTurn'> {
  if (state.currentTurn) {
    return {
      currentTurn: { ...state.currentTurn, blocks: [...state.currentTurn.blocks, ...anchors] },
    };
  }
  const lastIdx = state.messages.length - 1;
  const last = state.messages[lastIdx];
  if (last?.role === 'assistant') {
    const messages = [...state.messages];
    messages[lastIdx] = { ...last, blocks: [...last.blocks, ...anchors] };
    return { messages };
  }
  return {
    messages: [
      ...state.messages,
      { id: `asst-restored-${now}`, role: 'assistant', blocks: anchors, timestamp: now },
    ],
  };
}

const INTERRUPTED_MARKER = '[interrupted]';

/**
 * Mark reply text that was cut off before it finished.
 *
 * ONE marker convention for the whole app. It lives here rather than beside the
 * voice call state machine because BOTH transcripts need it and only one of them
 * can own it: the spoken transcript (`features/voice/voice-call-reducer.ts`,
 * which re-exports this) and the chat transcript below. Two spellings of the
 * same fact would be worse than the coupling.
 */
export function markInterrupted(text: string): string {
  return text.includes(INTERRUPTED_MARKER) ? text : `${text} ${INTERRUPTED_MARKER}`.trim();
}

/**
 * A new user message arriving while an assistant turn is still in flight.
 *
 * The partial answer is KEPT, marked `[interrupted]` — the same convention
 * barge-in already uses for the spoken transcript (DESIGN.md: "the line stays in
 * the transcript marked `[interrupted]`"). Discarding it, which is what this
 * used to do, throws away text the user has already READ: talk-mode's second
 * question arrives here as an ordinary `sendMessage`, so the answer being
 * watched simply vanished and the two questions closed up next to each other.
 *
 * A turn with neither blocks nor a trail has nothing to keep and is dropped —
 * the same guard `done` uses, and what keeps a late `done` from appending a
 * second copy of a turn already committed here. A turn cut off mid-tool-call
 * HAS a trail, so it is kept: its footer is the record that something started
 * and did not finish.
 */
function keepInterruptedTurn(
  messages: ChatMessage[],
  turn: AssistantTurn | null,
  hasTrail: boolean,
): ChatMessage[] {
  if (!turn || (turn.blocks.length === 0 && !hasTrail)) return messages;
  const last = turn.blocks[turn.blocks.length - 1];
  // The marker rides the trailing sentence when there is one. A turn cut off
  // mid-tool-call has no sentence to mark, and a bare marker block is still the
  // honest thing to show: something was started and did not finish.
  const blocks: AssistantBlock[] =
    last?.kind === 'text'
      ? [...turn.blocks.slice(0, -1), { kind: 'text', content: markInterrupted(last.content) }]
      : [...turn.blocks, { kind: 'text', content: INTERRUPTED_MARKER }];
  return [...messages, { ...turn, blocks }];
}

function dedupeApproval(current: ApprovalRequest[], next: ApprovalRequest): ApprovalRequest[] {
  if (current.some((p) => p.approvalId === next.approvalId)) return current;
  return [...current, next];
}

/**
 * Append a sibling block to the last turn (currentTurn first, else last
 * assistant message) — where the tool that produced it was running.
 */
function appendSiblingBlock(
  state: ChatState,
  sibling: ImageBlock | HtmlBlock | PdfBlock | CardBlock | DesktopFrameBlock,
): ChatState {
  if (state.currentTurn) {
    return {
      ...state,
      currentTurn: {
        ...state.currentTurn,
        blocks: [...state.currentTurn.blocks, sibling],
      },
    };
  }
  const lastIdx = state.messages.length - 1;
  const last = state.messages[lastIdx];
  if (last?.role === 'assistant') {
    const newMessages = [...state.messages];
    newMessages[lastIdx] = { ...last, blocks: [...last.blocks, sibling] };
    return { ...state, messages: newMessages };
  }
  return state;
}

/** Two turns match when they hold the same blocks — same kinds in order, same
 *  text, same artifact ids. Used by the `done` replay defense. Tool calls are
 *  deliberately absent: they are not blocks any more, and the live turn and its
 *  persisted twin must still match. */
function turnsMatch(a: AssistantTurn, b: AssistantTurn): boolean {
  if (a.blocks.length !== b.blocks.length) return false;
  for (let i = 0; i < a.blocks.length; i++) {
    const x = a.blocks[i];
    const y = b.blocks[i];
    if (!x || !y) return false;
    if (x.kind !== y.kind) return false;
    if (x.kind === 'text' && y.kind === 'text' && x.content !== y.content) return false;
    if (x.kind === 'image' && y.kind === 'image' && x.toolCallId !== y.toolCallId) return false;
    if (x.kind === 'html' && y.kind === 'html' && x.toolCallId !== y.toolCallId) return false;
    if (x.kind === 'pdf' && y.kind === 'pdf' && x.toolCallId !== y.toolCallId) return false;
    if (x.kind === 'card' && y.kind === 'card' && x.toolCallId !== y.toolCallId) return false;
    if (x.kind === 'desktop_frame' && y.kind === 'desktop_frame' && x.toolCallId !== y.toolCallId)
      return false;
  }
  return true;
}

/**
 * The voice-origin annotation as the agent loop persists it, matched as a whole
 * block: the self-closing tag on its own line, the single instruction line that
 * follows it, and the blank line separating it from whatever comes next.
 *
 * Producer: `buildVoiceOriginAnnotation` in `packages/core/src/voice-origin.ts`
 * (baked into `content` by `stages/context-assembly.ts`). The instruction is
 * one line with no internal newline, which is what lets `[^\n]*` bound it;
 * `packages/core/src/__tests__/voice-origin-annotation.test.ts` pins that shape
 * so the producer cannot drift away from this matcher.
 *
 * Anchored to a block boundary (start of string, or a blank line) so prose that
 * merely mentions the tag is left alone.
 */
const VOICE_ORIGIN_BLOCK = new RegExp(
  `(^|\\n\\n)<${VOICE_ORIGIN_TAG}(?:\\s[^\\n>]*)?/>\\n[^\\n]*(\\n\\n|$)`,
);

/**
 * Split a stored user message into its displayable text and whether it was
 * spoken.
 *
 * History replays `content` exactly as the agent loop persisted it, annotations
 * and all. The voice-origin block is plumbing for the model, not something the
 * user typed, so it comes out of the bubble — but the FACT it carried does not
 * get thrown away with it: it comes back as `origin`, which is what the mono
 * `voice` marker renders from. That is the invariant the whole feature rests
 * on — the transcript never erases the audio marker.
 *
 * The `<attachments>` annotation leaks the same way and is deliberately left
 * alone: it is W3.2's contract, not this change's, and stripping it here would
 * be a silent second decision.
 */
export function parseUserContent(content: string): { text: string; origin?: 'voice' } {
  const match = VOICE_ORIGIN_BLOCK.exec(content);
  if (!match) return { text: content };
  // Removing a middle block would fuse its neighbours; keep one separator.
  // At either end there is no neighbour, so the separator goes too.
  const joiner = match[1] && match[2] ? '\n\n' : '';
  return { text: content.replace(VOICE_ORIGIN_BLOCK, joiner), origin: 'voice' };
}

/**
 * Reconstruct an interleaved history from the server's flat StoredMessage
 * stream. The agent loop persists each LLM iteration as a separate
 * assistant row (with its tool_use blocks attached) followed by the
 * tool_result rows it produced. We collapse those into a single
 * AssistantTurn per logical user→done cycle so the UI matches what the
 * user actually saw stream.
 *
 * ONE walk produces two things, because only this walk has both: the visible
 * `messages`, and the `trail` those turns' footers render. Tool calls are not
 * blocks any more (contract §1), and the durations/results a trail row wants
 * live on the stored rows rather than on the parsed messages — so a separate
 * `deriveTrailsFromHistory(messages)` could not recover them.
 *
 * `cards` are the envelopes the session replayed alongside the messages; each
 * one is placed where the tool call that emitted it sat.
 *
 * `decisions` are the persisted decision rows (plan decision-provider-personality
 * §15.5). Each is replayed through `applyTrailEvent` — the same transition the
 * live event takes — into the turn it anchors to: its call (approver /
 * injection) or, for the router, the turn whose messages carry its `traceId`.
 */
function parseHistory(
  stored: StoredMessage[],
  cards: SessionCard[] = [],
  decisions: SessionDecision[] = [],
): { messages: ChatMessage[]; trail: TrailState } {
  const ui: ChatMessage[] = [];
  const trail: TrailState = {};
  // Where each replayed tool call sat in its turn. With tool blocks gone there
  // is no anchor block to search for, so the position is recorded as the walk
  // passes it and kept correct as cards are spliced in.
  const anchors = new Map<string, CardAnchor>();
  const actionsById = new Map<string, TrailAction>();
  // Which assistant turn each trace's messages landed in — the router
  // decision's only anchor. A user row's trace carries to the turn it opens.
  const turnByTrace = new Map<string, string>();
  let pendingTrace: string | undefined;
  let current: AssistantTurn | null = null;
  let entries: TrailEntry[] = [];

  const flush = () => {
    // A tool-only turn has no blocks and is still a turn — its trail is the
    // whole record of it.
    if (current && (current.blocks.length > 0 || entries.length > 0)) {
      ui.push(current);
      if (entries.length > 0) trail[current.id] = entries;
    }
    current = null;
    entries = [];
  };

  for (const m of stored) {
    if (m.role === 'user') {
      flush();
      pendingTrace = m.traceId;
      const { text, origin } = parseUserContent(m.content);
      ui.push({
        id: m.id,
        role: 'user',
        content: text,
        timestamp: new Date(m.timestamp).getTime(),
        ...(origin ? { origin } : {}),
      });
      continue;
    }

    if (m.role === 'user_steer') {
      // A steer does NOT close the turn: it was folded into the running turn,
      // so the rows after it belong to the same turn and the same trail. The
      // turn is pushed at the next flush, which puts it after the steer — the
      // order live renders it in (`steer-user-message` appends the steer while
      // the in-flight turn stays at the bottom). One trail, two renderers.
      // No parseUserContent here: a steer is persisted as the raw steer text
      // (`stages/tool-processing.ts`) and never carries an annotation.
      ui.push({
        id: m.id,
        role: 'user',
        content: m.content,
        timestamp: new Date(m.timestamp).getTime(),
        isSteer: true,
      });
      continue;
    }

    if (m.role === 'assistant') {
      if (!current) {
        current = {
          id: m.id,
          role: 'assistant',
          blocks: [],
          timestamp: new Date(m.timestamp).getTime(),
        };
        if (pendingTrace !== undefined) turnByTrace.set(pendingTrace, m.id);
        pendingTrace = undefined;
      }
      const turn = current;
      if (m.traceId !== undefined && !turnByTrace.has(m.traceId)) {
        turnByTrace.set(m.traceId, turn.id);
      }
      // Item 7 — a provider-side compaction row renders as its one-line
      // marker; the summary under it is context for the model, not the chat.
      if (m.toolName === COMPACTION_ROW_TOOL_NAME) {
        turn.blocks.push({ kind: 'text', content: COMPACTION_MARKER });
        continue;
      }
      const text = m.content.trim();
      if (text !== '') {
        turn.blocks.push({ kind: 'text', content: m.content });
      }
      if (m.toolCalls && m.toolCalls.length > 0) {
        for (const tc of m.toolCalls) {
          const action: TrailAction = {
            kind: 'action',
            toolCallId: tc.id,
            toolName: tc.name,
            args: tc.input,
            // Opened as `unrecorded`: the assistant row records that the call
            // was MADE, not how it went. The matching `tool_result` row below
            // settles it from its persisted `isError` flag, and a row written
            // before that flag existed leaves it `unrecorded` — which is still
            // the honest answer for pre-migration history. A live `tool_end`
            // flips it either way. No duration is persisted, which is why the
            // row renders `—`.
            status: 'unrecorded',
          };
          entries.push(action);
          actionsById.set(tc.id, action);
          anchors.set(tc.id, { turn, index: turn.blocks.length });
        }
      }
      continue;
    }

    if (m.role === 'tool_result') {
      // Hydrate the matching trail action's result. Skip if we somehow have a
      // tool_result before any assistant message — shouldn't happen but be
      // defensive.
      if (!current || !m.toolCallId) continue;
      const action = actionsById.get(m.toolCallId);
      if (!action) continue;
      action.result = m.content;
      // Absent (pre-migration row) leaves the row `unrecorded`; painting a ✓
      // on it would fabricate assurance the wire never carried (contract §3).
      if (m.isError !== undefined) action.status = m.isError ? 'failed' : 'ok';
    }

    // role === 'system' — skip in the chat surface.
  }
  flush();
  insertReplayedCards(ui, cards, anchors);
  return { messages: ui, trail: replayDecisions(trail, decisions, turnByTrace) };
}

/**
 * Place persisted decision rows, oldest first, through the live transition.
 *
 * A row anchored by its call finds its turn inside `applyTrailEvent`. A router
 * row (no call) goes to the turn whose messages carry its trace. A router row
 * with no trace, or whose trace no loaded message carries, is DROPPED: that is
 * the known limit in plan decision-provider-personality §15.5 (an untraced
 * turn's router row has no anchor on reload), and appending it to some other
 * turn would put a decision under an answer it did not shape.
 */
function replayDecisions(
  trail: TrailState,
  decisions: SessionDecision[],
  turnByTrace: Map<string, string>,
): TrailState {
  let next = trail;
  for (const row of [...decisions].sort((a, b) => a.seq - b.seq)) {
    const trace = row.event.traceId;
    const turnId = trace !== undefined ? (turnByTrace.get(trace) ?? '') : '';
    next = applyTrailEvent(next, turnId, row.event) ?? next;
  }
  return next;
}

/**
 * Whether the newest page of history starts inside `messages` — the same check
 * `history-newest-merged` makes, so the hook can tell whether its paging cursor
 * survives the merge (it does only when older loaded pages are kept). `null`
 * for a page with nothing to show.
 */
export function newestPageIsContiguous(
  messages: ChatMessage[],
  stored: StoredMessage[],
): boolean | null {
  const first = parseHistory(stored).messages[0];
  if (!first) return null;
  return messages.some((m) => m.id === first.id);
}

/** Where a replayed card goes, and which turn it goes into. */
interface CardAnchor {
  turn: AssistantTurn;
  index: number;
}

/**
 * Place each replayed card where the tool call that emitted it ran, so a
 * reloaded turn reads in the same order it streamed. Cards are applied in `seq`
 * order and mutate the freshly-built turns from `parseHistory` in place.
 *
 * No matching tool call is a defect upstream, not a reason to lose the card:
 * it lands at the end of the last assistant turn instead.
 */
function insertReplayedCards(
  ui: ChatMessage[],
  cards: SessionCard[],
  anchors: Map<string, CardAnchor>,
): void {
  for (const entry of [...cards].sort((a, b) => a.seq - b.seq)) {
    const block: CardBlock = {
      kind: 'card',
      toolCallId: entry.toolCallId,
      card: entry.envelope,
    };
    const anchor = anchors.get(entry.toolCallId);
    if (anchor) {
      // Step past cards already placed for this call so `seq` order survives.
      let at = anchor.index;
      while (anchor.turn.blocks[at]?.kind === 'card') at++;
      anchor.turn.blocks.splice(at, 0, block);
      // Every later anchor in the same turn just shifted right by one.
      for (const other of anchors.values()) {
        if (other.turn === anchor.turn && other.index > at) other.index++;
      }
      continue;
    }
    for (let i = ui.length - 1; i >= 0; i--) {
      const message = ui[i];
      if (message?.role === 'assistant') {
        message.blocks.push(block);
        break;
      }
    }
  }
}
