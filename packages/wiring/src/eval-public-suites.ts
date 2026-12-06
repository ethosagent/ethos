// Public eval suites (plan 02b D4, D6, D9): a pinned external dataset the operator imports with
// `ethos eval import <suite>`. This module is the one place that knows which ids are public,
// whether one is imported, how it resolves to tasks, what must hold before a run may start
// (`publicSuitePreflight`) and how an attempt's workspace is seeded from the instance image.
// A public id is reserved: `suiteRootOf` never returns a directory for it (pinned by
// `__tests__/eval-public-suites.test.ts`, 'a user dir named like a public suite is reserved').

import { join } from 'node:path';
import { type EthosConfig, resolveEvalSuite } from '@ethosagent/config';
import {
  extractSwebenchWorkspaceFromImage,
  type LoadedTask,
  type PublicDatasetDescriptor,
  type PublicSuiteAdapter,
  SWEBENCH_VERIFIED,
  type SwebenchWorkspaceDocker,
  swebenchVerifiedAdapter,
} from '@ethosagent/eval-harness';
import type { DockerSandbox } from '@ethosagent/sandbox-docker';
import { EthosError, type Storage } from '@ethosagent/types';
import { z } from 'zod';
import { DOCKER_SOCKET } from './eval-public-grader';
import { assertHarnessImagePublished, SWEBENCH_HARNESS_IMAGE } from './eval-public-import';
import { EVAL_DOCKER_UNAVAILABLE, type ResolvedSuite } from './eval-run';

export interface PublicSuiteEntry {
  descriptor: PublicDatasetDescriptor;
  adapter: PublicSuiteAdapter;
}

/** Public suites by id. A new dataset is one more entry (plan 02b D1). */
export const PUBLIC_SUITES: Readonly<Record<string, PublicSuiteEntry>> = {
  [SWEBENCH_VERIFIED.suiteId]: { descriptor: SWEBENCH_VERIFIED, adapter: swebenchVerifiedAdapter },
};

export function isPublicSuiteId(suiteId: string): boolean {
  return Object.hasOwn(PUBLIC_SUITES, suiteId);
}

/** Where `importPublicSuite` wrote the suite (`eval-public-import.ts`, one writer). */
function cacheDirOf(dataDir: string, entry: PublicSuiteEntry): string {
  return join(dataDir, 'evals', 'cache', entry.descriptor.suiteId, entry.descriptor.revision);
}

/** The imported `harness-dataset.json` the batch grader hands the harness (plan 02b D9). */
export function harnessDatasetPathOf(dataDir: string, suiteId: string): string {
  const entry = PUBLIC_SUITES[suiteId];
  if (entry === undefined) throw new Error(`${suiteId} is not a public suite`);
  return join(cacheDirOf(dataDir, entry), entry.descriptor.harnessDatasetName);
}

/** The slice of `import.json` this module reads; the rest is the importer's record. */
const ImportMetaSchema = z.object({
  imported: z.number().int().min(0),
  revision: z.string().min(1),
  importedAt: z.string().min(1),
});

export interface PublicSuiteStatus {
  imported: boolean;
  revision: string;
  instances: number;
  importedAt: string | null;
}

export type PublicSuiteEnv = { storage: Storage; dataDir: string };

/**
 * Imported = `import.json` parses and `dataset.json` exists. `import.json` is written last by
 * `importPublicSuite`, so a half-written import reads as not imported.
 */
export async function publicSuiteStatus(
  env: PublicSuiteEnv,
  suiteId: string,
): Promise<PublicSuiteStatus> {
  const entry = PUBLIC_SUITES[suiteId];
  if (entry === undefined) throw new Error(`${suiteId} is not a public suite`);
  const none: PublicSuiteStatus = {
    imported: false,
    revision: entry.descriptor.revision,
    instances: 0,
    importedAt: null,
  };
  const dir = cacheDirOf(env.dataDir, entry);
  const raw = await env.storage.read(join(dir, 'import.json'));
  if (raw === null || !(await env.storage.exists(join(dir, 'dataset.json')))) return none;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return none;
  }
  const meta = ImportMetaSchema.safeParse(json);
  if (!meta.success) return none;
  return {
    imported: true,
    revision: meta.data.revision,
    instances: meta.data.imported,
    importedAt: meta.data.importedAt,
  };
}

function importAction(suiteId: string): string {
  return `ethos eval import ${suiteId}`;
}

/** The text a listing shows for a public suite that has not been imported. */
export function notImportedMessage(suiteId: string): string {
  return `suite ${suiteId} is not imported; run: ${importAction(suiteId)}`;
}

/** Load an imported public suite through its adapter; every task is held-out. */
export async function resolvePublicSuite(
  env: PublicSuiteEnv,
  suiteId: string,
  split: 'train' | 'heldout' | 'all',
): Promise<ResolvedSuite> {
  const entry = PUBLIC_SUITES[suiteId];
  if (entry === undefined) throw new Error(`${suiteId} is not a public suite`);
  if (!(await publicSuiteStatus(env, suiteId)).imported) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: `suite ${suiteId} is not imported`,
      action: importAction(suiteId),
    });
  }
  const bank = await entry.adapter.materialize(env.storage, cacheDirOf(env.dataDir, entry), {});
  const first = bank.errors[0];
  const loaded = bank.suites[0];
  if (first !== undefined || loaded === undefined) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: `suite "${suiteId}" does not load: ${first ? `${first.file} ${first.path}: ${first.message}` : 'no manifest'}`,
      action: `Re-import it with: ${importAction(suiteId)}`,
    });
  }
  return {
    id: suiteId,
    manifest: loaded.manifest,
    tasks: loaded.tasks.filter((t) => split === 'all' || t.split === split),
  };
}

/** The `details.refusal` marker every `publicSuitePreflight` refusal carries. */
const PUBLIC_PREFLIGHT_REFUSAL = 'public-preflight';

/** An `INVALID_INPUT` marked as a public-suite pre-flight refusal (`isPublicPreflightRefusal`). */
export function publicPreflightRefusal(cause: string, action: string): EthosError {
  return new EthosError({
    code: 'INVALID_INPUT',
    cause,
    action,
    details: { refusal: PUBLIC_PREFLIGHT_REFUSAL },
  });
}

/**
 * Whether `err` is a `publicSuitePreflight` refusal, not some other `INVALID_INPUT`; the
 * monthly cron delivers only these as a notice (`eval-cron.ts`). Pinned by
 * `eval-public-preflight.test.ts` ('refuses %s, marked as a pre-flight refusal').
 */
export function isPublicPreflightRefusal(err: unknown): err is EthosError {
  if (!(err instanceof EthosError) || err.code !== 'INVALID_INPUT') return false;
  const details = z.object({ refusal: z.literal(PUBLIC_PREFLIGHT_REFUSAL) }).safeParse(err.details);
  return details.success;
}

export interface PublicPreflightInput {
  config: Pick<EthosConfig, 'evalSuite'>;
  suiteIds: readonly string[];
  /** Resolved lazily so every refusal that needs no Docker never probes it. */
  sandbox: () => Promise<Pick<DockerSandbox, 'isAvailable' | 'contextEndpoint'>>;
  /** The host's `DOCKER_HOST`; injected so tests need no environment. */
  dockerHost: string | undefined;
  /** Default: `SWEBENCH_HARNESS_IMAGE`. */
  harnessImage?: string;
  /** The host's `process.platform`; injected so tests run alike on every OS. */
  platform: NodeJS.Platform;
}

/**
 * The refusals a public run needs before it starts, in one place (plan 02b D9): the Docker
 * socket opt-in, a published harness image (`assertHarnessImagePublished`, the same predicate the
 * import uses), a reachable Docker, a default `DOCKER_HOST` and, with `DOCKER_HOST` unset, an
 * active `docker context` on a local unix socket. `runEvalSuiteWith` calls it before `onStart`,
 * so CLI, cron and web refuse alike with no store row. Every refusal is marked
 * (`publicPreflightRefusal`). Pinned by `__tests__/eval-public-preflight.test.ts`.
 */
export async function publicSuitePreflight(input: PublicPreflightInput): Promise<void> {
  if (!input.suiteIds.some(isPublicSuiteId)) return;
  try {
    await preflightChecks(input);
  } catch (err) {
    if (err instanceof EthosError && err.code === 'INVALID_INPUT') {
      throw publicPreflightRefusal(err.cause, err.action);
    }
    throw err;
  }
}

async function preflightChecks(input: PublicPreflightInput): Promise<void> {
  if (!resolveEvalSuite(input.config).public.swebenchVerified.allowDockerSocket) {
    throw publicPreflightRefusal(
      'SWE-bench grading mounts the Docker socket, which is root on this host; set evalSuite.public.swebenchVerified.allowDockerSocket: true to allow it',
      'Set evalSuite.public.swebenchVerified.allowDockerSocket: true in config.yaml.',
    );
  }
  assertHarnessImagePublished(input.harnessImage ?? SWEBENCH_HARNESS_IMAGE);
  // Limitation: Linux grading is not supported yet. `DockerSandbox.run` always passes
  // `--cap-drop ALL` and has no `--user`, so the harness runs as root without
  // CAP_DAC_OVERRIDE and cannot write the host-user-owned grading dir; every attempt would
  // come back infra after the agent budget is spent. Refused here, before any spend; pinned by
  // `__tests__/eval-public-preflight.test.ts` ('refuses Linux'). Follow-up: a `user` option
  // in sandbox-docker so the harness runs as the host uid.
  if (input.platform === 'linux') {
    throw publicPreflightRefusal(
      'SWE-bench grading is not supported on Linux yet: the harness container runs as root with no capabilities (--cap-drop ALL) and cannot write the grading dir owned by your user',
      'Run public suites on macOS (Docker Desktop) for now; Linux needs the planned sandbox-docker user option (follow-up to plan 02b).',
    );
  }
  const sandbox = await input.sandbox();
  if (!sandbox.isAvailable()) {
    throw publicPreflightRefusal(EVAL_DOCKER_UNAVAILABLE.cause, EVAL_DOCKER_UNAVAILABLE.action);
  }
  // The one `DOCKER_HOST` value the grading socket mount is valid for (plan 02b O8a). Built
  // here, not at module load: `DOCKER_SOCKET`'s module imports this one through eval-run.
  const defaultHost = `unix://${DOCKER_SOCKET}`;
  const host = input.dockerHost?.trim();
  if (host !== undefined && host !== '' && host !== defaultHost) {
    throw publicPreflightRefusal(
      `DOCKER_HOST is ${host}; SWE-bench grading mounts ${DOCKER_SOCKET}, so it supports only the default local socket (not rootless, colima or a remote Docker)`,
      `Unset DOCKER_HOST, or set it to ${defaultHost}, then start the run again.`,
    );
  }
  // DOCKER_HOST overrides the docker context, so the context matters only when it is unset.
  if (host === undefined || host === '') await assertLocalDockerContext(sandbox);
}

/** Refuse an active `docker context` whose endpoint is not a local unix socket (tcp, ssh, …). */
async function assertLocalDockerContext(
  sandbox: Pick<DockerSandbox, 'contextEndpoint'>,
): Promise<void> {
  const inspected = await sandbox.contextEndpoint();
  if (inspected.exitCode !== 0) {
    throw publicPreflightRefusal(
      `cannot read the active docker context (docker context inspect exited ${inspected.exitCode}): ${inspected.stderr.trim().slice(-300)}`,
      'Check `docker context ls`, switch to a local context with `docker context use default`, then start the run again.',
    );
  }
  const endpoint = inspected.stdout.trim();
  if (!endpoint.startsWith('unix://')) {
    throw publicPreflightRefusal(
      `the active docker context endpoint is ${endpoint || '(empty)'}, not a local unix socket; SWE-bench grading mounts ${DOCKER_SOCKET} into the harness, which only a local daemon serves`,
      'Switch to a local context with `docker context use default`, then start the run again.',
    );
  }
}

const DIGEST_PINNED = /^[^@\s]+@sha256:[0-9a-f]{64}$/;

function containerNameOf(attemptId: string): string {
  return `ethos-eval-${attemptId.replace(/[^A-Za-z0-9_.-]/g, '-')}`.slice(0, 120);
}

/**
 * Seed an attempt's workspace from the task's instance image (plan 02b D6): `docker create` +
 * `docker cp`, the container always removed by `extractSwebenchWorkspaceFromImage`. The image
 * must be digest-pinned (asserted here, and again by `DockerSandbox.createContainer`).
 * A non-zero exit or a copy with no `.git` throws, which `SuiteRunner` records as infra
 * (`setup failed`), pinned by `eval-public-suites.test.ts`.
 */
export async function extractPublicWorkspace(input: {
  docker: SwebenchWorkspaceDocker;
  storage: Storage;
  task: LoadedTask;
  workspaceDir: string;
  /** The run dir; the sandbox refuses a copy into anything outside it. */
  allowedRoot: string;
  attemptId: string;
}): Promise<void> {
  const image = input.task.manifest.env.image;
  if (!DIGEST_PINNED.test(image)) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: `task ${input.task.manifest.id} has image ${image}, which is not digest-pinned`,
      action: 'Re-import the suite so its instance images are pinned.',
    });
  }
  await input.storage.mkdir(input.workspaceDir);
  const r = await extractSwebenchWorkspaceFromImage({
    docker: input.docker,
    image,
    containerName: containerNameOf(input.attemptId),
    workspaceDir: input.workspaceDir,
    allowedRoot: input.allowedRoot,
  });
  if (r.createExitCode !== 0 || r.cpExitCode !== 0) {
    throw new Error(
      `workspace extraction from ${image} failed (create exit ${r.createExitCode}, cp exit ${r.cpExitCode})`,
    );
  }
  if (!(await input.storage.exists(join(input.workspaceDir, '.git')))) {
    throw new Error(`workspace extracted from ${image} has no .git`);
  }
}
