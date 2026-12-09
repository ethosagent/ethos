// What the missions surfaces (CLI `ethos missions`, web `missions.*`) share (plan missions Task 1.9).
//
// One place binds the environment, so the two surfaces cannot drift (DT26):
//  - `createMissionEnvironment`: the real preflight probes and the "Runs on" ports, read live from
//    the config and the personality registry (no copy of either is kept).
//  - `runMissionPreflight`: `preflightMission` with `environment: true`, the constitution read
//    fresh from disk and those probes. The same function `MissionCharterService.save` runs a
//    subset of.
//  - `readMissionCharter` / `readMissionsSettings` / `saveMissionsSettings`: Storage reads and the
//    one atomic write of the constitution `missions` block (Settings → Missions, the CLI `settings`).
//  - `createStandaloneMissions`: a missions runtime for a process that is not a loop host (the CLI).
//    It is the same `composeMissions`, so a write takes `missions.write.lock` and answers
//    `missions_busy` when a host holds it.
//
// Every probe answers `null` (reported `skipped` with a reason) when this host cannot honestly tell;
// none returns a fake pass. Pinned by `__tests__/mission-surface.test.ts`.

import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { type EthosConfig, resolveGoalVerifier, resolveSandbox } from '@ethosagent/config';
import { validateMissions } from '@ethosagent/constitution';
import {
  CLAUDE_CODE_ACP_RUNNER_NAME,
  claudeCliAvailable,
} from '@ethosagent/execution-coding-agents';
import { probeDockerInfo } from '@ethosagent/execution-docker';
import { MetricsGoalStore } from '@ethosagent/goal-store/metrics';
import { pickCrossFamilyJudge } from '@ethosagent/goal-verifier';
import { constitutionBlockSha256, readConstitutionBlock } from '@ethosagent/initiative-runner';
import { NoopLogger } from '@ethosagent/logger';
import {
  type BlockedReason,
  BUILTIN_CODING_AGENT,
  breakerStatusOf,
  type CodingAgentRegistry,
  type MissionPosturePorts,
  type MissionRuntimePorts,
  type MissionStatus,
  openBlockedOf,
  type PausedClass,
  type PreflightProbes,
  type PreflightResult,
  parseCharter,
  pausedClassesOf,
  preflightMission,
  renderMissionStatus,
} from '@ethosagent/mission-runner';
import {
  type Constitution,
  type Goal,
  type Logger,
  type Mission,
  type MissionCharter,
  type PersonalityConfig,
  type PersonalityRegistry,
  resolveModelDisplay,
  type SecretsResolver,
  type Storage,
} from '@ethosagent/types';
import {
  composeMissions,
  type MissionsReadView,
  type MissionsRuntime,
  readMissionsConstitution,
} from './compose-missions';
import { writeConstitutionBlockLocked } from './constitution-write-lock';
import { DisposerStack } from './disposer-stack';
import {
  judgeCandidates,
  providerJudgeCandidates,
  workerFamilies,
} from './goal-verification-models';
import { createLazyInitiativeStore } from './initiatives';
import { createMissionHostGit, type MissionHostGitOptions } from './mission-act-binding';
import { createMissionPosturePorts, type MissionBoxes } from './mission-act-wiring';
import { createLazyGoalAudit } from './mission-goal-audit';
import { createMissionGitExec } from './mission-host-git';
import { createWorkspaceFolderProbe } from './mission-workspace-folder';
import { networkRestrictionOf } from './mission-workspace-network';
import { providerCredentialStatus, providerEntries } from './model-test';
import { toRoutingConfig } from './resolve-execution-posture';
import { BUILTIN_SANDBOX_PROVIDERS, isOffered } from './sandbox-builtins';

type MissionConfig = Pick<
  EthosConfig,
  | 'provider'
  | 'model'
  | 'apiKey'
  | 'providers'
  | 'baseUrl'
  | 'apiVersion'
  | 'region'
  | 'awsProfile'
  | 'modelRegistry'
  | 'modelRouting'
  | 'goals'
  | 'executionSandbox'
  | 'telegramToken'
  | 'telegram'
  | 'discordToken'
  | 'slackBotToken'
  | 'slack'
  | 'emailImapHost'
  | 'emailUser'
>;

export interface MissionEnvironmentDeps {
  personalities: Pick<PersonalityRegistry, 'get'>;
  /** The loaded config, read per call so an edit shows on the next check. Null: no config file yet. */
  config: () => Promise<MissionConfig | null>;
  secrets: SecretsResolver;
  /** Test seams; production uses `probeDockerInfo`, `claudeCliAvailable` and a localhost bind. */
  dockerInfo?: () => Promise<{ ok: boolean }>;
  claudeAvailable?: () => Promise<boolean>;
  portFree?: (port: number) => Promise<boolean>;
  /**
   * Whether `name` is a registered sandbox provider. Default: an offered built-in
   * (`BUILTIN_SANDBOX_PROVIDERS`); a host that also loads plugin providers passes its registry's `has`.
   */
  sandboxRegistered?: (name: string) => boolean;
  /** The registered sandbox provider names, for the "use docker" fix. Default: the offered built-ins. */
  sandboxProviderNames?: () => string[];
  /** The ethos state dir (`ETHOS_STATE_DIR` or `~/.ethos`): the workspace folder vet needs it. Absent: that check cannot tell. */
  stateDir?: string;
  /** The home dir `~` expands to in `workspace.folder`. Default: the user's home (a test seam). */
  homeDir?: string;
  /** A path exists on this machine (the git remote check). Default: `existsSync`. */
  pathExists?: (path: string) => boolean;
  /**
   * Whether the owner has saved initiative `id`; `null` cannot tell. Absent: the initiative check is
   * `skipped`. `createInitiativeSavedProbe` binds it to the initiative store.
   */
  initiativeSaved?: (id: string) => Promise<boolean | null>;
  /**
   * Whether the host that ticks missions composed the version planner and pre-mortem (the loop
   * host's `thinkLoop`, `buildThinkParts`); `null` cannot tell. Absent: the `think_ports` check is
   * `skipped`. A host that composes missions without a think loop answers `false`.
   */
  thinkPortsComposed?: () => Promise<boolean | null>;
}

const offeredBuiltins = (): string[] =>
  Object.entries(BUILTIN_SANDBOX_PROVIDERS)
    .filter(([, b]) => isOffered(b))
    .map(([name]) => name);

/** The granted `host[:port]`s the personality's `safety.network` policy would refuse (`mission-surface.test.ts`). */
function blockedHosts(
  policy: NonNullable<PersonalityConfig['safety']>['network'],
  hosts: readonly string[],
): string[] {
  const allow = policy?.allow ?? [];
  const deny = policy?.deny ?? [];
  return hosts.filter((host) => {
    const name = host.split(':')[0] ?? host;
    // A granted host is on this machine (`network_allow_not_local`): loopback is refused unless opted in.
    if (policy?.allow_private_urls !== true) return true;
    if (deny.includes(name) || deny.includes(host)) return true;
    const open = allow.length === 0 || allow.includes('*');
    return !open && !allow.includes(name) && !allow.includes(host);
  });
}

/**
 * The probe behind the preflight "initiative" check: `true` when the store holds `id`. A host with
 * no `initiatives.db` has saved none, and the probe never creates the file
 * (`createLazyInitiativeStore.ready`).
 */
export function createInitiativeSavedProbe(deps: {
  storage: Storage;
  dataDir: string;
}): (id: string) => Promise<boolean | null> {
  return async (id) => {
    const lazy = createLazyInitiativeStore({ storage: deps.storage, dataDir: deps.dataDir });
    try {
      if (!(await lazy.ready())) return false;
      return lazy.recall.get(id) !== null;
    } catch {
      return null;
    } finally {
      lazy.close();
    }
  };
}

const builtinRegistered = (name: string): boolean => {
  const b = BUILTIN_SANDBOX_PROVIDERS[name];
  return b !== undefined && isOffered(b);
};

/**
 * The one status sentence and verb for a mission, with the context the read view can give it: the
 * latest effect and the next adopted item for a mission that builds (level 1 and up). The web
 * `missions.list/get` and the CLI `list/show` both call this, so no surface composes its own
 * (`renderMissionStatus`, pinned by `mission-status-copy.test.ts`; the callers by
 * `missions-rpc.test.ts` and `missions-cli.test.ts`). `personalityName` is null when the
 * personality is missing.
 */
export function missionStatusOf(
  m: Mission,
  view: Pick<MissionsReadView, 'listEvents' | 'listBacklog'>,
  ctx: { personalityName: string | null; enabled: boolean },
): MissionStatus & { pausedClasses?: PausedClass[]; blocked?: BlockedReason } {
  let last: string | undefined;
  let next: string | undefined;
  if (m.state === 'active' && m.level > 0) {
    const lastEvent = view
      .listEvents(m.id, { limit: 50 })
      .reverse()
      .find((e) => e.kind === 'action');
    next = view.listBacklog(m.id, 'adopted')[0]?.title;
    if (lastEvent !== undefined) {
      try {
        const p: unknown = JSON.parse(lastEvent.payloadJson);
        const title = typeof p === 'object' && p !== null ? Reflect.get(p, 'title') : undefined;
        if (typeof title === 'string' && title !== '') last = title;
      } catch {
        // an unreadable payload reads as no effect yet
      }
    }
  }
  const paused = m.state === 'active' ? pausedClassesOf(view.listEvents(m.id)) : [];
  const breaker = breakerStatusOf(paused);
  // An open `blocked` reason (`noteBlocked`): the same words on every surface, with what to do.
  const blocked =
    m.state === 'active' || m.state === 'paused' ? openBlockedOf(view.listEvents(m.id)) : undefined;
  return {
    ...renderMissionStatus({
      mission: m,
      ...(breaker !== undefined ? { breaker } : {}),
      ...(blocked !== undefined ? { blocked } : {}),
      personality: ctx.personalityName === null ? null : { name: ctx.personalityName },
      missionsEnabled: ctx.enabled,
      ...(last !== undefined ? { last } : {}),
      ...(next !== undefined ? { next } : {}),
    }),
    // Every surface reads the paused classes from here, so a pause is never only on a chat card.
    ...(paused.length > 0 ? { pausedClasses: paused } : {}),
    ...(blocked !== undefined ? { blocked } : {}),
  };
}

export interface MissionEnvironment {
  probes: PreflightProbes;
  runtime: MissionRuntimePorts;
  defaultSandboxProvider(): Promise<string | undefined>;
}

const DOCKER_PROVIDERS: ReadonlySet<string> = new Set(['sandbox-docker', 'docker']);

/** True when nothing listens on `port` at localhost: a bind either succeeds (free) or says EADDRINUSE. */
function localPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, '127.0.0.1');
  });
}

export function createMissionEnvironment(deps: MissionEnvironmentDeps): MissionEnvironment {
  const dockerInfo = deps.dockerInfo ?? probeDockerInfo;
  const claudeAvailable = deps.claudeAvailable ?? claudeCliAvailable;

  /** The cross-family judge the goal verifier would pick for `personalityId` (same rules as `goal-verification.ts`). */
  async function judgeFor(
    personalityId: string,
  ): Promise<{ alias: string; family: string } | null> {
    const config = await deps.config();
    if (config === null) return null;
    const settings = resolveGoalVerifier(config);
    const personality = deps.personalities.get(personalityId);
    const families = workerFamilies(config, personality, personalityId, settings.families);
    const fallback = settings.judge.models.length === 0;
    const { candidates } = fallback
      ? { candidates: providerJudgeCandidates(config) }
      : judgeCandidates(config, settings.judge.models);
    const pick = pickCrossFamilyJudge(families.families, candidates, settings.families);
    return pick.pick ? { alias: pick.pick.alias, family: pick.pick.family } : null;
  }

  const probes: PreflightProbes = {
    personalityExists: async (id) => deps.personalities.get(id) !== undefined,
    llmKeyPresent: async (personalityId) => {
      const config = await deps.config();
      if (config === null) return false;
      const provider = deps.personalities.get(personalityId)?.provider ?? config.provider;
      if (provider === undefined) return false;
      const entries = providerEntries(config).filter((e) => e.entry.provider === provider);
      for (const ref of entries) {
        const status = await providerCredentialStatus(ref.entry, deps.secrets);
        if (status === 'set' || status === 'not_needed') return true;
      }
      return false;
    },
    hasCrossFamilyJudge: async (personalityId) => (await judgeFor(personalityId)) !== null,
    // Same rule as `GoalVerification.judgeCanVote` (goal-verification.ts): a cross judge, else the worker's own
    // family judging alone under `sameFamily: allow`. Without either, `goal_propose_checks` drops the rubric.
    hasJudge: async (personalityId) => {
      const config = await deps.config();
      if (config === null) return null;
      if (resolveGoalVerifier(config).judge.sameFamily === 'allow') return true;
      return (await judgeFor(personalityId)) !== null;
    },
    ...(deps.thinkPortsComposed !== undefined
      ? { thinkPortsComposed: deps.thinkPortsComposed }
      : {}),
    dockerRunning: async () => (await dockerInfo()).ok,
    portFree: deps.portFree ?? localPortFree,
    // A docker provider is reachable only when it is a registered sandbox provider AND Docker answers:
    // an unregistered name passes a Docker ping yet every box exec is refused.
    sandboxReachable: async (provider) => {
      if (!DOCKER_PROVIDERS.has(provider)) return null;
      if (!(deps.sandboxRegistered ?? builtinRegistered)(provider)) return false;
      return (await dockerInfo()).ok;
    },
    // The built-in coder (`ethos`) is no runner: it works when the personality can run a shell.
    codingAgentInstalled: async (name, personalityId) => {
      if (name === BUILTIN_CODING_AGENT) {
        if (personalityId === undefined) return null;
        return deps.personalities.get(personalityId)?.toolset?.includes('terminal') === true;
      }
      return name === CLAUDE_CODE_ACP_RUNNER_NAME ? claudeAvailable() : false;
    },
    ownerChannelConfigured: async (platform) => {
      const config = await deps.config();
      if (config === null) return false;
      switch (platform) {
        case 'telegram':
          return (config.telegram?.bots?.length ?? 0) > 0 || Boolean(config.telegramToken);
        case 'slack':
          return (config.slack?.apps?.length ?? 0) > 0 || Boolean(config.slackBotToken);
        case 'discord':
          return Boolean(config.discordToken);
        case 'email':
          return Boolean(config.emailImapHost && config.emailUser);
        default:
          return null;
      }
    },
    // The same answer the loop host's posture gives (`createSurfaceMissionPosture`), so the CLI and
    // the web say pass or fail instead of "cannot tell".
    personalityToolsInSandbox: (personalityId, provider) =>
      createSurfaceMissionPosture({
        personalities: deps.personalities,
        config: deps.config,
      }).toolsInSandbox(personalityId, provider),
    setupSettings: async () => {
      const config = await deps.config();
      if (config === null) return null;
      const v = resolveGoalVerifier(config);
      const workloads = config.executionSandbox?.workloads;
      return {
        verifier: {
          mode: v.mode,
          personalities: v.personalities === 'all' ? [] : [...v.personalities],
          image: v.image,
        },
        goalsInSandbox: workloads === undefined || workloads.includes('goals'),
        sandboxProviders: (deps.sandboxProviderNames ?? offeredBuiltins)(),
      };
    },
    gitRemoteExists: async (remote) => (deps.pathExists ?? existsSync)(remote),
    // `workspace.folder` (G-MSN-WSFOLDER): the read-only host vet. Without a state dir it cannot tell.
    workspaceFolder:
      deps.stateDir === undefined
        ? async () => null
        : createWorkspaceFolderProbe({
            stateDir: deps.stateDir,
            ...(deps.homeDir !== undefined ? { home: deps.homeDir } : {}),
          }),
    ...(deps.initiativeSaved ? { initiativeSaved: deps.initiativeSaved } : {}),
    // G-MSN-WSNET (review M1): the restriction the box's open default yields to; the same function the box asks.
    networkRestriction: async (personalityId) =>
      networkRestrictionOf({
        ceiling: resolveSandbox((await deps.config())?.executionSandbox).egressAllow,
        policy: deps.personalities.get(personalityId)?.safety?.network,
      }),
    networkBlocked: async (personalityId, hosts) => {
      const personality = deps.personalities.get(personalityId);
      return personality === undefined ? null : blockedHosts(personality.safety?.network, hosts);
    },
  };

  const defaultSandboxProvider = async (): Promise<string | undefined> =>
    (await deps.config())?.executionSandbox?.provider;

  const runtime: MissionRuntimePorts = {
    personality: (id) => {
      const p: PersonalityConfig | undefined = deps.personalities.get(id);
      return p === undefined
        ? undefined
        : { id: p.id, name: p.name, model: resolveModelDisplay(p.model, ''), provider: p.provider };
    },
    machineModel: async () => {
      const config = await deps.config();
      // Real turns resolve rung 5 (`resolveModel`, packages/core/src/model-resolution.ts): the
      // registry default when one is set, not the legacy top-level model.
      const registry = config?.modelRegistry;
      const fallback =
        registry?.default && Object.hasOwn(registry.entries, registry.default)
          ? registry.entries[registry.default]
          : undefined;
      if (fallback?.modelId && fallback.provider) {
        return { model: fallback.modelId, provider: fallback.provider };
      }
      return config?.model && config.provider
        ? { model: config.model, provider: config.provider }
        : undefined;
    },
    defaultSandboxProvider,
    judge: judgeFor,
    ...(probes.networkRestriction !== undefined
      ? { networkRestriction: probes.networkRestriction }
      : {}),
  };
  return { probes, runtime, defaultSandboxProvider };
}

/**
 * Every check a save runs plus the environment checks, on the constitution as it is on disk now.
 * The surfaces call this and nothing else (CLI `preflight`, web `missions.preflight`).
 */
export async function runMissionPreflight(deps: {
  storage: Storage;
  dataDir: string;
  env: MissionEnvironment;
  yaml: string;
  now?: Date;
}): Promise<PreflightResult> {
  return preflightMission({
    yaml: deps.yaml,
    constitution: await readMissionsConstitution(deps.storage, deps.dataDir),
    probes: deps.env.probes,
    environment: true,
    defaultSandboxProvider: await deps.env.defaultSandboxProvider(),
    now: deps.now ?? new Date(),
  });
}

/** `~/.ethos/missions/<id>/charter.yaml` through Storage; null when absent or unparseable. */
export async function readMissionCharterFile(
  storage: Storage,
  dataDir: string,
  missionId: string,
): Promise<{ yaml: string; charter: MissionCharter | null } | null> {
  const yaml = await storage.read(join(dataDir, 'missions', missionId, 'charter.yaml'));
  if (yaml === null) return null;
  const parsed = parseCharter(yaml);
  return { yaml, charter: parsed.ok ? parsed.charter : null };
}

/** The constitution `missions` block as the engine reads it (a malformed file reads as off). */
export async function readMissionsSettings(
  storage: Storage,
  dataDir: string,
): Promise<NonNullable<Constitution['missions']>> {
  return (await readMissionsConstitution(storage, dataDir)).missions ?? {};
}

/**
 * The compare-and-set token of the `missions` block: SHA-256 of the block as written in
 * constitution.yaml (keys sorted; an absent block hashes as `{}`). Settings → Missions and
 * `ethos missions settings` show it with the block and send it back with a save.
 */
export async function readMissionsSettingsSha256(
  storage: Storage,
  dataDir: string,
): Promise<string> {
  const raw = await storage.read(join(dataDir, 'constitution.yaml'));
  return constitutionBlockSha256(readConstitutionBlock(raw, 'missions'));
}

export type SaveMissionsSettingsResult =
  | { ok: true; settings: NonNullable<Constitution['missions']>; sha256: string }
  | { ok: false; error: string; conflict?: true; busy?: true };

/**
 * The only writer of the constitution `missions` block (Settings → Missions, `ethos missions
 * settings`): validates with `validateMissions` (an unknown key fails), then writes the block
 * through `writeConstitutionBlock` (the one writer of constitution.yaml blocks, shared with the
 * web `constitutionSave` for `initiatives`: queued in process, held under a cross-process lock,
 * compare-and-set on the file's SHA-256, every other byte as written). With `expectedSha256` the save is refused as a `conflict` unless the
 * block on disk still hashes to it, checked on the same text the splice is built from. Pinned by
 * `__tests__/mission-surface.test.ts` and the settings tests in `missions-rpc-settings.test.ts`.
 * Limitation: without `expectedSha256` a save is last-write-wins on the block (another process's
 * write is excluded for the splice itself by `writeConstitutionBlockLocked`, not merged).
 */
export async function saveMissionsSettings(
  storage: Storage,
  dataDir: string,
  raw: unknown,
  opts: { expectedSha256?: string } = {},
): Promise<SaveMissionsSettingsResult> {
  const block = validateMissions(raw);
  if ('error' in block) return { ok: false, error: block.error };
  const { expectedSha256 } = opts;
  const written = await writeConstitutionBlockLocked(
    storage,
    join(dataDir, 'constitution.yaml'),
    'missions',
    block,
    expectedSha256 === undefined
      ? undefined
      : (text) =>
          constitutionBlockSha256(readConstitutionBlock(text, 'missions')) === expectedSha256,
  );
  if (!written.ok) return written;
  return { ok: true, settings: block, sha256: constitutionBlockSha256(block) };
}

/** A goal port for a process that only surfaces missions: it never creates a goal. */
const NO_GOALS = {
  create: (): never => {
    throw new Error('mission_surface_only: a surface process does not create goals');
  },
  list: (): never[] => [],
  get: (): null => null,
  // The landing gate's reads (`ComposeMissionsDeps.goalStore`): no goals, so no accept and nothing landable.
  getEvents: (): never[] => [],
  listReviews: (): never[] => [],
  getAttempts: (): never[] => [],
  getLock: (): null => null,
};

/** A process with no sandbox: no mission has a box here. */
const NO_BOXES: MissionBoxes = { managerFor: async () => null };

/**
 * The posture port for a process with no loop (the CLI, the web fallback): whether the personality's
 * tools are routed to the charter's sandbox provider, read from the loaded config
 * (`createMissionPosturePorts`, `routing` branch). The loop host passes its own resolved posture
 * instead (`executionPostureFor`). An unreadable config answers `null`: `posture_unknown`.
 */
export function createSurfaceMissionPosture(deps: {
  personalities: Pick<PersonalityRegistry, 'get'>;
  config: () => Promise<Pick<EthosConfig, 'executionSandbox'> | null>;
}): MissionPosturePorts {
  return createMissionPosturePorts({
    personalities: deps.personalities,
    routing: async () => {
      const config = await deps.config();
      return config === null ? null : (toRoutingConfig(config.executionSandbox) ?? {});
    },
    defaultSandboxProvider: async () => (await deps.config())?.executionSandbox?.provider,
    workloads: async () => (await deps.config())?.executionSandbox?.workloads,
  });
}

/** The ACP runner names a loop host would register with mission deps: every `background.acp.agents` entry. */
export function surfaceCodingAgents(
  config: Pick<EthosConfig, 'background'> | null,
): CodingAgentRegistry {
  const names = new Set(Object.keys(config?.background?.acp?.agents ?? {}));
  return { has: (name) => names.has(name) };
}

export interface StandaloneMissions {
  missions: MissionsRuntime;
  /** Closes the ledger. Idempotent. */
  dispose(): Promise<void>;
}

/**
 * The missions runtime for a process that does not host the loop (the CLI): the same
 * `composeMissions`, so saves and state changes take `missions.write.lock` and answer
 * `missions_busy` while a host ticks. It never ticks and never creates a goal, and nothing opens
 * (no `missions.db`, no lock file) while missions are off and no ledger exists.
 */
export function createStandaloneMissions(deps: {
  storage: Storage;
  dataDir: string;
  personalities: Pick<PersonalityRegistry, 'get'>;
  log?: Logger;
  probes?: Partial<PreflightProbes>;
  defaultSandboxProvider?: () => Promise<string | undefined>;
  /**
   * The loaded config (a snapshot: the CLI's, or the web's at the first call). It derives the
   * posture (`createSurfaceMissionPosture`) and the coding-agent registry (`surfaceCodingAgents`)
   * unless those are passed. Absent: a level 1+ mission cannot activate here (`posture_unchecked`,
   * fail closed). Limitation: a config edit is seen by the next process, not this one. Pinned by
   * `mission-surface-ports.test.ts`.
   */
  config?: Pick<EthosConfig, 'executionSandbox' | 'background'> | null;
  /** Overrides the posture `config` derives. */
  posture?: MissionPosturePorts;
  /** Overrides the coding-agent registry `config` derives. */
  codingAgents?: CodingAgentRegistry;
  /** How long a write waits for `missions.write.lock` before it answers `missions_busy`; default 15 s. */
  writeLockWaitMs?: number;
  /**
   * Host-side git, built by the SAME factory the loop host uses (`createMissionHostGit`, `stateDir` =
   * the data dir in both): it binds the `git_push` / `git_merge` undo and redo ports, so the owner's
   * `ethos missions undo|redo` works without a running server. Only `where: 'remote'` git runs here
   * (the CLI has no box). With it, goal reads come from `goals.db` (opened on first read, only when it
   * exists): the redo's "only what was verified" check needs the goal's `verifiedSha`. Absent: no git
   * ports, and an undo or redo of a push or merge answers `no_undo_port` / `not_redoable`.
   * Pinned by `mission-surface-git-ports.test.ts`.
   */
  hostGit?: MissionHostGitOptions;
}): StandaloneMissions {
  const disposers = new DisposerStack();
  const initiatives = createLazyInitiativeStore({ storage: deps.storage, dataDir: deps.dataDir });
  disposers.push('initiatives', () => initiatives.close());
  const goalAudit = createLazyGoalAudit(deps.storage, deps.dataDir);
  disposers.push('goal-audit', goalAudit.close);
  const snapshot = deps.config;
  const posture =
    deps.posture ??
    (snapshot === undefined
      ? undefined
      : createSurfaceMissionPosture({
          personalities: deps.personalities,
          config: async () => snapshot,
        }));
  const codingAgents =
    deps.codingAgents ?? (snapshot === undefined ? undefined : surfaceCodingAgents(snapshot));
  // Late bound: the remote is the charter's grant, read through the runtime built below.
  let built: MissionsRuntime | undefined;
  const git =
    deps.hostGit === undefined
      ? undefined
      : createMissionHostGit(deps.hostGit, async (missionId) => built?.act.gitRemoteOf(missionId));
  let goals: MetricsGoalStore | null | undefined;
  const goalsPath = join(deps.dataDir, 'goals.db');
  const readGoal = (id: string): Goal | null => {
    if (goals === undefined) {
      goals = existsSync(goalsPath) ? new MetricsGoalStore(goalsPath) : null;
      if (goals !== null) {
        const opened = goals;
        disposers.push('goals', () => opened.close());
      }
    }
    return goals?.get(id) ?? null;
  };
  const missions = composeMissions({
    storage: deps.storage,
    dataDir: deps.dataDir,
    log: deps.log ?? new NoopLogger(),
    personalities: deps.personalities,
    initiatives,
    goalStore: git === undefined ? NO_GOALS : { ...NO_GOALS, get: readGoal },
    goalAudit: goalAudit.open,
    disposers,
    ...(git === undefined
      ? {}
      : {
          // No box in this process: a `worktree` call answers a failure (`createMissionGitExec`).
          gitExec: createMissionGitExec({ host: git.host, boxes: NO_BOXES }),
          ports: { stagingDirOf: git.stagingDirOf },
        }),
    ...(deps.probes ? { probes: deps.probes } : {}),
    ...(deps.defaultSandboxProvider ? { defaultSandboxProvider: deps.defaultSandboxProvider } : {}),
    ...(posture ? { posture } : {}),
    ...(codingAgents ? { codingAgents } : {}),
    ...(deps.writeLockWaitMs !== undefined ? { writeLockWaitMs: deps.writeLockWaitMs } : {}),
  });
  built = missions;
  return { missions, dispose: () => disposers.dispose() };
}

/**
 * The state machine and the charter service refuse with `Error("<code>: <why>")` (the code is the
 * contract; `state-machine.ts`). Surfaces turn that into their own typed error through this one
 * parse, so the CLI and the web map the same codes. `null` for an error that carries none.
 */
export function missionErrorOf(err: unknown): { code: string; message: string } | null {
  if (!(err instanceof Error)) return null;
  const m = /^([a-z][a-z0-9_]*): ([\s\S]*)$/.exec(err.message);
  return m?.[1] === undefined ? null : { code: m[1], message: m[2] ?? '' };
}
