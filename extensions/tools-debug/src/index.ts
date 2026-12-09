import {
  INCOGNITO_REFUSAL,
  isIncognitoSession,
  isMissionSessionKey,
  MISSION_SESSION_REFUSAL,
  type PrivateChatSet,
  turnWasShared,
} from '@ethosagent/core';
import type {
  ObservabilityStore,
  SessionStore,
  StoredMessage,
  Tool,
  ToolResult,
  Trace,
} from '@ethosagent/types';

export interface DebugToolsDeps {
  sessionStore: SessionStore;
  /**
   * `gateway.private_chats`: a listed room's session is not shared for
   * `get_session_events`. Absent → every group lane is shared.
   */
  privateChats?: PrivateChatSet;
  observabilityStore?: ObservabilityStore;
  readRecentErrors?: (
    limit: number,
  ) => Array<{ ts: string; message: string; stack?: string; context?: string }>;
}

export interface DiagnoseToolDeps {
  /**
   * The runtime diagnosis for ONE personality (`diagnoseRuntime`, packages/wiring/src/runtime-diagnostics.ts,
   * injected by wiring: extensions cannot import it). Opaque here: the tool only serialises it.
   */
  diagnose(personalityId: string): Promise<unknown>;
}

export interface ApplyRemedyIO {
  signal: AbortSignal;
  /** Progress for the USER (`audience: 'user'`), e.g. a pull's layer lines. */
  onProgress(message: string): void;
}

export type ApplyRemedyOutcome =
  | { ok: true; output: string }
  | {
      ok: false;
      output: string /** True when the id is not an applicable fixer (nothing ran). */;
      refused?: boolean;
    };

export interface ApplyRemedyToolDeps {
  /**
   * Runs the fixer registered for `id` (`REMEDY_FIXERS`, packages/wiring/src/remedy-fixers.ts,
   * injected by wiring: extensions cannot import it). The ONLY thing this tool hands it is the id:
   * the command is rebuilt from config on the wiring side, never from tool args.
   */
  apply(id: string, io: ApplyRemedyIO): Promise<ApplyRemedyOutcome>;
}

function summarizeContent(content: string, maxLen = 200): string {
  if (content.length <= maxLen) return content;
  return `${content.slice(0, maxLen)}…`;
}

function formatMessage(msg: StoredMessage) {
  return {
    id: msg.id,
    role: msg.role,
    content: summarizeContent(msg.content),
    toolCallId: msg.toolCallId,
    toolName: msg.toolName,
    toolCalls: msg.toolCalls,
    timestamp: msg.timestamp.toISOString(),
  };
}

// ---------------------------------------------------------------------------
// get_session_events
// ---------------------------------------------------------------------------

function buildGetSessionEvents(deps: DebugToolsDeps): Tool {
  return {
    name: 'get_session_events',
    description:
      'Retrieve messages from a session for debugging. Returns role, content summary, tool calls, and timestamps.',
    toolset: 'debug',
    maxResultChars: 20_000,
    capabilities: {},
    async execute(args, ctx): Promise<ToolResult> {
      const { sessionId, limit, eventTypes } = args as {
        sessionId: string;
        limit?: number;
        eventTypes?: string[];
      };

      if (!sessionId) {
        return { ok: false, error: 'sessionId is required', code: 'input_invalid' };
      }

      try {
        // G1-8 (plan personality-memory-boundary): a shared room's transcript
        // is not handed to another session — a private caller (a dream, an
        // owner DM) could carry it into private memory. The caller's own
        // session is its own context already. `turnWasShared`
        // (packages/core/src/chat-audience.ts) covers the sticky stamp,
        // pre-upgrade group lane keys and a non-owner DM (the D8 marker).
        // Pinned by
        // extensions/tools-debug/src/__tests__/get-session-events.test.ts.
        if (sessionId !== ctx.sessionId) {
          const target = await deps.sessionStore.getSession(sessionId);
          // D11 (plan incognito-sessions): checked before `turnWasShared`, which
          // is also true for incognito, so the specific wording wins.
          if (target && isIncognitoSession(target)) {
            return {
              ok: false,
              error: INCOGNITO_REFUSAL,
              code: 'not_available',
            };
          }
          // Checked before `turnWasShared`, which is also true for a mission key: say what it is.
          if (target && isMissionSessionKey(target.key)) {
            return {
              ok: false,
              error: MISSION_SESSION_REFUSAL,
              code: 'not_available',
            };
          }
          if (target && turnWasShared(target, deps.privateChats)) {
            return {
              ok: false,
              error:
                "That session is a shared room (group chat or channel) or another person's DM; its messages are only readable from inside it.",
              code: 'not_available',
            };
          }
        }
        const messages = await deps.sessionStore.getMessages(sessionId, {
          limit: limit ?? 50,
        });

        const filtered = eventTypes
          ? messages.filter((m) => eventTypes.includes(m.role))
          : messages;

        return { ok: true, value: JSON.stringify(filtered.map(formatMessage), null, 2) };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          code: 'execution_failed',
        };
      }
    },
    schema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session ID to inspect' },
        limit: {
          type: 'number',
          description: 'Maximum number of messages to return (default 50)',
        },
        eventTypes: {
          type: 'array',
          items: { type: 'string' },
          description: "Filter by message role (e.g. ['tool_result', 'assistant'])",
        },
      },
      required: ['sessionId'],
    },
  };
}

// ---------------------------------------------------------------------------
// get_observability
// ---------------------------------------------------------------------------

function getTracesBySession(store: ObservabilityStore, sessionId: string, limit: number): Trace[] {
  const recent = store.getRecentTraces(200);
  return recent.filter((t) => t.sessionId === sessionId).slice(0, limit);
}

function buildGetObservability(deps: DebugToolsDeps): Tool {
  return {
    name: 'get_observability',
    description:
      'Query observability data (traces, spans, or events) for a session. Useful for debugging performance and tool execution.',
    toolset: 'debug',
    maxResultChars: 30_000,
    capabilities: {},
    async execute(args, _ctx): Promise<ToolResult> {
      const { sessionId, kind, limit } = args as {
        sessionId: string;
        kind: 'traces' | 'spans' | 'events';
        limit?: number;
      };

      if (!sessionId) {
        return { ok: false, error: 'sessionId is required', code: 'input_invalid' };
      }
      if (!kind) {
        return { ok: false, error: 'kind is required', code: 'input_invalid' };
      }

      if (!deps.observabilityStore) {
        return {
          ok: false,
          error: 'Observability store not available',
          code: 'not_available',
        };
      }

      const store = deps.observabilityStore;
      const cap = limit ?? 50;

      try {
        if (kind === 'traces') {
          const traces = getTracesBySession(store, sessionId, cap);
          return { ok: true, value: JSON.stringify(traces, null, 2) };
        }

        const traces = getTracesBySession(store, sessionId, cap);
        const traceIds = traces.map((t) => t.traceId);

        if (kind === 'spans') {
          const spans = traceIds.flatMap((id) => store.getSpans(id));
          return { ok: true, value: JSON.stringify(spans, null, 2) };
        }

        const events = traceIds.flatMap((id) => store.getEvents({ traceId: id, limit: cap }));
        return { ok: true, value: JSON.stringify(events, null, 2) };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          code: 'execution_failed',
        };
      }
    },
    schema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session ID to query' },
        kind: {
          type: 'string',
          enum: ['traces', 'spans', 'events'],
          description: 'Type of observability data to retrieve',
        },
        limit: {
          type: 'number',
          description: 'Maximum number of results (default 50)',
        },
      },
      required: ['sessionId', 'kind'],
    },
  };
}

// ---------------------------------------------------------------------------
// get_error_log
// ---------------------------------------------------------------------------

function buildGetErrorLog(deps: DebugToolsDeps): Tool {
  return {
    name: 'get_error_log',
    description:
      'Retrieve recent errors from the error log. Useful for diagnosing crashes or unexpected failures.',
    toolset: 'debug',
    maxResultChars: 10_000,
    capabilities: {},
    async execute(args, _ctx): Promise<ToolResult> {
      if (!deps.readRecentErrors) {
        return {
          ok: false,
          error: 'Error log not available',
          code: 'not_available',
        };
      }

      const { limit } = args as { limit?: number };

      try {
        const errors = deps.readRecentErrors(limit ?? 20);
        return { ok: true, value: JSON.stringify(errors, null, 2) };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          code: 'execution_failed',
        };
      }
    },
    schema: {
      type: 'object',
      properties: {
        limit: {
          type: 'number',
          description: 'Number of recent errors to return (default 20)',
        },
      },
      required: [],
    },
  };
}

// ---------------------------------------------------------------------------
// diagnose (plan actionable-failures §4.7, D9) — replaces the dead `run_doctor`
// ---------------------------------------------------------------------------

/**
 * Read-only: it calls the injected function and nothing else, and reports only the CALLING
 * personality's runtime (`ctx.personalityId`, never an argument). `alwaysInclude` so a personality
 * whose toolset omits `debug` (the incident's swing-trader) still has it. Registered by
 * packages/wiring/src/compose-tools.ts outside the `isDebugSession` gate; pinned by
 * extensions/tools-debug/src/__tests__/diagnose.test.ts and
 * packages/wiring/src/__tests__/diagnose-wiring.test.ts.
 */
function buildDiagnoseTool(deps: DiagnoseToolDeps): Tool {
  return {
    name: 'diagnose',
    description:
      'Diagnose where your commands run and whether the sandbox works: execution backend, visible mounts, ' +
      'Docker daemon and image checks, each with the fix when Ethos knows it. Read-only; takes no arguments. ' +
      'Call it when a tool fails with a sandbox or Docker error.',
    toolset: 'debug',
    alwaysInclude: true,
    // Relays `docker info` stderr and backend error text, which Ethos did not author.
    outputIsUntrusted: true,
    maxResultChars: 10_000,
    capabilities: {},
    async execute(_args, ctx): Promise<ToolResult> {
      if (!ctx.personalityId) {
        return { ok: false, error: 'No calling personality to diagnose', code: 'input_invalid' };
      }
      try {
        const result = await deps.diagnose(ctx.personalityId);
        return { ok: true, value: JSON.stringify(result, null, 2) };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          code: 'execution_failed',
        };
      }
    },
    schema: {
      type: 'object',
      properties: {},
      required: [],
    },
  };
}

// ---------------------------------------------------------------------------
// apply_remedy (plan actionable-failures §4.8, D6/D8)
// ---------------------------------------------------------------------------

/**
 * Applies ONE named fix. The guarantee that a human approves every call is NOT made here: it holds
 * only on a host that (1) registers this tool, which compose-tools does solely when the host passes
 * `remedyApply` (`ethos serve` and the desktop serve), and (2) gates `before_tool_call`: the danger
 * predicate flags it in every mode (`ALWAYS_HUMAN_TOOLS`, packages/wiring/src/danger-predicate.ts;
 * pinned by __tests__/danger-predicate-always-human.test.ts) and the web approval hook forces
 * `hardline: true` and shows the command (apps/web-api/src/services/approval-hook.ts; pinned by its
 * test). Core does not enforce `requiresApproval` (plan K11). Excluded from initiative and shared turns
 * (INITIATIVE_NEVER_TOOLS, SHARED_AUDIENCE_EXCLUDED_TOOLS), and a plugin cannot take the name
 * (DefaultToolRegistry.register). `alwaysInclude` for the same reason as `diagnose` (D9): the
 * personality that hits the failure rarely lists a debug tool.
 */
const PROGRESS_MIN_INTERVAL_MS = 1_000;

function buildApplyRemedyTool(deps: ApplyRemedyToolDeps): Tool {
  return {
    name: 'apply_remedy',
    description:
      'Apply a fix named in an [ethos remedy ...] block, by its id. Takes ONLY the id; the command is ' +
      'fixed by Ethos from its config, never from you. The user is asked to approve every call. ' +
      'Use it only when a remedy block offers it.',
    toolset: 'debug',
    alwaysInclude: true,
    requiresApproval: true,
    maxResultChars: 4_000,
    capabilities: {},
    async execute(args, ctx): Promise<ToolResult> {
      const id = (args as { id?: unknown } | null | undefined)?.id;
      if (typeof id !== 'string' || id === '') {
        return { ok: false, error: 'id is required (the remedy id)', code: 'input_invalid' };
      }
      // User-audience progress, at most one line a second; the last line is always shown.
      let lastEmitAt = 0;
      let held: string | undefined;
      const emit = (message: string): void =>
        ctx.emit({ type: 'progress', toolName: 'apply_remedy', message, audience: 'user' });
      try {
        const outcome = await deps.apply(id, {
          signal: ctx.abortSignal,
          onProgress: (message) => {
            const now = Date.now();
            if (now - lastEmitAt >= PROGRESS_MIN_INTERVAL_MS) {
              lastEmitAt = now;
              held = undefined;
              emit(message);
            } else {
              held = message;
            }
          },
        });
        if (held !== undefined) emit(held);
        if (outcome.ok) return { ok: true, value: outcome.output };
        return {
          ok: false,
          error: outcome.output,
          code: outcome.refused ? 'not_available' : 'execution_failed',
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          code: 'execution_failed',
        };
      }
    },
    schema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The remedy id from the [ethos remedy <id> ...] block' },
      },
      required: ['id'],
    },
  };
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function buildDebugTools(deps: DebugToolsDeps): Tool[] {
  return [buildGetSessionEvents(deps), buildGetObservability(deps), buildGetErrorLog(deps)];
}

export {
  buildApplyRemedyTool,
  buildDiagnoseTool,
  buildGetErrorLog,
  buildGetObservability,
  buildGetSessionEvents,
};
