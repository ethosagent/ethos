// Runtime diagnostics shared by `ethos doctor` and the `diagnose` tool (plan actionable-failures
// §4.7 / L2.1). `checkDockerSandbox` (moved verbatim from apps/ethos doctor-decisions.ts, which
// re-exports it) answers "which personalities are docker, and is the image there" for the whole
// install; `diagnoseRuntime` answers the same questions, plus daemon reachability with the real
// `docker info` stderr (D13 / K4), for ONE personality, from the same `resolveTurn` the exec tools use.
//
// Read-only: `diagnoseRuntime` spawns only `docker info` and `docker image inspect` (the injected
// `probeDockerInfo` / `inspectImage`); backend resolution is the same `resolveTurn` the prompt-note
// injectors run every turn. It pulls nothing, runs no fix and writes no state. Its output is pinned
// to an allowlist of fields and check ids (__tests__/runtime-diagnostics.test.ts, "allowlisted
// fields"), so a new field must be reviewed there. The remedies are the typed errors' own
// (`execution-docker`), so a failure and its diagnosis cannot disagree about the fix.
//
// KNOWN LIMIT: the `docker info` stderr (capped at 500 chars) and `buildError` text pass through
// verbatim, as do host mount paths and an ssh `user@host`. The tool is `outputIsUntrusted` and is
// excluded from shared-audience turns (`SHARED_AUDIENCE_EXCLUDED_TOOLS`, packages/core
// agent-loop/audience.ts), but nothing here redacts them.

import { type EthosConfig, ethosDir } from '@ethosagent/config';
import {
  DockerImageNotPulledError,
  DockerUnavailableError,
  type ImagePresence,
  InvalidImageRefError,
  MissingDockerImageError,
} from '@ethosagent/execution-docker';
import {
  type ExecutionBackend,
  type ExecutionPosture,
  type MountSpec,
  type PersonalityConfig,
  remedyOf,
  type ToolRemedy,
} from '@ethosagent/types';
import { resolveExecRefusal } from './exec-refusal';
import {
  buildExecutionPosture,
  type ContainerizedDetectionInput,
  sandboxRoutedProvider,
  toRoutingConfig,
} from './resolve-execution-posture';

/**
 * Docker sandbox readiness: which personalities resolve to the `docker`
 * posture on this machine, and whether `execution.docker.image` gives them an
 * image to run in. Without one every exec tool those personalities call
 * refuses (`MissingDockerImageError`, extensions/execution-docker) — this is
 * the command whose job is to say so before a turn finds out.
 *
 * The posture is `buildExecutionPosture` (packages/wiring), the same resolver
 * the character sheet prints, fed the image the config owner kept (an
 * unpinned value was already dropped and reported as a parse warning). A
 * warning, not a hard failure: a deployment may carry exec-bearing built-ins
 * it never runs, and doctor's exit code is read by CI.
 */
export interface DockerSandboxReport {
  /** The pinned image, when configured. */
  image?: string;
  /** Ids whose posture is `docker`, sorted. */
  dockerPersonalities: string[];
  /** The refusal those personalities' exec tools return — set only when there is no image AND at least one docker personality. */
  missingMessage?: string;
  /** `id → provider` for each exec personality routed to a cloud sandbox (`sandboxRoutedProvider`); a routed one is not docker. */
  routed?: string[];
  /** `sandboxNotRouted` hints: a sandbox is configured, this personality is not in it, and it cannot run. */
  notRouted?: string[];
  /**
   * Whether `image` is in the local Docker cache (plan actionable-failures §4.6). Set only when an
   * image is configured, at least one personality is docker, and the caller passed an inspector;
   * `unknown` (daemon down, odd stderr) never warns. Pinned by `__tests__/doctor-docker-image.test.ts`.
   */
  imagePulled?: 'present' | 'missing' | 'unknown';
  /**
   * `docker info` outcome with its stderr (plan D13 / K4). Set only when at least one personality
   * is docker and the caller passed `probeDaemon`. Pinned by `doctor-docker-daemon.test.ts`.
   */
  daemon?: { ok: boolean; stderr: string };
}

export async function checkDockerSandbox(
  config: EthosConfig | null,
  personalities: readonly PersonalityConfig[],
  opts: {
    containerized?: ContainerizedDetectionInput;
    /** `inspectDockerImage` (re-exported by `@ethosagent/wiring`); omitted → presence is not probed. */
    inspectImage?: (ref: string) => Promise<'present' | 'missing' | 'unknown'>;
    /** `probeDockerInfo` (re-exported by `@ethosagent/wiring`); omitted → the daemon is not probed. */
    probeDaemon?: () => Promise<{ ok: boolean; stderr: string }>;
  } = {},
): Promise<DockerSandboxReport> {
  const image = config?.execution?.docker?.image;
  // The same explicit `execution.containerized` signal the compose path and
  // the character sheet forward, so doctor agrees with where exec runs.
  const { containerized, inspectImage, probeDaemon } = opts;
  const detect: ContainerizedDetectionInput | undefined =
    config?.execution?.containerized === true
      ? { ...containerized, containerizedConfig: true }
      : containerized;
  const ids: string[] = [];
  const routed: string[] = [];
  const notRouted: string[] = [];
  const sandbox = toRoutingConfig(config?.executionSandbox);
  let missingMessage: string | undefined;
  for (const p of personalities) {
    // The compose path's route (`sandboxProviderFor`): a routed personality runs in the box.
    const route = sandboxRoutedProvider(p, sandbox);
    if (route) {
      routed.push(`${p.id} → ${route.provider ?? 'no provider set (exec refused)'}`);
      continue;
    }
    let posture: Awaited<ReturnType<typeof buildExecutionPosture>>;
    try {
      posture = await buildExecutionPosture({
        personality: p,
        substitutionVars: { ethosHome: ethosDir(), cwd: process.cwd() },
        ...(detect ? { containerized: detect } : {}),
        sshConfigured: config?.execution?.ssh?.host !== undefined,
        dockerImage: image,
        ...(sandbox ? { sandbox } : {}),
      });
    } catch {
      // A personality whose mounts cannot be derived is reported by the
      // character sheet; it costs this row, never the doctor run.
      continue;
    }
    if (posture.sandboxNotRouted) notRouted.push(posture.sandboxNotRouted.message);
    if (posture.backend !== 'docker') continue;
    ids.push(p.id);
    missingMessage ??= posture.dockerImageMissing?.message;
  }
  ids.sort();
  const imagePulled =
    image && ids.length > 0 && inspectImage ? await inspectImage(image) : undefined;
  const daemon = ids.length > 0 && probeDaemon ? await probeDaemon() : undefined;
  return {
    ...(image ? { image } : {}),
    dockerPersonalities: ids,
    ...(imagePulled ? { imagePulled } : {}),
    ...(daemon ? { daemon } : {}),
    ...(missingMessage ? { missingMessage } : {}),
    ...(routed.length > 0 ? { routed: routed.sort() } : {}),
    ...(notRouted.length > 0 ? { notRouted } : {}),
  };
}

// ---------------------------------------------------------------------------
// diagnoseRuntime — one personality, for the `diagnose` tool
// ---------------------------------------------------------------------------

export interface RuntimeDiagnosisCheck {
  id: string;
  status: 'ok' | 'warn' | 'error';
  message: string;
  remedy?: ToolRemedy;
}

export interface RuntimeExecutionContext {
  backend: ExecutionPosture['backend'];
  networkMode?: 'none' | 'bridge';
  /** The host paths the container really mounts (`backend.mountsFor`); empty when none or refused. */
  mounts: MountSpec[];
  /** Ephemeral tmpfs scratch paths inside the container (docker posture), e.g. `/tmp`. */
  scratch: string[];
  /** False on docker (and sandbox/ssh): a host program is not reachable there by design. */
  hostBinariesReachable: boolean;
  /** False on docker (the socket is a forbidden mount); null where it is not determined (host, ssh, sandbox). */
  dockerSocketReachable: boolean | null;
}

export interface RuntimeDiagnosis {
  execution: RuntimeExecutionContext;
  checks: RuntimeDiagnosisCheck[];
}

export interface DiagnoseRuntimeDeps {
  /** `ExecutionRouting.resolveTurn` — the resolution the exec tools use. */
  resolveTurn(personalityId: string): Promise<
    | {
        person?: PersonalityConfig;
        posture: ExecutionPosture;
        backend?: Pick<ExecutionBackend, 'name' | 'mountsFor'>;
        buildError?: string;
      }
    | undefined
  >;
  /** `execution.docker.image`. */
  dockerImage?: string | undefined;
  /** `probeDockerInfo` (execution-docker): `docker info` with its stderr. */
  probeDockerInfo(): Promise<{ ok: boolean; stderr: string }>;
  /** `inspectDockerImage` (execution-docker). */
  inspectImage(ref: string): Promise<ImagePresence>;
}

export async function diagnoseRuntime(
  personalityId: string,
  deps: DiagnoseRuntimeDeps,
): Promise<RuntimeDiagnosis> {
  const turn = await deps.resolveTurn(personalityId).catch(() => undefined);
  if (!turn) {
    return {
      execution: noExecution('none'),
      checks: [
        {
          id: 'execution',
          status: 'error',
          message: `No such personality "${personalityId}", so its execution cannot be resolved.`,
        },
      ],
    };
  }
  const { posture } = turn;
  const checks: RuntimeDiagnosisCheck[] = [];
  const execution: RuntimeExecutionContext = {
    backend: posture.backend,
    ...(posture.backend !== 'none' ? { networkMode: posture.networkMode } : {}),
    mounts: [],
    scratch: posture.backend === 'docker' ? [...posture.scratchPaths] : [],
    hostBinariesReachable: posture.backend === 'local',
    dockerSocketReachable: posture.backend === 'docker' ? false : null,
  };

  // Every early return below is a REFUSED or declaration-only turn: the daemon and image checks
  // would read green for commands the exec router refuses to run.
  if (turn.buildError !== undefined) {
    checks.push({
      id: 'execution',
      status: 'error',
      message: `The ${posture.backend} backend could not be built for this personality, so its commands are refused: ${turn.buildError}`,
    });
    return { execution, checks };
  }
  if (posture.backend === 'none') {
    checks.push({ id: 'execution', status: 'ok', message: describeNonDocker(posture) });
    return { execution, checks };
  }
  // The gate the exec router applies (`routerFor`, compose-tools.ts): a non-local posture with no
  // wired backend (disableDocker, dockerAbsent, sshRefused, sandboxRefused) refuses every command.
  const refusal = resolveExecRefusal(posture, turn.backend !== undefined);
  if (refusal.forbidden) {
    const why =
      refusal.message ??
      posture.dockerAbsent?.consentForbiddenReason ??
      `no ${posture.backend} backend is wired in this process`;
    checks.push({
      id: 'execution',
      status: 'error',
      message: `Command execution is refused for this personality: ${why}`,
    });
    return { execution, checks };
  }
  if (posture.backend !== 'docker') {
    checks.push({ id: 'execution', status: 'ok', message: describeNonDocker(posture) });
    return { execution, checks };
  }

  // Docker posture.
  if (turn.backend && turn.person) {
    try {
      execution.mounts = turn.backend.mountsFor(turn.person);
      checks.push({
        id: 'mounts',
        status: 'ok',
        message:
          execution.mounts.length === 0
            ? 'No host path is mounted into the container.'
            : `Mounted: ${execution.mounts.map((m) => `${m.hostPath} (${m.mode})`).join(', ')}.`,
      });
    } catch (err) {
      const remedy = remedyOf(err);
      checks.push({
        id: 'mounts',
        status: 'error',
        message: err instanceof Error ? err.message : String(err),
        ...(remedy ? { remedy } : {}),
      });
    }
  }

  const daemon = await deps.probeDockerInfo();
  if (daemon.ok) {
    checks.push({ id: 'docker-daemon', status: 'ok', message: 'The Docker daemon is reachable.' });
  } else {
    checks.push({
      id: 'docker-daemon',
      status: 'error',
      message: `The Docker daemon is not reachable${daemon.stderr ? `: ${daemon.stderr}` : '.'}`,
      remedy: new DockerUnavailableError().remedy,
    });
  }

  const image = deps.dockerImage;
  if (!image) {
    checks.push({
      id: 'image-configured',
      status: 'error',
      message: 'execution.docker.image is not set, so exec tools cannot run.',
      remedy: new MissingDockerImageError().remedy,
    });
    return { execution, checks };
  }
  if (!image.includes('@sha256:')) {
    checks.push({
      id: 'image-configured',
      status: 'error',
      message: `execution.docker.image "${image}" is not digest-pinned.`,
      remedy: new InvalidImageRefError(image).remedy,
    });
    return { execution, checks };
  }
  checks.push({ id: 'image-configured', status: 'ok', message: `Image: ${image}` });

  if (!daemon.ok) {
    checks.push({
      id: 'image-pulled',
      status: 'warn',
      message: 'Not checked: the Docker daemon is not reachable.',
    });
    return { execution, checks };
  }
  const presence = await deps.inspectImage(image);
  if (presence === 'present') {
    checks.push({
      id: 'image-pulled',
      status: 'ok',
      message: 'The image is in the local Docker cache.',
    });
  } else if (presence === 'missing') {
    checks.push({
      id: 'image-pulled',
      status: 'error',
      message: `The image is not in the local Docker cache: ${image}`,
      remedy: new DockerImageNotPulledError(image).remedy,
    });
  } else {
    checks.push({
      id: 'image-pulled',
      status: 'warn',
      message: 'Could not tell whether the image is in the local Docker cache.',
    });
  }
  return { execution, checks };
}

function noExecution(backend: ExecutionPosture['backend']): RuntimeExecutionContext {
  return {
    backend,
    mounts: [],
    scratch: [],
    hostBinariesReachable: false,
    dockerSocketReachable: null,
  };
}

function describeNonDocker(p: ExecutionPosture): string {
  switch (p.backend) {
    case 'ssh':
      return `Commands run over ssh${p.sshTarget ? ` on ${p.sshTarget}` : ''}.`;
    case 'sandbox':
      return 'Commands run in a cloud sandbox workspace.';
    case 'local':
      return 'Commands run on the host that runs Ethos.';
    default:
      return 'This personality has no execution backend.';
  }
}

// ---------------------------------------------------------------------------
// runtimePreflight — every personality, for `ethos serve` startup (plan §4.9)
// ---------------------------------------------------------------------------

export interface PreflightFinding {
  personalityId: string;
  check: RuntimeDiagnosisCheck;
}

/** Personalities diagnosed at once; the docker probes are memoised below. */
const PREFLIGHT_CONCURRENCY = 4;

/**
 * `diagnoseRuntime` over `personalityIds`, keeping only the `warn` / `error` checks. It never
 * throws: a personality whose diagnosis throws, or whose probe throws (Docker absent), becomes an
 * `error` finding for it (pinned by __tests__/runtime-preflight.test.ts, "never throws").
 *
 * What it resolves: for each id, `diagnoseRuntime` calls `deps.resolveTurn`, the exec routing's own
 * resolution, which builds that personality's execution backend (docker: the backend and its
 * mounts; ssh/sandbox: their backends too). The caller therefore passes only the ids it wants
 * resolved; `ethos serve` passes the docker-posture ones (serve-preflight.ts). It pulls and fixes
 * nothing because `DiagnoseRuntimeDeps` carries no such capability (D8); `docker info` and
 * `docker image inspect` are its only spawns. They answer the same for every personality, so each
 * runs at most once per call (runtime-preflight.test.ts, "probes docker once"), and each carries
 * its own 10 s timeout (execution-docker), which bounds the run.
 */
export async function runtimePreflight(
  personalityIds: readonly string[],
  deps: DiagnoseRuntimeDeps,
): Promise<PreflightFinding[]> {
  let info: ReturnType<DiagnoseRuntimeDeps['probeDockerInfo']> | undefined;
  const images = new Map<string, Promise<ImagePresence>>();
  const shared: DiagnoseRuntimeDeps = {
    ...deps,
    probeDockerInfo: () => {
      info ??= deps.probeDockerInfo();
      return info;
    },
    inspectImage: (ref) => {
      let p = images.get(ref);
      if (!p) {
        p = deps.inspectImage(ref);
        images.set(ref, p);
      }
      return p;
    },
  };
  const results: PreflightFinding[][] = new Array(personalityIds.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < personalityIds.length) {
      const i = next++;
      const personalityId = personalityIds[i] as string;
      try {
        const { checks } = await diagnoseRuntime(personalityId, shared);
        results[i] = checks
          .filter((c) => c.status !== 'ok')
          .map((check) => ({ personalityId, check }));
      } catch (err) {
        results[i] = [
          {
            personalityId,
            check: {
              id: 'preflight',
              status: 'error',
              message: `The runtime check failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          },
        ];
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(PREFLIGHT_CONCURRENCY, personalityIds.length) }, worker),
  );
  return results.flat();
}
