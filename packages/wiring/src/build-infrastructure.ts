import { join } from 'node:path';
import {
  applySafeMode,
  BUILTIN_PERSONALITY_IDS,
  enforceConstitution,
  loadConstitution,
} from '@ethosagent/constitution';
import {
  type CapabilityBackends,
  ClarifyBridge,
  DefaultExecutionBackendRegistry,
  DefaultHookRegistry,
  DefaultLLMProviderRegistry,
  DefaultMemoryProviderRegistry,
  DefaultStorageRegistry,
  DefaultToolRegistry,
  DefaultToolResultReducerRegistry,
  DefaultWorldGraphProviderRegistry,
  deriveFsReachPaths,
  FileClarifyStore,
  personalityWriteDeny,
} from '@ethosagent/core';
import { DockerExecutionBackend } from '@ethosagent/execution-docker';
import { LocalExecutionBackend } from '@ethosagent/execution-local';
import { DefaultSandboxProviderRegistry } from '@ethosagent/execution-sandbox';
import { SshExecutionBackend } from '@ethosagent/execution-ssh';
import {
  PROVIDER_CONTRACT_MAJOR as ANTHROPIC_CONTRACT,
  activate as activateAnthropic,
} from '@ethosagent/llm-anthropic';
import {
  PROVIDER_CONTRACT_MAJOR as AZURE_CONTRACT,
  activate as activateAzure,
} from '@ethosagent/llm-azure';
import {
  activate as activateBedrock,
  PROVIDER_CONTRACT_MAJOR as BEDROCK_CONTRACT,
} from '@ethosagent/llm-bedrock';
import {
  activate as activateCodex,
  PROVIDER_CONTRACT_MAJOR as CODEX_CONTRACT,
} from '@ethosagent/llm-codex';
import {
  activate as activateGeminiNative,
  PROVIDER_CONTRACT_MAJOR as GEMINI_NATIVE_CONTRACT,
} from '@ethosagent/llm-gemini-native';
import {
  activate as activateOpenaiCompat,
  PROVIDER_CONTRACT_MAJOR as OPENAI_COMPAT_CONTRACT,
} from '@ethosagent/llm-openai-compat';
import {
  activate as activateXai,
  PROVIDER_CONTRACT_MAJOR as XAI_CONTRACT,
} from '@ethosagent/llm-xai';
import { HistoryStore } from '@ethosagent/memory-history';
import { compose as composeMemory } from '@ethosagent/memory-markdown/compose';
import { VectorMemoryProvider } from '@ethosagent/memory-vector';
import type { PersonalityCompose } from '@ethosagent/personalities/compose';
import { compose as composePersonalities } from '@ethosagent/personalities/compose';
import type { NetworkPolicy } from '@ethosagent/safety-network';
import { DockerSandbox } from '@ethosagent/sandbox-docker';
import { compose as composeSession } from '@ethosagent/session-sqlite/compose';
import { FsAttachmentCache, FsStorage, REF_TO_ENV } from '@ethosagent/storage-fs';
import { readFileReducer } from '@ethosagent/tools-code/reducers/read-file';
import { kanbanListReducer } from '@ethosagent/tools-kanban/reducers/kanban-list';
import { bashReducer } from '@ethosagent/tools-terminal/reducers/bash';
import type {
  Constitution,
  ConstitutionEnforcement,
  ExecutionBackendRegistry,
  HookRegistry,
  LLMProviderRegistry,
  Logger,
  MemoryProviderRegistry,
  PersonalityConfig,
  PersonalityRegistry,
  RealtimeVoiceProviderRegistry,
  SandboxProviderRegistry,
  SecretsResolver,
  StorageRegistry,
  SttProviderRegistry,
  TtsProviderRegistry,
  WorldGraphProviderRegistry,
} from '@ethosagent/types';
import { SQLiteWorldGraphProvider, worldGraphDbPath } from '@ethosagent/world-sqlite';
import { activateFirstPartyPlugins } from './activate-first-party';
import { registerToolApprovalLookup } from './approval-seams';
import { validateCallCaptureBinding } from './call-capture-binding';
import {
  composeSandbox,
  registerBuiltinSandboxProviders,
  type SandboxRuntime,
} from './compose-sandbox';
import type { DisposerStack } from './disposer-stack';
import { guardedExecutionRegistry } from './execution-trust-gate';
import type { CreateAgentLoopOptions, WiringConfig } from './index';
import {
  buildVaultBackend,
  composeGatedMemory,
  composeGatedVectorMemory,
  privateMemoryExtraRoots,
} from './memory-backend';
import { createMissionActBinding, type MissionActBinding } from './mission-act-binding';
import { createMissionWorkspaceMounts } from './mission-workspace-folder';
import { sandboxLifecycleInput } from './observability/sandbox-lifecycle-event';
import { registerRemainingBuiltinProviders } from './register-builtin-providers';
import type { WiringContext } from './types';
import { createBuiltinVoiceRegistries } from './voice-registries';

const NO_SECRETS: SecretsResolver = {
  get: async () => null,
  set: async () => {},
  delete: async () => {},
  list: async () => [],
};

export interface InfrastructureResult {
  llmProviders: LLMProviderRegistry;
  executionBackends: ExecutionBackendRegistry;
  /** Cloud sandbox providers (plan 08): built-ins, the dev `fake`, then plugins. */
  sandboxProviders: SandboxProviderRegistry;
  /** Ledger, managers, backends and reapers over `sandboxProviders` (`composeSandbox`). */
  sandboxRuntime: SandboxRuntime;
  memoryProviders: MemoryProviderRegistry;
  worldProviders: WorldGraphProviderRegistry;
  storageBackends: StorageRegistry;
  personalities: PersonalityCompose['personalities'];
  activePerson: PersonalityConfig;
  sandbox: DockerSandbox;
  hooks: HookRegistry;
  /** The late-bound mission Act path (`createMissionActBinding`); its grant gate is already on `hooks`. */
  missionAct: MissionActBinding;
  sessionCompose: ReturnType<typeof composeSession>;
  capabilityBackends: CapabilityBackends;
  tools: DefaultToolRegistry;
  clarifyBridge: ClarifyBridge;
  sttProviders: SttProviderRegistry;
  ttsProviders: TtsProviderRegistry;
  realtimeProviders: RealtimeVoiceProviderRegistry;
  constitutionEnforcement?: ConstitutionEnforcement;
  /**
   * The loaded operator constitution. `undefined` only in SAFE MODE (malformed
   * constitution). Threaded to compose-tools so the execution-posture resolver
   * and docker backend enforce `execution.*` and `filesystem.*` at runtime, not
   * just at load time.
   */
  constitution?: Constitution;
}

/**
 * The `personalityFsReach` handed to `CapabilityBackends` — the allow set behind
 * every `from-personality` tool capability (`ctx.scopedFs`).
 *
 * It goes through `deriveFsReachPaths` for the same reason ScopedStorage and the
 * docker mounts do: three copies of one rule drift. Reading the raw declared
 * config here meant an undeclared personality got an EMPTY set — which
 * `ScopedFsImpl` treats as deny-all — while the other two layers gave it
 * `ownDir + cwd`; and `${…}` tokens went unsubstituted.
 *
 * `EmptySubstitutionError` degrades to deny-all with a warning rather than
 * throwing. Warn-and-degrade matches `ensureFsReachDirs` (one bad path must not
 * take down the whole compose), and deny-all is the correct DIRECTION to degrade
 * an allowlist in: an unresolvable declared path must never be treated as
 * broader reach. The execution backend still throws the same error at exec time,
 * so the loud failure survives where it can be acted on.
 */
export function derivePersonalityFsReach(
  personality: PersonalityConfig,
  vars: { ethosHome: string; cwd: string },
  log: Logger,
): { read: string[]; write: string[] } {
  try {
    const { read, write } = deriveFsReachPaths(personality, {
      ethosHome: vars.ethosHome,
      self: personality.id,
      cwd: vars.cwd,
    });
    return { read, write };
  } catch (err) {
    log.warn('fs_reach: could not derive tool reach; falling back to deny-all', {
      personalityId: personality.id,
      error: err instanceof Error ? err.message : String(err),
    });
    return { read: [], write: [] };
  }
}

/**
 * The `personalityFsReach` resolver handed to `CapabilityBackends`.
 *
 * It resolves per tool execution against the LIVE registry instead of storing a
 * derived `{read, write}`. Storing one froze the boundary at process start: an
 * edit to `~/.ethos/personalities/<id>/config.yaml` reached the character sheet
 * and the Documents root immediately, but the file tools kept refusing paths
 * the config plainly allowed until `ethos serve` was restarted. Capturing a
 * `PersonalityConfig` here would reintroduce exactly that, so the resolver
 * holds only the registry and looks the personality up by id — an in-memory map
 * lookup against the registry the surfaces already refresh, no disk I/O per
 * call. Taking the id per call is also what makes a mid-session `/personality`
 * switch resolve the new personality's reach.
 *
 * An id the registry does not know degrades to deny-all with a warning, never
 * to the active personality's (wider) set — same direction as the
 * `EmptySubstitutionError` degradation above.
 */
export function createPersonalityFsReachResolver(
  personalities: Pick<PersonalityRegistry, 'get' | 'getDefault'>,
  vars: { ethosHome: string; cwd: string },
  log: Logger,
): (personalityId?: string) => { read: string[]; write: string[] } {
  return (personalityId?: string) => {
    const person = personalityId ? personalities.get(personalityId) : personalities.getDefault();
    if (!person) {
      log.warn('fs_reach: unknown personality; falling back to deny-all', { personalityId });
      return { read: [], write: [] };
    }
    return derivePersonalityFsReach(person, vars, log);
  };
}

/**
 * The `personalityFsWriteDeny` resolver handed to `CapabilityBackends` — the
 * calling personality's own definition files, which every `ScopedFsImpl`
 * refuses to write (`personalityWriteDeny` in `@ethosagent/core`). It needs no
 * registry lookup for a named id: the list depends only on `ethosHome` and the
 * id itself. An absent id resolves the default personality, the same
 * personality `createPersonalityFsReachResolver` resolves for it.
 */
export function createPersonalityFsWriteDenyResolver(
  personalities: Pick<PersonalityRegistry, 'getDefault'>,
  ethosHome: string,
): (personalityId?: string) => string[] {
  return (personalityId?: string) =>
    personalityWriteDeny(ethosHome, personalityId ?? personalities.getDefault().id);
}

/**
 * The `personalityNetworkPolicy` resolver handed to `CapabilityBackends`.
 *
 * Same shape and same reasons as `createPersonalityFsReachResolver` above: it
 * closes over the LIVE registry and takes the personality id per tool call.
 * This used to be `activePerson.safety?.network ?? {}` — one snapshot of ONE
 * personality, applied to every personality in the process. Two failures came
 * out of that: a `safety.network.allow` set on any non-default personality was
 * never read (so every tool declaring `allowedHosts: ['*']` resolved to an
 * empty host set and denied every URL), and an edit to the policy on disk did
 * nothing until the process was rebuilt.
 *
 * An id the registry does not know degrades to the empty policy — the same
 * value an absent `safety.network` block yields: open public internet under
 * the `safeFetch` floor (`resolveCapabilities`, packages/core/src/
 * capability-resolver.ts). The unknown id gets no allow list and no deny list
 * of its own, which is why the fallback is logged.
 */
export function createPersonalityNetworkPolicyResolver(
  personalities: Pick<PersonalityRegistry, 'get' | 'getDefault'>,
  log: Logger,
): (personalityId?: string) => NetworkPolicy {
  return (personalityId?: string) => {
    const person = personalityId ? personalities.get(personalityId) : personalities.getDefault();
    if (!person) {
      log.warn('network policy: unknown personality; falling back to empty policy', {
        personalityId,
      });
      return {};
    }
    return person.safety?.network ?? {};
  };
}

/**
 * Build the core infrastructure for createAgentLoop:
 *  - LLM + memory provider registries (built-ins registered)
 *  - Personalities loaded + active personality resolved
 *  - DockerSandbox initialized
 *  - HookRegistry created
 *  - Session compose (session store + kvStore factory)
 *  - CapabilityBackends constructed
 *  - ToolRegistry (DefaultToolRegistry) with reducers registered
 *  - ClarifyBridge
 *
 * Every resource it opens registers its release on `disposers` right after
 * construction (F06), so `createAgentLoop` can roll a failed boot back and
 * `CreateAgentLoopResult.dispose` can take a finished one down.
 */
export async function buildInfrastructure(
  wiringCtx: WiringContext,
  config: WiringConfig,
  opts: CreateAgentLoopOptions,
  disposers: DisposerStack,
): Promise<InfrastructureResult> {
  const { dataDir, log } = wiringCtx;

  // -------------------------------------------------------------------------
  // Provider registries — created first so plugins can register into them.
  // -------------------------------------------------------------------------

  // LLM provider registry — built-ins registered here; plugins add more via
  // registerLLMProvider. Built-in factories resolve the API key through
  // SecretsResolver first (ref: `providers/<name>/apiKey`), falling back to
  // the raw config value for backward compatibility.
  const llmProviders = new DefaultLLMProviderRegistry();
  await activateFirstPartyPlugins(
    [
      {
        id: '@ethosagent/llm-anthropic',
        activate: activateAnthropic,
        contractMajor: ANTHROPIC_CONTRACT,
      },
      {
        id: '@ethosagent/llm-openai-compat',
        activate: activateOpenaiCompat,
        contractMajor: OPENAI_COMPAT_CONTRACT,
      },
      {
        id: '@ethosagent/llm-azure',
        activate: activateAzure,
        contractMajor: AZURE_CONTRACT,
      },
      {
        id: '@ethosagent/llm-codex',
        activate: activateCodex,
        contractMajor: CODEX_CONTRACT,
      },
      {
        id: '@ethosagent/llm-bedrock',
        activate: activateBedrock,
        contractMajor: BEDROCK_CONTRACT,
      },
      {
        id: '@ethosagent/llm-gemini-native',
        activate: activateGeminiNative,
        contractMajor: GEMINI_NATIVE_CONTRACT,
      },
      // This array is SEPARATE from registerBuiltinProviders' registrations —
      // it serves the `ethos chat` path while that one serves createLLM /
      // probeProvider. A provider registered in only one of the two exists in
      // `ethos setup` and not in `ethos chat`, or the reverse.
      {
        id: '@ethosagent/llm-xai',
        activate: activateXai,
        contractMajor: XAI_CONTRACT,
      },
    ],
    llmProviders,
    log,
  );
  registerRemainingBuiltinProviders(llmProviders);

  // Execution backend registry — built-ins registered here; plugins register through the same
  // view. Every resolve goes through the trust gate: a `<pluginId>/<name>` backend resolves only
  // when `execution.trustedExecutionPlugins` lists its plugin (`guardedExecutionRegistry`).
  const executionBackends = guardedExecutionRegistry(
    new DefaultExecutionBackendRegistry(),
    () => config.execution?.trustedExecutionPlugins,
    log,
  );
  executionBackends.register('local', (ctx) => new LocalExecutionBackend(ctx));
  executionBackends.register('docker', (ctx) => new DockerExecutionBackend(ctx));
  executionBackends.register('ssh', (ctx) => new SshExecutionBackend(ctx));
  // Cloud sandbox providers (plan 08). The `fake` only under the dev flag (S5).
  const sandboxProviders = new DefaultSandboxProviderRegistry();
  const devProviders = opts.devSandboxProviders ?? [];
  // A replay arm's overlay refuses every write; its runtime gets `replay.sandboxStorage` instead.
  const storage = opts.replay?.sandboxStorage ?? wiringCtx.storage;
  // G-MSN-WSFOLDER: the docker box's one possible mount, bound to the mission runtime later (`missionAct`).
  const workspaceMounts = createMissionWorkspaceMounts({ stateDir: dataDir });
  registerBuiltinSandboxProviders(sandboxProviders, {
    devProviders,
    storage,
    dataDir,
    dockerWorkspaceMount: workspaceMounts.mountFor,
    dockerOwnerOpenNetwork: workspaceMounts.networkOpenFor,
  });
  const sandboxRuntime = composeSandbox({
    sandbox: config.executionSandbox,
    registry: sandboxProviders,
    dataDir,
    storage,
    secrets: config.secretsResolver ?? NO_SECRETS,
    logger: log,
    // Managers (and so reapers) are built lazily, on a sandbox posture's first exec. A replay arm
    // is one-shot and starts none (a host process reaps the same `sandboxes.db`); same probe.
    startReapers: !opts.replay,
    probe: 'run',
    // Every lifecycle kind (created, restored, hibernated, destroyed, lost, seed), metadata only,
    // as a `sandbox.lifecycle` event (plan 08 Task 1.5.1; sandbox-lifecycle-event.ts).
    onEvent: (key, entry) =>
      opts.observability?.recordSandboxLifecycle(sandboxLifecycleInput(key, entry)),
  });
  // Pushed before the routing's own disposer, so it runs AFTER the backends hibernate.
  disposers.push('sandbox runtime', () => sandboxRuntime.dispose());
  // Instances are NOT released here (F06 / G6): the execution routing
  // (`createExecutionRouting`, compose-tools.ts) is their single owner, because
  // a docker `SessionManager` wrapper disposes the registry instance it wraps
  // and a second pass over the registry would dispose that instance twice.

  // Memory provider registry — built-ins registered here; plugins add more via
  // registerMemoryProvider.
  //
  // The `markdown` and `vault` factories compose the SAME decorator stack
  // (history + approve-before-store gate) via composeGatedMemory — the backend
  // decides where content + history live; the pending queue and tombstones stay
  // rooted at ~/.ethos in both cases (gate machinery, not memory content).
  // `vector` composes the same gate without history (composeGatedVectorMemory).
  //
  // Cap drops must be audible (the Curator lesson, plan §3b): the pending queue
  // signals every at-cap drop through this seam — logged, plus an observability
  // event when an adapter is wired.
  const pendingCapObservability = {
    onCapExceeded: (info: { scopeId: string; droppedId: string; cap: number }) => {
      log.warn(
        `memory pending queue at cap (${info.cap}) for ${info.scopeId} — dropped oldest candidate ${info.droppedId}`,
      );
      opts.observability?.recordMemoryPendingCapDrop({ details: { ...info } });
    },
  };
  const memoryProviders = new DefaultMemoryProviderRegistry();
  memoryProviders.register('markdown', ({ dataDir: dir }) => {
    // Agent tool writes flow through this provider; composeGatedMemory wraps it
    // in the history decorator so every mutation is auditable. Dream turns write
    // through the same handle and are relabelled from their `dream:` sessionKey
    // (§2.1).
    const { memoryProvider } = composeMemory(
      { ...wiringCtx, dataDir: dir },
      config.memoryCharLimits ? { charLimits: config.memoryCharLimits } : undefined,
    );
    const history = new HistoryStore({ dataDir: dir, storage: wiringCtx.storage });
    return composeGatedMemory({
      base: memoryProvider,
      history,
      ...(config.memoryApproval ? { approval: config.memoryApproval } : {}),
      dataDir: dir,
      storage: wiringCtx.storage,
      observability: pendingCapObservability,
    }).provider;
  });
  memoryProviders.register('vector', ({ dataDir: dir }) => {
    // Same approve-before-store gate, minus the history decorator (vector
    // keeps no provenance history) — see composeGatedVectorMemory.
    return composeGatedVectorMemory({
      base: new VectorMemoryProvider({ dir, storage: wiringCtx.storage }),
      ...(config.memoryApproval ? { approval: config.memoryApproval } : {}),
      dataDir: dir,
      storage: wiringCtx.storage,
      observability: pendingCapObservability,
    });
  });
  memoryProviders.register('vault', ({ dataDir: dir }) => {
    // ScopedStorage confinement + `.ethos-meta` history live in
    // buildVaultBackend; the gate stack composes identically to markdown, with
    // approve replaying through the VAULT provider handle.
    const { base, history } = buildVaultBackend({
      vault: config.memoryVault,
      storage: wiringCtx.storage,
      dataDir,
      logger: log,
    });
    return composeGatedMemory({
      base,
      history,
      ...(config.memoryApproval ? { approval: config.memoryApproval } : {}),
      dataDir: dir,
      storage: wiringCtx.storage,
      observability: pendingCapObservability,
    }).provider;
  });

  // World graph provider registry — 'sqlite' is the built-in backend; its file
  // is <dataDir>/worlds/graph.db. Resolved by name via `resolveWorldProvider`.
  const worldProviders = new DefaultWorldGraphProviderRegistry();
  worldProviders.register(
    'sqlite',
    ({ dataDir: dir, logger }) =>
      new SQLiteWorldGraphProvider(worldGraphDbPath(dir), {
        onError: (err) =>
          logger.warn(`world-sqlite: ${err instanceof Error ? err.message : String(err)}`),
      }),
  );

  // Storage backend registry — built-ins registered here; plugins add more
  // via registerStorage.
  const storageBackends = new DefaultStorageRegistry();
  storageBackends.register('fs', () => new FsStorage());
  // Dynamic import keeps the AWS SDK out of every boot — it loads only when the
  // s3 backend is actually resolved.
  storageBackends.register('s3', async (ctx) => {
    const { createS3Storage } = await import('@ethosagent/storage-s3');
    return createS3Storage(ctx.config, ctx.secrets);
  });

  // Voice provider registries — the built-in roster lives in one place
  // (`createBuiltinVoiceRegistries`) so diagnostics report exactly what the
  // running system has; plugins add more via registerSttProvider /
  // registerTtsProvider.
  const { sttProviders, ttsProviders, realtimeProviders } = createBuiltinVoiceRegistries();

  // -------------------------------------------------------------------------
  // Personalities
  // -------------------------------------------------------------------------

  const { personalities, activePerson } = await composePersonalities(wiringCtx, {
    personality: config.personality,
  });

  // ---------------------------------------------------------------------------
  // Constitution — operator-authoritative ceiling layered over personalities.
  // Malformed constitution → SAFE MODE: only built-ins load, read-only tools.
  // Hard violations throw ConstitutionViolationError and abort the run.
  // ---------------------------------------------------------------------------
  const constLoad = await loadConstitution(wiringCtx.storage, dataDir);
  let constitutionEnforcement: ConstitutionEnforcement | undefined;
  let constitution: Constitution | undefined;
  let effectiveActivePerson = activePerson;
  if (constLoad.status === 'malformed') {
    log.error(
      `Constitution malformed — entering SAFE MODE: ${constLoad.error} (see docs/content/using/how-to/safe-mode.md)`,
    );
    const safe = applySafeMode(personalities.list(), BUILTIN_PERSONALITY_IDS);
    const survivors = new Set(safe.map((p) => p.id));
    for (const p of personalities.list()) {
      if (!survivors.has(p.id)) personalities.remove(p.id);
    }
    effectiveActivePerson = personalities.getDefault();
  } else {
    constitution = constLoad.constitution;
    const result = enforceConstitution({
      constitution: constLoad.constitution,
      personalities: personalities.list(),
      ethosHome: dataDir,
      workingDir: wiringCtx.workingDir,
      log,
    });
    constitutionEnforcement = result.enforcement;
  }

  // -------------------------------------------------------------------------
  // Call-capture single-personality binding (decision 3) — validated against
  // the FINAL effective personality set (post safe-mode filtering).
  // -------------------------------------------------------------------------

  validateCallCaptureBinding(personalities.list(), config.callCapture);

  // -------------------------------------------------------------------------
  // Sandbox — shared by browser and code tools
  // -------------------------------------------------------------------------

  // init() is non-blocking when Docker is absent; tool sets gate themselves on isAvailable().
  const sandbox = new DockerSandbox();
  if (!opts.disableDocker) {
    await sandbox.init();
    if (!sandbox.isAvailable()) log.warn('Docker not available — run_code tool disabled');
  }

  // -------------------------------------------------------------------------
  // Hook registry — created early so kanban tools can be wired with it
  // -------------------------------------------------------------------------

  const hooks = new DefaultHookRegistry();
  // Missions Act (Task 2.5c): its grant gate must be the FIRST `before_tool_call` handler, so it is
  // registered here, before anything else can register one (`mission-act-binding.ts`).
  const missionAct = createMissionActBinding({
    sandbox: sandboxRuntime,
    hooks,
    hostGit: { stateDir: dataDir },
    workspaceMounts,
  });

  // -------------------------------------------------------------------------
  // Session compose — session store + kvStore share the same DB path
  // -------------------------------------------------------------------------

  const sessionCompose = composeSession(wiringCtx);
  // Four connections on sessions.db, all opened here and handed only to this
  // loop's own components — none is lent to a host beyond the loop's life.
  disposers.push('sessions.db (session store)', () => sessionCompose.sessionStore.close());
  disposers.push('sessions.db (context log)', () => sessionCompose.contextLog.close());
  // background-usage-accounting §5.4 — the ledger `usageMeter` writes through.
  disposers.push('sessions.db (usage ledger)', () => sessionCompose.usageLedger.close());
  disposers.push('sessions.db (kv stores)', () => sessionCompose.kvStoreFactory.close());

  // -------------------------------------------------------------------------
  // Capability backends
  // -------------------------------------------------------------------------

  const resolver = config.secretsResolver;
  const { safeFetch } = await import('@ethosagent/safety-network');
  const { defaultAlwaysDeny, personalityDefinitionFloor } = await import('@ethosagent/storage-fs');
  const attachmentCacheRoot = join(dataDir, 'cache', 'attachments');

  const capabilityBackends: CapabilityBackends = {
    kvStoreFactory: sessionCompose.kvStoreFactory,
    secretsBackend: async (ref: string) => {
      if (resolver) {
        const val = await resolver.get(ref);
        if (val !== null) return val;
      }
      // Self-contained env fallback so callers without MergedSecretsResolver still get env support
      const envKey = REF_TO_ENV.get(ref);
      if (envKey) {
        const envVal = process.env[envKey];
        if (envVal) return envVal;
      }
      throw new Error(`Secret ${ref} not found`);
    },
    storage: await storageBackends.resolve(config.storage?.backend ?? 'fs', {
      config: config.storage ?? {},
      secrets: config.secretsResolver ?? {
        get: async () => null,
        set: async () => {},
        delete: async () => {},
        list: async () => [],
      },
      logger: log,
    }),
    personalityFsReach: createPersonalityFsReachResolver(
      personalities,
      { ethosHome: dataDir, cwd: wiringCtx.workingDir },
      log,
    ),
    personalityFsWriteDeny: createPersonalityFsWriteDenyResolver(personalities, dataDir),
    // plan personality-memory-boundary G2-pre B — no `scopedFs` writes ANY
    // personality's definition; the same predicate every `ScopedStorage`
    // applies on its own (packages/storage-fs/src/sensitive-paths.ts). Both
    // floors cover `dataDir` beside `~/.ethos` and `ETHOS_STATE_DIR`
    // (verification round F2 — the desktop app's custom data folder is
    // neither).
    definitionWriteFloor: personalityDefinitionFloor([dataDir]),
    // post-merge round I1 — the same dirs for every `scopedFs`'s state-dir
    // exclusion and tainted state-dir write refusal.
    stateDirs: [dataDir],
    personalityNetworkPolicy: createPersonalityNetworkPolicyResolver(personalities, log),
    safeFetch,
    alwaysDenyPaths: defaultAlwaysDeny([dataDir]),
    // plan personality-memory-boundary G1-5 — what a shared call's `scopedFs`
    // refuses (`resolveCapabilities`); the turn's scoped Storage gets the same
    // roots through `AgentLoopConfig.privateMemoryRoots` (build-agent-loop).
    privateMemoryRoots: { stateDirs: [dataDir], extraRoots: privateMemoryExtraRoots(config) },
    attachmentCache: new FsAttachmentCache(new FsStorage(), attachmentCacheRoot),
    attachmentCacheRoot,
  };

  // -------------------------------------------------------------------------
  // Tool registry with reducers
  // -------------------------------------------------------------------------

  const reducerRegistry = new DefaultToolResultReducerRegistry();
  reducerRegistry.register(bashReducer);
  reducerRegistry.register(readFileReducer);
  reducerRegistry.register(kanbanListReducer);
  const tools = new DefaultToolRegistry(capabilityBackends, reducerRegistry);
  // Gated by `Tool.requiresApproval` (see its JSDoc); every approval surface
  // reads this lookup off the loop's hook registry.
  registerToolApprovalLookup(hooks, (name) => tools.get(name)?.requiresApproval === true);

  // -------------------------------------------------------------------------
  // Clarify bridge
  // -------------------------------------------------------------------------

  // `webBaseUrl` is the only thing the bridge needs from config: it fills
  // `meta.handbackUrl` on a browser-takeover row (see `ClarifyBridgeOptions`).
  // Unset — no public web address configured, or a caller that builds its own
  // `WiringConfig` without one (the desktop app) — leaves the field off.
  const clarifyBridge = new ClarifyBridge(
    new FileClarifyStore(new FsStorage(), join(dataDir, 'clarify')),
    config.webBaseUrl !== undefined ? { webBaseUrl: config.webBaseUrl } : {},
  );

  return {
    llmProviders,
    executionBackends,
    sandboxProviders,
    sandboxRuntime,
    memoryProviders,
    worldProviders,
    storageBackends,
    personalities,
    activePerson: effectiveActivePerson,
    sandbox,
    hooks,
    missionAct,
    sessionCompose,
    capabilityBackends,
    tools,
    clarifyBridge,
    sttProviders,
    ttsProviders,
    realtimeProviders,
    constitutionEnforcement,
    constitution,
  };
}
