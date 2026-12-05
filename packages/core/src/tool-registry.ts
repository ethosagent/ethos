import type {
  PersonalityConfig,
  Tool,
  ToolCapabilities,
  ToolContext,
  ToolExecuteRequest,
  ToolFilterOpts,
  ToolReducerContext,
  ToolRegistry,
  ToolResult,
  ToolResultReducer,
  ToolResultReducerRegistry,
  ToolTransport,
} from '@ethosagent/types';
import { RESERVED_BUILTIN_TOOL_NAMES } from './agent-loop/tool-remedy';
import type { CapabilityBackends } from './capability-resolver';
import type { CapabilityValidationError } from './capability-validator';
import { validateRegistration } from './capability-validator';
import type { LocalToolTransportLiveCtx } from './local-tool-transport';
import { LocalToolTransport } from './local-tool-transport';

function needsBackends(caps: ToolCapabilities | undefined): boolean {
  if (!caps) return false;
  return !!(
    caps.network ||
    caps.secrets ||
    caps.storage ||
    caps.fs_reach ||
    caps.process ||
    caps.attachments
  );
}

interface ToolEntry {
  tool: Tool;
  pluginId?: string;
}

/** Extract MCP server name from `mcp__<server>__<tool>` naming convention. */
function mcpServerName(toolName: string): string | undefined {
  if (!toolName.startsWith('mcp__')) return undefined;
  return toolName.split('__')[1];
}

/** Returns true when a tool passes the surface exclusion + MCP server + plugin filters. */
function passesFilter(entry: ToolEntry, filterOpts: ToolFilterOpts | undefined): boolean {
  if (!filterOpts) return true;

  const { allowedMcpServers, allowedPlugins, allowedMcpTools, excludeTools } = filterOpts;
  const toolName = entry.tool.name;

  // Surface gate: strictly stronger than the toolset gate. It applies to every
  // tool — built-in, MCP, plugin — and defeats `alwaysInclude`, because it
  // expresses what the surface cannot render, not what the personality may use.
  if (excludeTools?.includes(toolName)) return false;

  // MCP server gate (configured names resolve through `mcpServerSegment`, end of file).
  if (allowedMcpServers !== undefined) {
    const server = mcpServerName(toolName);
    if (server !== undefined && !listsServer(allowedMcpServers, server)) return false;
  }

  // Per-tool MCP gate: after the server-level gate passes, check tool-level allowlist.
  if (allowedMcpTools !== undefined) {
    const server = mcpServerName(toolName);
    if (server !== undefined) {
      const entry = allowedToolsFor(allowedMcpTools, server);
      if (entry !== undefined) {
        // Extract bare tool name: mcp__linear__list_issues -> list_issues
        const bareName = toolName.split('__').slice(2).join('__');
        if (!listsTool(entry, bareName, toolName)) return false;
      }
    }
  }

  // Plugin gate: plugin tools only appear when their plugin is in the allowlist.
  if (allowedPlugins !== undefined && entry.pluginId !== undefined) {
    if (!allowedPlugins.includes(entry.pluginId)) return false;
  }

  return true;
}

function safeReduce(r: ToolResultReducer, result: ToolResult, ctx: ToolReducerContext): ToolResult {
  try {
    return r.reduce(result, ctx);
  } catch {
    return result;
  }
}

/**
 * The one wording for a tool call refused because its turn was aborted before
 * it ran. Written by `executeParallel`'s pre-dispatch refusal below, by
 * `processTools`'s per-call abort check, and by `persistAbortedToolCalls`
 * (agent-loop/stages/tool-processing.ts, agent-loop/stages/tool-rejection.ts).
 */
export const ABORTED_TOOL_RESULT = 'Aborted — the turn was cancelled before this tool ran.';

const DEFAULT_CACHE_TTL_MS = 300_000;
const MAX_CACHE_ENTRIES = 1000;

interface CacheEntry {
  result: ToolResult;
  expiresAt: number | null;
}

export class DefaultToolRegistry implements ToolRegistry {
  private readonly tools = new Map<string, ToolEntry>();
  private readonly resultCache = new Map<string, CacheEntry>();
  private readonly backends?: CapabilityBackends;
  private readonly reducers?: ToolResultReducerRegistry;
  private readonly transport: ToolTransport;
  /**
   * The transport this registry built for itself when none was injected. Kept
   * typed so `executeParallel` can hand it each batch's live state as an
   * argument (`executeWithLive`) — there is no registry-level live slot for a
   * concurrent batch to overwrite. An injected transport gets the serializable
   * request only; live state does not cross a transport the registry did not
   * build.
   */
  private readonly localTransport?: LocalToolTransport;

  constructor(
    backends?: CapabilityBackends,
    reducers?: ToolResultReducerRegistry,
    transport?: ToolTransport,
  ) {
    this.backends = backends;
    this.reducers = reducers;
    if (transport) {
      this.transport = transport;
    } else {
      this.localTransport = new LocalToolTransport((name) => this.tools.get(name)?.tool, backends);
      this.transport = this.localTransport;
    }
  }

  private cacheGet(tool: Tool, args: unknown, ctx: ToolContext): ToolResult | null {
    if (!tool.cache) return null;
    const opts = tool.cache === true ? {} : tool.cache;
    const keyPart = opts.keyFn ? opts.keyFn(args) : JSON.stringify(args);
    const key = `${tool.name}:${ctx.sessionId}:${ctx.personalityId ?? ''}:${keyPart}`;
    const entry = this.resultCache.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && Date.now() > entry.expiresAt) {
      this.resultCache.delete(key);
      return null;
    }
    return entry.result;
  }

  private cacheSet(tool: Tool, args: unknown, result: ToolResult, ctx: ToolContext): void {
    if (!tool.cache) return;
    const opts = tool.cache === true ? {} : tool.cache;
    const keyPart = opts.keyFn ? opts.keyFn(args) : JSON.stringify(args);
    const key = `${tool.name}:${ctx.sessionId}:${ctx.personalityId ?? ''}:${keyPart}`;
    const ttl = opts.ttlMs ?? DEFAULT_CACHE_TTL_MS;
    const expiresAt = Date.now() + ttl;
    this.resultCache.set(key, { result, expiresAt });
    if (this.resultCache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.resultCache.keys().next().value;
      if (oldest !== undefined) {
        this.resultCache.delete(oldest);
      }
    }
  }

  register(tool: Tool, opts?: { pluginId?: string }): void {
    // A4 — `_`-prefixed names are reserved for loop-emitted notices
    // (`toolName: '_loop'` retry/fallback progress, `'_watcher'` halts in
    // agent-loop.ts). Refusing them here means no tool or plugin can
    // impersonate the loop in a renderer keyed on the prefix.
    if (tool.name.startsWith('_')) {
      throw new Error(
        `Tool name "${tool.name}" is reserved: names starting with "_" are loop-emitted notices and cannot be registered.`,
      );
    }
    // Reserved built-ins (plan actionable-failures §4.8): the approval hook's fix description and the
    // `Auto-apply` gate both resolve `apply_remedy` BY NAME, so a plugin must never be able to take it.
    // Pinned by __tests__/tool-registry-reserved.test.ts.
    if (opts?.pluginId !== undefined && RESERVED_BUILTIN_TOOL_NAMES.includes(tool.name)) {
      throw new Error(
        `Tool name "${tool.name}" is reserved for a built-in tool and cannot be registered by a plugin.`,
      );
    }
    this.tools.set(tool.name, { tool, pluginId: opts?.pluginId });
  }

  /**
   * Validate every tool reachable for this personality (per
   * `toolNamesForPersonality`) against the personality's policy. Only
   * the tools the personality could actually call are checked — a
   * personality that doesn't list `web_search` in its toolset does not
   * fail because `web_search` declared `api.exa.ai` that's missing from
   * `network.allow`.
   */
  validateToolsForPersonality(personality: PersonalityConfig): CapabilityValidationError[] {
    const reach = this.toolNamesForPersonality(personality);
    const errors: CapabilityValidationError[] = [];
    for (const entry of this.tools.values()) {
      if (!reach.has(entry.tool.name)) continue;
      errors.push(...validateRegistration(entry.tool, personality));
    }
    return errors;
  }

  registerAll(tools: Tool[]): void {
    for (const tool of tools) {
      this.register(tool);
    }
  }

  unregister(name: string): void {
    this.tools.delete(name);
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name)?.tool;
  }

  getAvailable(): Tool[] {
    return [...this.tools.values()]
      .filter((e) => !e.tool.isAvailable || e.tool.isAvailable())
      .map((e) => e.tool);
  }

  getForToolset(toolset: string): Tool[] {
    return this.getAvailable().filter((t) => t.toolset === toolset);
  }

  /** v2.2 — Return the plugin id that registered a tool, if any. */
  getPluginId(name: string): string | undefined {
    return this.tools.get(name)?.pluginId;
  }

  toDefinitions(allowedTools?: string[], filterOpts?: ToolFilterOpts) {
    const entries = [...this.tools.values()].filter(
      (e) => !e.tool.isAvailable || e.tool.isAvailable(),
    );

    const filtered = entries.filter((e) => {
      // Toolset (allowedTools) gates BUILT-IN tools by exact name match. MCP and
      // plugin tools are gated separately via passesFilter() — their names are
      // dynamic, so requiring users to enumerate them in toolset.yaml is
      // unworkable. (mcp_servers / plugins allowlists are the gates for those.)
      const isMcpOrPluginTool = e.tool.name.startsWith('mcp__') || e.pluginId !== undefined;
      if (
        !isMcpOrPluginTool &&
        !e.tool.alwaysInclude &&
        allowedTools &&
        !allowedTools.includes(e.tool.name)
      )
        return false;
      return passesFilter(e, filterOpts);
    });

    return filtered.map((e) => ({
      name: e.tool.name,
      description: e.tool.description,
      parameters: e.tool.schema,
    }));
  }

  /**
   * Computes the effective tool reach for a personality:
   *   personality.toolset (built-in tools)
   *   ∪ tools from MCP servers in personality.mcp_servers
   *   ∪ tools from plugins in personality.plugins
   *
   * Used by IngestFilter to check skill.required_tools ⊆ effective_reach.
   */
  toolNamesForPersonality(personality: PersonalityConfig): Set<string> {
    const reach = new Set<string>();

    for (const [name, entry] of this.tools) {
      const isMcp = name.startsWith('mcp__');
      const isPlugin = entry.pluginId !== undefined;

      if (!isMcp && !isPlugin) {
        // Built-in tool — include if in personality.toolset (or if toolset is unrestricted)
        const toolset = personality.toolset;
        if (!toolset || toolset.includes(name)) {
          reach.add(name);
        }
      } else if (isMcp) {
        const server = mcpServerName(name);
        const allowed = personality.mcp_servers;
        if (server && allowed?.includes(server)) {
          reach.add(name);
        }
      } else if (isPlugin) {
        const allowed = personality.plugins;
        if (entry.pluginId && allowed?.includes(entry.pluginId)) {
          reach.add(name);
        }
      }
    }

    return reach;
  }

  // Runs all tool calls in parallel. Results are returned in input order.
  // Budget is split evenly across parallel calls; each result is post-trimmed to budget.
  // allowedTools + filterOpts enforce tool access at execution time (belt-and-suspenders).
  private async applyFilters(
    filters: import('@ethosagent/types').ToolInvocationFilter[],
    tool: Tool,
    args: unknown,
    ctx: ToolContext,
    meta: { toolName: string; toolCallId: string },
    execute: () => Promise<ToolResult>,
  ): Promise<ToolResult> {
    const matching = filters.filter(
      (f) =>
        (!f.toolName ||
          (Array.isArray(f.toolName)
            ? f.toolName.includes(meta.toolName)
            : f.toolName === meta.toolName)) &&
        (!f.toolset || tool.toolset === f.toolset),
    );

    let shortCircuit: ToolResult | null = null;
    for (const f of matching) {
      if (f.before) {
        const r = await f.before(args, ctx, meta);
        if (r !== null) {
          shortCircuit = r;
          break;
        }
      }
    }

    let result = shortCircuit ?? (await execute());

    for (const f of matching) {
      if (f.after) result = await f.after(result, ctx, meta);
    }

    return result;
  }

  async executeParallel(
    calls: Array<{ toolCallId: string; name: string; args: unknown }>,
    ctx: ToolContext,
    allowedTools?: string[],
    filterOpts?: ToolFilterOpts,
    turnAttachments?: import('@ethosagent/types').Attachment[],
    filters?: import('@ethosagent/types').ToolInvocationFilter[],
  ): Promise<Array<{ toolCallId: string; name: string; result: ToolResult; durationMs?: number }>> {
    const perCallBudget = Math.floor(ctx.resultBudgetChars / Math.max(calls.length, 1));

    // This batch's live state (callbacks and handles that cannot ride the
    // serializable request). A local, not a field: every call below closes over
    // THIS batch's value, so an interleaved batch cannot swap it out — pinned by
    // the "interleaved batches" tests in __tests__/tool-transport-hop.test.ts.
    const live: LocalToolTransportLiveCtx = {
      emit: ctx.emit,
      readMtimes: ctx.readMtimes,
      storage: ctx.storage,
      inboundAttachments: turnAttachments,
      a2aDelegation: ctx.a2aDelegation,
      scriptTools: ctx.scriptTools,
      llm: ctx.llm,
      getContext: ctx.getContext,
      setContext: ctx.setContext,
    };
    const dispatch = (request: ToolExecuteRequest): Promise<ToolResult> =>
      this.localTransport
        ? this.localTransport.executeWithLive(request, ctx.abortSignal, live)
        : this.transport.execute(request, ctx.abortSignal);

    // A4 — one clock per call. The batch used to be timed by a single timer in
    // the agent loop, so every tool in a parallel batch reported the batch wall
    // time. Each call is timed here, where it actually runs.
    const runCall = async (call: { toolCallId: string; name: string; args: unknown }) => {
      const entry = this.tools.get(call.name);
      if (!entry) {
        return {
          toolCallId: call.toolCallId,
          name: call.name,
          result: {
            ok: false,
            error: `Unknown tool: ${call.name}`,
            code: 'not_available',
          } as ToolResult,
        };
      }

      // Surface gate (L8 execution-time half): checked before the
      // MCP/plugin/alwaysInclude bypass below, because an excluded tool is
      // off this surface no matter who registered it.
      if (filterOpts?.excludeTools?.includes(call.name)) {
        return {
          toolCallId: call.toolCallId,
          name: call.name,
          result: {
            ok: false,
            error: `Tool ${call.name} is not available on this surface`,
            code: 'not_available',
          } as ToolResult,
        };
      }

      // Toolset (allowedTools) only gates built-in tools — see toDefinitions
      // for the rationale. MCP and plugin tools are gated by passesFilter().
      const isMcpOrPluginTool = call.name.startsWith('mcp__') || entry.pluginId !== undefined;
      if (
        !isMcpOrPluginTool &&
        !entry.tool.alwaysInclude &&
        allowedTools &&
        !allowedTools.includes(call.name)
      ) {
        return {
          toolCallId: call.toolCallId,
          name: call.name,
          result: {
            ok: false,
            error: `Tool ${call.name} is not permitted for this personality`,
            code: 'not_available',
          } as ToolResult,
        };
      }

      // MCP server + plugin filter check
      if (!passesFilter(entry, filterOpts)) {
        return {
          toolCallId: call.toolCallId,
          name: call.name,
          result: {
            ok: false,
            error: `Tool ${call.name} is not permitted for this personality`,
            code: 'not_available',
          } as ToolResult,
        };
      }

      if (entry.tool.isAvailable && !entry.tool.isAvailable()) {
        return {
          toolCallId: call.toolCallId,
          name: call.name,
          result: {
            ok: false,
            error: `Tool ${call.name} is not currently available`,
            code: 'not_available',
          } as ToolResult,
        };
      }

      // v2: result cache — check before executing
      const cached = this.cacheGet(entry.tool, call.args, ctx);
      if (cached) {
        return { toolCallId: call.toolCallId, name: call.name, result: cached };
      }

      // Fail closed: tools that declare real capabilities require wired backends.
      // capabilities: {} (empty) is opt-in to the framework path without needing backends.
      if (needsBackends(entry.tool.capabilities) && !this.backends) {
        return {
          toolCallId: call.toolCallId,
          name: call.name,
          result: {
            ok: false,
            error: `Tool ${call.name} declares capabilities but no capability backends are configured`,
            code: 'not_available',
          } as ToolResult,
        };
      }

      // Dry-run mode: return a synthetic result without executing the tool.
      // Dynamic import keeps the non-dry-run path lean.
      if (ctx.dryRun) {
        const { synthesizeDryRunResult } = await import('./dry-run');
        return {
          toolCallId: call.toolCallId,
          name: call.name,
          result: synthesizeDryRunResult(call.name, call.args),
        };
      }

      // The turn was cancelled while this call waited to dispatch — the backstop
      // behind processTools' own per-call check (`rejectAbortedCall`). Returned
      // here, not through the try below, so the refusal never reaches cacheSet.
      // Pinned by __tests__/abort-before-tool-dispatch.test.ts.
      if (ctx.abortSignal.aborted) {
        return {
          toolCallId: call.toolCallId,
          name: call.name,
          result: { ok: false, error: ABORTED_TOOL_RESULT, code: 'execution_failed' } as ToolResult,
        };
      }

      const cappedBudget = Math.min(perCallBudget, entry.tool.maxResultChars ?? perCallBudget);

      try {
        const request: ToolExecuteRequest = {
          toolCallId: call.toolCallId,
          name: call.name,
          args: call.args,
          sessionId: ctx.sessionId,
          sessionKey: ctx.sessionKey,
          platform: ctx.platform,
          workingDir: ctx.workingDir,
          personalityId: ctx.personalityId,
          teamId: ctx.teamId,
          agentId: ctx.agentId,
          rootSessionKey: ctx.rootSessionKey,
          jobId: ctx.jobId,
          ...(ctx.reviewOfJobId !== undefined ? { reviewOfJobId: ctx.reviewOfJobId } : {}),
          ...(ctx.roomAudience !== undefined ? { roomAudience: ctx.roomAudience } : {}),
          ...(ctx.initiator !== undefined ? { initiator: ctx.initiator } : {}),
          ...(ctx.toolsetNarrowing ? { toolsetNarrowing: ctx.toolsetNarrowing } : {}),
          origin: ctx.origin,
          memoryScopeId: ctx.memoryScopeId,
          userScopeId: ctx.userScopeId,
          currentTurn: ctx.currentTurn,
          messageCount: ctx.messageCount,
          resultBudgetChars: cappedBudget,
          networkPolicy: ctx.networkPolicy,
          dryRun: ctx.dryRun,
        };

        const rawResult =
          filters && filters.length > 0
            ? await this.applyFilters(
                filters,
                entry.tool,
                call.args,
                ctx,
                { toolName: call.name, toolCallId: call.toolCallId },
                () => dispatch(request),
              )
            : await dispatch(request);
        // Apply reducer before budget trim so budget sees post-reduced text
        const reducer = this.reducers?.get(call.name);
        const result = reducer
          ? safeReduce(reducer, rawResult, { args: call.args, turnCount: ctx.currentTurn ?? 0 })
          : rawResult;
        // Post-trim result to budget. Spread, don't re-list: the fields beside
        // `value` describe the CALL, not the text, so a cut to the text must
        // not erase them. `structured` is the tool's own evidence of what it
        // did (`write_file` → path/bytes/sha256, `terminal` → exitCode/command)
        // and the grounding auditor reads it — dropping it turns a verbose but
        // correct call into an unsupported claim. `cost_usd` is billed into the
        // turn budget by stages/tool-processing.ts — dropping it makes the
        // priciest calls (the verbose ones) free. A hand-listed rebuild also
        // silently drops whatever the success variant gains next.
        if (result.ok && result.value.length > cappedBudget) {
          return {
            toolCallId: call.toolCallId,
            name: call.name,
            result: {
              ...result,
              value: `${result.value.slice(0, cappedBudget)}\n[truncated — ${result.value.length} chars total]`,
            },
          };
        }
        // v2: cache the result if applicable
        this.cacheSet(entry.tool, call.args, result, ctx);
        return { toolCallId: call.toolCallId, name: call.name, result };
      } catch (err) {
        return {
          toolCallId: call.toolCallId,
          name: call.name,
          result: {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            code: 'execution_failed',
          } as ToolResult,
        };
      }
    };

    const results = await Promise.allSettled(
      calls.map(async (call) => {
        const startedAt = Date.now();
        const settled = await runCall(call);
        return { ...settled, durationMs: Date.now() - startedAt };
      }),
    );

    // Unwrap settled results — always return, never throw
    return results.map((r, i) => {
      if (r.status === 'fulfilled') return r.value;
      const call = calls[i] ?? { toolCallId: 'unknown', name: 'unknown', args: {} };
      return {
        toolCallId: call.toolCallId,
        name: call.name,
        result: {
          ok: false,
          error: String(r.reason),
          code: 'execution_failed',
        } as ToolResult,
      };
    });
  }

  /** UBP-035 — the MCP naming convention this registry parses (see `mcpToolName`
   *  below), on the class because the package barrel exports the class. */
  static readonly mcpToolName = mcpToolName;
  static readonly mcpToolPrefix = mcpToolPrefix;
  static readonly mcpServerSegment = mcpServerSegment;
}

// ---------------------------------------------------------------------------
// UBP-035 — provider-safe MCP tool names
// ---------------------------------------------------------------------------
//
// OpenAI, Bedrock and Anthropic accept a function name only if it matches
// `^[A-Za-z0-9_-]{1,64}$`; one non-conforming name makes every request that
// carries it a 400. An MCP tool is registered as `mcp__<server>__<tool>`, and
// both halves come from outside (the operator's server name, the server's own
// tool names), so the name is made conforming here, once, for every caller:
// `adaptMcpTool` (extensions/tools-mcp) registers under it, and the allowlist
// gates in `passesFilter` above resolve configured names through it.
//
// A name that already conforms (for the server half, also: no `__`, no trailing
// `_` — `isVerbatimServerSegment`) is returned unchanged, so no existing
// deployment's tool names (or the allowlists and mcp.yaml keys that name them)
// move. Otherwise each non-conforming half is rewritten — disallowed characters
// become `_`, it is truncated to fit — and suffixed with `-` + an 8-hex FNV-1a
// hash of the ORIGINAL half, so two different originals cannot land on the
// same name by truncation or character folding. The server half depends on the
// server name alone, so `mcpToolPrefix(server)` is stable for every tool of a
// server. The original tool name is kept by the adapter's `execute` closure,
// which is what dispatch calls the server with.

const PROVIDER_TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_PROVIDER_TOOL_NAME = 64;
/** Longest server half kept verbatim; leaves a tool half of at least 17 chars. */
const MAX_MCP_SERVER_SEGMENT = 40;

function fnv1aHex(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function foldToCharset(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]+/g, '_');
}

/**
 * True when `server` can be the `<server>` half verbatim. Besides the charset
 * and length, the half is read back by splitting on `__` (`mcpServerName`
 * above, `checkMcpEnabled`/`checkMcpRejectArgs` in agent-loop/mcp-policy.ts),
 * so it may not contain `__` or end in `_` (`x_` + `__` reads as `x` + `__` +
 * `_…`). A leading `_` splits back correctly and is kept (V-CP-4).
 */
function isVerbatimServerSegment(server: string): boolean {
  return (
    /^[A-Za-z0-9_-]+$/.test(server) &&
    server.length <= MAX_MCP_SERVER_SEGMENT &&
    !server.includes('__') &&
    !server.endsWith('_')
  );
}

/** The `<server>` half of an MCP tool name. Pure function of the server name. */
export function mcpServerSegment(server: string): string {
  if (isVerbatimServerSegment(server)) return server;
  const suffix = `-${fnv1aHex(server)}`;
  const folded = foldToCharset(server)
    .replace(/_{2,}/g, '_')
    .slice(0, MAX_MCP_SERVER_SEGMENT - suffix.length)
    .replace(/^_+|_+$/g, '');
  return `${folded || 's'}${suffix}`;
}

/** `mcp__<server half>__` — every tool of `server` starts with it. */
export function mcpToolPrefix(server: string): string {
  return `mcp__${mcpServerSegment(server)}__`;
}

/** The provider-safe registry name of MCP tool `tool` on server `server`. */
export function mcpToolName(server: string, tool: string): string {
  const prefix = mcpToolPrefix(server);
  const raw = `${prefix}${tool}`;
  if (PROVIDER_TOOL_NAME_RE.test(raw)) return raw;
  const suffix = `-${fnv1aHex(tool)}`;
  const budget = MAX_PROVIDER_TOOL_NAME - prefix.length - suffix.length;
  return `${prefix}${foldToCharset(tool).slice(0, budget)}${suffix}`;
}

/** True when `configName` (an allowlist or mcp.yaml key) names the server half `segment`. */
function namesServer(configName: string, segment: string): boolean {
  return configName === segment || mcpServerSegment(configName) === segment;
}

/** True when the `allowedMcpServers` list names the server whose half is `segment`. */
function listsServer(allowedMcpServers: string[], segment: string): boolean {
  return allowedMcpServers.some((s) => namesServer(s, segment));
}

/** The `allowedMcpTools` entry keyed by the server whose half is `segment`. */
function allowedToolsFor(
  allowedMcpTools: Record<string, string[]>,
  segment: string,
): { key: string; tools: string[] } | undefined {
  const key = Object.keys(allowedMcpTools).find((k) => namesServer(k, segment));
  const tools = key !== undefined ? allowedMcpTools[key] : undefined;
  return key !== undefined && tools !== undefined ? { key, tools } : undefined;
}

/** A listed tool matches by its bare name, or by its full name when `mcpToolName` rewrote it. */
function listsTool(entry: { key: string; tools: string[] }, bareName: string, toolName: string) {
  return entry.tools.some((t) => t === bareName || mcpToolName(entry.key, t) === toolName);
}
