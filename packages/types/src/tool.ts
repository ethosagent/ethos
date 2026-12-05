import type { ToolRemedy } from './remedy';

export type ToolResult =
  | {
      ok: true;
      /**
       * Human/LLM-readable string. Always present. Multimodal or
       * structured-data tools populate `structured` alongside and use
       * `value` as a concise text summary so the LLM has something to
       * react to without parsing JSON.
       */
      value: string;
      /**
       * Optional structured payload for tools that produce non-string
       * results — image bytes (as base64 or a path), tabular data, JSON
       * documents, multi-part content. Consumers that don't know about a
       * tool's specific structured shape SHOULD ignore this field; the
       * `value` string carries the authoritative summary.
       *
       * Added in v0.x. Forward-compatible: existing tools never set this
       * and existing consumers never read it; adding it later in a
       * release that already has external `ToolResult` consumers
       * (plugin authors, SDK clients) would force a typed break.
       */
      structured?: Record<string, unknown>;
      /**
       * Pictures the model should see alongside this result (e.g. a desktop
       * screenshot). `processTools` (packages/core/src/agent-loop/stages/
       * tool-processing.ts) appends them as `image` blocks after every
       * `tool_result` block of the batch, only when the turn's model can read
       * images, and refuses any image over `VISION_IMAGE_MAX_BYTES` (decoded)
       * with a text line. The bytes are never persisted in session rows; the
       * tool puts a text marker in `value` for the stored transcript.
       * Pinned by packages/core/src/__tests__/tool-result-images.test.ts.
       */
      images?: ReadonlyArray<{
        mediaType: 'image/png' | 'image/jpeg';
        /** base64 */
        data: string;
        filename?: string;
      }>;
      cost_usd?: number;
    }
  | { ok: false; code: 'input_invalid'; error: string; field?: string }
  | { ok: false; code: 'not_available'; error: string; reason?: string; remedy?: ToolRemedy }
  | { ok: false; code: 'execution_failed'; error: string; cause?: unknown; remedy?: ToolRemedy }
  | { ok: false; code: 'STALE_WRITE'; error: string; conflictKey?: string };

export interface ToolProgressEvent {
  type: 'progress';
  toolName: string;
  message: string;
  percent?: number;
  /**
   * Phase 30.2 — audience boundary.
   *
   * `'internal'` (default when absent): consumed by the framework only —
   * logs, telemetry, dev-mode TUI. Channel adapters (telegram, discord,
   * slack, whatsapp, email) and `apps/ethos/src/commands/chat.ts` MUST NOT
   * surface it to the user.
   *
   * `'user'`: explicit opt-in by the tool author — surfaced in the user-
   * visible stream. Use sparingly: long-running operations where silent
   * latency would be confusing (`read_file` reading >1MB, multi-step
   * `bash` commands). Per-event opt-in; the framework never opts in for
   * the tool.
   */
  audience?: 'internal' | 'user' | 'dashboard';
}

/**
 * Result of one in-script tool call across the script-tool seam
 * (tools-as-code-api Lane B). Errors travel as data (`ok: false`), never as
 * throws — the same contract as `ExecRpcResponse`, so `run_code` can forward
 * results to the RPC transport 1:1.
 */
export interface ScriptToolCallResult {
  ok: boolean;
  value?: string;
  error?: string;
  code?: string;
}

/** One script execution's handle onto the agent's tools (per-execution call cap applies). */
export interface ScriptToolExecution {
  call(name: string, args: unknown): Promise<ScriptToolCallResult>;
}

/**
 * The script-tool seam (tools-as-code-api Lane B). Implemented by core's
 * ScriptToolBridge; consumed by `run_code`, which answers in-script
 * `ethos.call(name, args)` RPC requests through it so script-initiated calls
 * traverse the SAME per-call enforcement path as LLM-issued calls (personality
 * allowlist, `before_tool_call` hooks, safety watchers, shared turn budgets).
 */
export interface ScriptToolsApi {
  /** Sorted tool names callable from a script under this turn's personality. */
  callableTools(): string[];
  /**
   * Begin one script execution. `onAbortExecution` fires when enforcement
   * requires the whole execution to die (watcher pause/terminate) — the caller
   * wires it to the exec AbortController so the container is killed.
   * `parentToolCallId` (Lane E) is the invoking `run_code` call's own id;
   * inner-call events are namespaced `<parentToolCallId>#<n>` under it so a
   * transcript reader can reconstruct the tree.
   */
  startExecution(opts?: {
    onAbortExecution?: (reason: string) => void;
    parentToolCallId?: string;
  }): ScriptToolExecution;
}

export interface ToolContext {
  sessionId: string;
  sessionKey: string;
  platform: string;
  workingDir: string;
  agentId?: string;
  /**
   * Root session key for background-job scoping. Set by the background executor
   * when running a detached child so nested background spawns inherit the same
   * root. Absent for ordinary turns — background tools fall back to sessionKey.
   */
  rootSessionKey?: string;
  /**
   * D22 (pi-delegation plan) — the background job id, stamped by
   * `BackgroundExecutor.runOne` from `job.id`. Unlike `rootSessionKey` there is
   * NO fallback: always `undefined` for a foreground turn. The `clarify` tool
   * threads it into `ClarifyBridge.request()` to key the per-job FIFO lane
   * (`jobId ?? sessionId`, G1) instead of a per-session lane.
   */
  jobId?: string;
  /**
   * Set only inside a parent-review turn — the gateway's review of a finished
   * `deliver: 'parent'` background job — to that job's id (plan
   * openclaw-9.5-adoption D30). Threaded from `RunOptions.reviewOfJobId`, like
   * `jobId`, with no fallback. `delegate_task` reads it to refuse a second
   * review hop (D10).
   */
  reviewOfJobId?: string;
  /**
   * The running turn's RESOLVED audience (plan personality-memory-boundary G1):
   * `resolveTurnAudience` (packages/core/src/agent-loop/audience.ts) over
   * `RunOptions.roomAudience` and the session's sticky stamp. Set on every
   * agent-loop turn by `processTools`; absent on hand-built contexts, which
   * mean private. A tool that starts another turn passes it on so the child is
   * no less shared than its parent.
   */
  roomAudience?: import('./audience').TurnAudience;
  /**
   * Who started this turn — `RunOptions.initiator`, verbatim, no fallback.
   * Absent when the caller did not say. Unused by G1; it is the positive
   * "a person started this" signal a later filing gate reads.
   */
  initiator?: import('./audience').TurnInitiator;
  /**
   * The running turn's tool narrowing (S12, plan openclaw-2026.9.6-gaps):
   * `narrow` is its effective allowlist (the personality toolset after
   * `toolsetOverride`/`toolsetNarrow`/small-window narrowing), `exclude` its
   * surface exclusion (`RunOptions.toolsetExclude`). Set by `processTools`
   * (`packages/core/src/agent-loop/stages/tool-processing.ts`); absent when the
   * turn has neither. A tool that starts a sub-agent turn passes these on as
   * that turn's `toolsetNarrow`/`toolsetExclude` (`runSubAgent` in
   * `@ethosagent/tools-delegation`), so a child never regains what the parent
   * turn was narrowed out of.
   */
  toolsetNarrowing?: { narrow?: string[]; exclude?: string[] };
  /**
   * Where this turn originated, as `platform:chatId` for channel turns (else unset).
   * Generic per-run context; goal_create reads it to stamp Goal.origin.
   */
  origin?: string;
  /**
   * Set by the A2A runner when this turn is servicing an inbound A2A task; the
   * outbound A2A tool threads it so an onward call signs `depth + 1` and consumes
   * the per-trace fan-out budget (plan §P8). Absent for normal turns.
   */
  a2aDelegation?: { traceId: string; depth: number; reserveOutbound: () => boolean };
  /**
   * tools-as-code-api Lane B — set per turn by AgentLoop when a
   * ScriptToolBridge is wired. `run_code` threads it into the exec RPC seam so
   * in-script `ethos.call(name, args)` traverses the identical enforcement
   * path as LLM-issued calls. Carries live callbacks, so like `a2aDelegation`
   * it rides the transport's live side-channel, never the serializable
   * `ToolExecuteRequest`. Absent → the tool API is not wired for this turn.
   */
  scriptTools?: ScriptToolsApi;
  /**
   * tools-as-code-api Lane E — the executing call's own toolCallId, populated
   * by the transport from `ToolExecuteRequest.toolCallId`. `run_code` threads
   * it into `scriptTools.startExecution` as `parentToolCallId` so inner-call
   * events are namespaced under the parent. Optional: hand-built test
   * contexts may omit it; consumers must tolerate absence.
   */
  toolCallId?: string;
  /** Active personality for this turn. Tools that touch memory must thread this through. */
  personalityId?: string;
  /**
   * Opaque scope id resolved by AgentLoop. Memory tools use it directly
   * to derive `personality:<id>` from personalityId.
   */
  memoryScopeId?: string;
  /**
   * Opaque user scope id resolved by AgentLoop. When present, memory tools use it
   * for `store='user'` instead of the personality scope. Shape: `user:<userId>`.
   */
  userScopeId?: string;
  /**
   * Active team id for this turn. Set by AgentLoop when the loop runs inside a team
   * (WiringConfig.teamName is set). Team memory tools use this to build the
   * `team:<id>` scope id for the team-scoped MemoryProvider.
   * Absent when running solo (no team context).
   */
  teamId?: string;
  currentTurn: number;
  messageCount: number;
  abortSignal: AbortSignal;
  emit: (event: ToolProgressEvent) => void;
  resultBudgetChars: number;
  /**
   * Per-turn Storage decorated by ScopedStorage with the active personality's
   * fs_reach allowlist. Tools that touch the filesystem (read_file,
   * write_file, patch_file, search_files) must route reads/writes through
   * this rather than `node:fs/promises` directly so the personality boundary
   * is enforced. Optional because not every consumer wires it (CLI/tests
   * may pass a tool execution context without storage); tools fall back to
   * unrestricted fs in that case.
   */
  storage?: import('./storage').Storage;
  /**
   * FW-28 — per-run mtime registry. Keyed by absolute path; populated by
   * read_file after each successful read. write_file / patch_file check
   * this before writing: if the on-disk mtime differs from the recorded
   * value the write is refused with STALE_WRITE, preventing silent
   * clobber of externally-modified files.
   *
   * Optional — absent in tests that don't wire AgentLoop; tools skip the
   * check when the map is undefined.
   */
  readMtimes?: Map<string, { mtimeMs: number; readAtTurn: number }>;
  /**
   * Ch.7 — per-personality network reach policy. URL-capable tools must
   * thread this through `safeFetch` from `@ethosagent/safety-network`
   * rather than calling `fetch()` directly so the policy + cloud-metadata
   * + private-network + redirect-revalidation pipeline runs. Optional —
   * tests / CLI without a personality leave it undefined and tools apply
   * the open-public-internet defaults (the always-deny floor still fires).
   *
   * The shape is duplicated from PersonalitySafetyConfig.network rather
   * than re-imported because @ethosagent/types is the lowest level — it
   * cannot depend on extension types.
   */
  networkPolicy?: {
    allow?: string[];
    deny?: string[];
    allow_private_urls?: boolean;
  };
  kvStore?: import('./tool-capabilities').KeyValueStore;
  secretsResolver?: import('./tool-capabilities').ScopedSecretsResolver;
  scopedFetch?: import('./tool-capabilities').ScopedFetch;
  scopedFs?: import('./tool-capabilities').ScopedFs;
  scopedProcess?: import('./tool-capabilities').ScopedProcess;
  attachments?: import('./tool-capabilities').ScopedAttachments;
  dryRun?: boolean;
  getContext?: <T>(key: string) => T | undefined;
  setContext?: <T>(key: string, value: T) => void;
  llm?: import('./plugin-llm').SimpleCompletion;
}

export interface CacheOptions {
  ttlMs?: number;
  keyFn?: (args: unknown) => string;
}

/**
 * Phase 2 (web-search-provider-selection) — optional per-personality tool
 * config contract. A tool that declares a `settingsSchema` becomes
 * configurable per personality: the web personality-settings UI renders a
 * form FROM this schema (it reads the schema, not tool-specific code) and
 * writes the resulting binding to the personality's `tools.yaml` (custom
 * personality) or the global `toolSettings` fallback (read-only built-in).
 *
 * Deliberately minimal — exactly THREE field kinds:
 *   • `enum`           — a fixed choice (e.g. the web_search provider).
 *   • `secret-binding` — a reference to a global NAMED secret. The binding
 *                        stores the secret NAME only; the value stays in the
 *                        vault and never travels to a personality directory or
 *                        back to the client. `secretKind` types the picker so
 *                        a tool can never be pointed at a secret of the wrong
 *                        category (e.g. an LLM key).
 *   • `info`           — a static disclosure. No key, no control, no value:
 *                        it exists so a tool that needs a credential it does
 *                        NOT bind itself can still say so where an operator
 *                        looks for credentials.
 *
 * This is NOT a universal form language — add field kinds only when a second
 * tool needs one.
 */
export interface ToolSettingsEnumField {
  kind: 'enum';
  /** Key written into the tool's settings map. */
  key: string;
  /** Human-readable label for the form control. */
  label: string;
  /** Allowed values, each with an optional display label and key URL. */
  options: Array<{ value: string; label?: string; getKeyUrl?: string }>;
  /** Selection applied when the personality hasn't chosen one. */
  default?: string;
  required?: boolean;
}

export interface ToolSettingsSecretBindingField {
  kind: 'secret-binding';
  key: string;
  label: string;
  /**
   * The category of named secret this binding accepts. The SecretPicker
   * filters the global vault to secrets of this kind so, e.g., a search tool
   * can never be bound to an LLM key. `web_search` uses `'web-search'`.
   */
  secretKind: string;
  required?: boolean;
  /** When present, rendered as a help popover next to the field's label. */
  helpText?: string;
  /**
   * Human name for the provider namespace this credential lives in — what the
   * add-secret form offers instead of the raw `providers/<segment>/*` id. The
   * provider roster is DERIVED from `capabilities.secrets`
   * (`deriveProviderRoster`, `apps/web-api/src/services/derive-provider-roster.ts`),
   * so once the hand-maintained enum is gone these strings have nowhere else to
   * come from. Absent → the provider segment itself.
   *
   * A tool declaring several provider prefixes labels them through its
   * `enum` field's option labels instead, which are per-provider; this one
   * applies to every provider the tool declares and so suits a single-provider
   * tool (plan/phases/tool-credential-surface.md D4).
   */
  providerLabel?: string;
  /** Where the operator goes to obtain this credential. */
  getKeyUrl?: string;
  /**
   * The name this tool resolves under its provider when nothing binds one —
   * the last segment of its `defaultRef`. Absent → `apiKey`, which is right
   * for most tools and wrong for `gsc_sites` / `gsc_queries`
   * (`serviceAccount`). Read by the resolution probe so it can reproduce the
   * tool's own default without guessing.
   */
  defaultSecretName?: string;
  /**
   * The `providers/<segment>/` namespace THIS field binds, when the tool
   * grants several. Absent → the field applies to every namespace the tool
   * grants, which is what a single-provider tool means and what `web_search`
   * (one binding, three prefixes, an enum that picks between them) relies on.
   * Read by `deriveProviderRoster` to attribute a kind, label and key URL per
   * namespace, and by the web form to narrow the picker to this vendor.
   */
  provider?: string;
}

/**
 * A read-only row in the settings form. Deliberately has NO `key`: nothing is
 * read from it, nothing is written back through it, and it can never reach the
 * tool's settings map.
 *
 * It exists for the tool that requires a credential it does not bind itself —
 * `quora_search`, `linkedin_search` and `reddit_web_search` read the
 * personality's `web_search` binding rather than holding a key of their own
 * (plan/completed/social-search-tools.md D3a). Without a row of some kind those
 * tools present an operator with no credential requirement at all, then refuse
 * at execution time. A `secret-binding` would be worse than nothing: the picker
 * would look functional while the tool ignored what it wrote.
 */
export interface ToolSettingsInfoField {
  kind: 'info';
  /** Row heading, rendered like any other field's label. */
  label: string;
  /** The disclosure itself — a static, non-interactive paragraph. */
  text: string;
}

export type ToolSettingsField =
  | ToolSettingsEnumField
  | ToolSettingsSecretBindingField
  | ToolSettingsInfoField;

export interface ToolSettingsSchema {
  fields: ToolSettingsField[];
}

export interface Tool<TArgs = unknown> {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  toolset?: string;
  maxResultChars?: number;
  capabilities: import('./tool-capabilities').ToolCapabilities;
  /**
   * Optional per-personality config contract. When present, the personality-
   * settings UI renders a config form from it. Additive/optional — tools
   * without a schema behave exactly as before. See `ToolSettingsSchema`.
   */
  settingsSchema?: ToolSettingsSchema;
  /**
   * The storage slot this tool's settings live in; defaults to the tool name.
   * Two tools sharing one credential declare the same key — `youtube_search`
   * and `youtube_comments` both declare `youtube`, because one Google API key,
   * one project and one daily quota pool back both of them. The settings UI
   * groups configurable tools by `settingsKey ?? name` and renders ONE form per
   * group; without it the operator gets two identical credential forms writing
   * two wire keys against one storage key, and whatever they type in the second
   * is silently discarded (plan/phases/search-console.md D24).
   */
  settingsKey?: string;
  execute: (args: TArgs, ctx: ToolContext) => Promise<ToolResult>;
  isAvailable?: () => boolean;
  /**
   * When true, this tool is always included in the LLM's tool list regardless
   * of the personality's toolset restriction. Use only for framework-internal
   * tools that must always be reachable (e.g. `get_skill`).
   */
  alwaysInclude?: boolean;
  /**
   * Phase Ch.3a — provenance tagging.
   *
   * When true, the tool's success output is treated as adversary-controlled
   * (file content, web pages, email bodies, subprocess stdout) and AgentLoop
   * sanitizes chat-template tokens then wraps the result in an
   * `<untrusted source="..." tool="...">…</untrusted>` block before placing
   * it into the LLM's context. Falsy = trusted (owner-authored content like
   * memory files or the agent's own tool listing).
   */
  outputIsUntrusted?: boolean;
  /**
   * Declares that every call needs human approval. Enforced by
   * `createDangerPredicate` (`requiresApproval` option,
   * packages/wiring/src/danger-predicate.ts), pinned by
   * danger-predicate-requires-approval.test.ts. The tool is treated like an
   * `alwaysAsk` tool in every mode: prompted where an approver exists, refused
   * on unattended surfaces unless the operator pre-authorized dangerous tools.
   * AgentLoop's `tool_approval_required` event only announces the flag.
   */
  requiresApproval?: boolean;
  returnDirect?: boolean;
  outputSchema?: Record<string, unknown>;
  cache?: boolean | CacheOptions;
  preferredModel?: string;
  strict?: boolean;
}

/**
 * Serializable request envelope sent from the registry to the transport.
 * All fields are JSON-serializable — no live objects, no callbacks.
 */
export interface ToolExecuteRequest {
  toolCallId: string;
  name: string;
  args: unknown;
  sessionId: string;
  sessionKey: string;
  platform: string;
  workingDir: string;
  personalityId?: string;
  teamId?: string;
  agentId?: string;
  rootSessionKey?: string;
  /** D22 (pi-delegation plan) — mirrors `ToolContext.jobId`; see its doc there. */
  jobId?: string;
  /** Mirrors `ToolContext.reviewOfJobId`; see its doc there. */
  reviewOfJobId?: string;
  /** Mirrors `ToolContext.roomAudience`; see its doc there. */
  roomAudience?: import('./audience').TurnAudience;
  /** Mirrors `ToolContext.initiator`; see its doc there. */
  initiator?: import('./audience').TurnInitiator;
  /** Mirrors `ToolContext.toolsetNarrowing`; see its doc there. */
  toolsetNarrowing?: { narrow?: string[]; exclude?: string[] };
  origin?: string;
  memoryScopeId?: string;
  userScopeId?: string;
  currentTurn: number;
  messageCount: number;
  resultBudgetChars: number;
  networkPolicy?: { allow?: string[]; deny?: string[]; allow_private_urls?: boolean };
  dryRun?: boolean;
}

/**
 * Protocol boundary between core (AgentLoop + ToolRegistry) and tool execution.
 * `signal` is a separate param — lifecycle control, not payload.
 * Local transport propagates it directly; an HTTP transport uses it to abort
 * the underlying fetch.
 */
export interface ToolTransport {
  execute(request: ToolExecuteRequest, signal: AbortSignal): Promise<ToolResult>;
}

/** Options for filtering tools beyond the `allowedTools` name list. */
export interface ToolFilterOpts {
  /**
   * MCP server allowlist. Tools named `mcp__<server>__*` are excluded
   * unless their server name is in this list. undefined = no MCP filter.
   */
  allowedMcpServers?: string[];
  /**
   * Plugin allowlist. Tools registered by a plugin are excluded unless
   * their pluginId is in this list. undefined = allow all plugin tools.
   * [] = only built-in (non-plugin) tools.
   */
  allowedPlugins?: string[];
  /**
   * Per-server MCP tool allowlist. Maps server name to list of allowed bare
   * tool names (the part after `mcp__<server>__`). A server absent from
   * this map means all its tools pass. A server present with a list means
   * only the listed tools pass. undefined = no per-tool filter.
   */
  allowedMcpTools?: Record<string, string[]>;
  /**
   * Tool names that must never appear or execute on this surface, regardless
   * of the personality toolset or `alwaysInclude`. Surface policy, not
   * personality policy: the gateway sets it so UI-card tools stay off channel
   * adapters while the web path keeps them. undefined = no exclusion.
   */
  excludeTools?: string[];
}

export interface ToolRegistry {
  /** `opts.pluginId` tags the tool for per-personality plugin gating. */
  register(tool: Tool, opts?: { pluginId?: string }): void;
  registerAll(tools: Tool[]): void;
  unregister(name: string): void;
  get(name: string): Tool | undefined;
  getAvailable(): Tool[];
  getForToolset(toolset: string): Tool[];
  /** v2.2 — Return the plugin id that registered a tool, if any. */
  getPluginId?(name: string): string | undefined;
  /**
   * `durationMs` is that ONE call's wall clock, not the batch's — parallel
   * calls finish at different times and each reports its own. Optional
   * because implementations may omit it; callers fall back to their own
   * timing when it is absent.
   */
  executeParallel(
    calls: Array<{ toolCallId: string; name: string; args: unknown }>,
    ctx: ToolContext,
    allowedTools?: string[],
    filterOpts?: ToolFilterOpts,
    turnAttachments?: import('./platform').Attachment[],
    filters?: import('./tool-filter').ToolInvocationFilter[],
  ): Promise<Array<{ toolCallId: string; name: string; result: ToolResult; durationMs?: number }>>;
  toDefinitions(
    allowedTools?: string[],
    filterOpts?: ToolFilterOpts,
  ): import('./llm').ToolDefinitionLite[];
}
