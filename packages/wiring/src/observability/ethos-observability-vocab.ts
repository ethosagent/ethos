// Ethos event/trace vocabulary, moved out of ethos-observability.ts (which
// re-exports the public names). Pure constants and types; no behaviour.

// ---------------------------------------------------------------------------
// Ethos vocabulary — the only place these literals live in the codebase.
// Adding a new ethos event category MUST come with a corresponding typed
// helper below; the escape hatch (`recordEthosEvent`) is for one-offs only.
// ---------------------------------------------------------------------------

export const ETHOS_EVENT_CATEGORIES = [
  'error',
  'audit.transition',
  'audit.approval',
  'audit.block',
  'audit.watcher',
  'audit.injection_flag',
  'audit.redacted',
  'audit.compaction',
  'audit.cost_recompute',
  'pricing.unknown_model',
  'tool.repair',
  'channel.pairing',
  'channel.allow',
  'channel.deny',
  'install.scan',
  'install.event',
  'tier.escalation',
  'tier.override',
  // AN-C1 — separate categories, not one with a mode field, so `ethos usage
  // --by-skill` counts them with two indexed reads rather than a JSON probe.
  'skill.invoked',
  'skill.exposed',
  // P2-counters — a successful memory_write/team_memory_write call, feeding
  // ethos_memory_writes_total. See `recordMemoryWrite` below.
  'memory.write',
  'heartbeat.decision',
  'memory.pending_cap',
  'a2a.auth',
  'a2a.rpc',
  'a2a.task',
  // Personality-as-service over MCP (trust-before-reach.md Part 3, M-T3). METADATA ONLY,
  // never prompt or answer (those live in sessions.db); written via `recordEthosEvent`.
  'mcp.export.auth',
  'mcp.export.discovery',
  'mcp.export.call',
  'funnel.setup_completed',
  'funnel.first_reply',
  'funnel.channel_first_reply',
  // Model-visible ⟺ logged (plan/phases/model-visible-logged.md, Phase D) —
  // should never fire; see `packages/core/src/agent-loop/stages/context-drift.ts`.
  'context.drift',
  // Ground-truth verification (R5) — a turn auditor's verdict on the final
  // text. See `recordGroundingFinding` below.
  'grounding.finding',
  // D17 — one failed attempt inside a provider chain: which entry, what the
  // vendor said (bounded, key-shaped tokens redacted), what the chain did next.
  // See `recordProviderFailover` below.
  'llm.failover',
  // plan reach-and-containment D4-8 — one row per `browser_fill_credential`
  // call, success or refusal. METADATA ONLY: credential name, fields, origins,
  // personality, session, job — never a value. See `recordCredentialFill`.
  'browser.credential_fill',
  // plan decision-provider-jev §9 / D13 — one row per decision-provider call.
  // Separate categories per mode, so M3 reads the shadow disagreement record
  // with one indexed read. See `recordDecisionCall` below.
  'decision.call',
  'decision.shadow',
  // plan decision-provider-jev §5.5 — the provider's breaker opened / closed.
  'decision.breaker_open',
  'decision.breaker_closed',
  // plan decision-tool D7 — one row per `decide` tool call. Its own category,
  // never `decision.call`: model-written questions must not contaminate the
  // per-site calibration reads. See `recordDecisionToolCall` below.
  'decision.tool',
  // A stored row had a column that failed to parse (bad JSON / timestamp) and
  // was read with a fallback. METADATA ONLY: table, id, column, reason — never
  // row content. See `recordStorageRowIssue` below.
  'storage.row_issue',
  // plan plugin-process-isolation §8 — one row per host lifecycle / denial event
  // and a 60 s stats row per host. METADATA ONLY: plugin id, pid, counters, a
  // denied ref's KIND and name — never a secret value. See `recordPluginHost*`.
  'plugin_host.spawned',
  'plugin_host.crashed',
  'plugin_host.restarted',
  'plugin_host.circuit_open',
  'plugin_host.denied',
  'plugin_host.capability_clamped',
  'plugin_host.registration_drift',
  'plugin_host.stopped',
  'plugin_host.stats',
  'sandbox.lifecycle', // plan 08 — `recordSandboxLifecycle` (sandbox-lifecycle-event.ts)
  // plan 02 D16 (2) — one row per regression alert a scheduled eval run wrote.
  // METADATA ONLY: run, suite, severity, delta, CI upper bound, changed
  // fingerprint field names. See `recordEvalRegression` below.
  'eval.regression',
] as const;
export type EthosEventCategory = (typeof ETHOS_EVENT_CATEGORIES)[number];

export const NOISY_PLUGIN_HOST_EVENTS = new Set([
  'plugin_host.crashed',
  'plugin_host.circuit_open',
  'plugin_host.denied',
  'plugin_host.capability_clamped',
  'plugin_host.registration_drift',
]);

export const PLUGIN_HOST_EVENTS: readonly string[] = ETHOS_EVENT_CATEGORIES.filter((c) =>
  c.startsWith('plugin_host.'),
);

export const ETHOS_TRACE_KINDS = [
  'turn',
  'mesh.handshake',
  'cron.tick',
  'channel.inbound',
  'system',
  'support.bundle',
] as const;
export type EthosTraceKind = (typeof ETHOS_TRACE_KINDS)[number];
