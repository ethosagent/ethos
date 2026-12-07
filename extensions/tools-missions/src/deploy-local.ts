import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { checkRawCompose, checkResolvedCompose } from './compose-check';
import { normalizeComposePath } from './compose-path';

/**
 * The `local` deploy target (plan Task 3.2b, review fix R1): bring a compose stack up on the
 * daemon, and restore the image ids it replaced.
 *
 * How a stack is brought up (`vetCompose`, then `upLocal` / `restoreLocal`):
 * 1. `docker compose -p <project> --env-file /dev/null --project-directory <root> -f <file> config
 *    [--no-env-resolution] --format json` resolves the agent's file, through `composeConfigExec`,
 *    INSIDE the box. `<project>` is `projectNameOf(mission, port, compose)`, fixed, never read from
 *    the file, `.env` or the environment. `--no-env-resolution` is tried first, so an `env_file` stays
 *    a key the allowlist refuses; a CLI that answers `unknown flag` is asked again without it.
 * 2. `checkResolvedCompose` (compose-check.ts) judges the resolved JSON against an allowlist: NO bind
 *    mount (`up` runs on the host daemon, which reads a bind source as a HOST path; only named
 *    volumes), `cap_drop: [ALL]`, `no-new-privileges`, a `pids_limit` and a `mem_limit` injected into
 *    every service, and, unless the mission box is known to have egress (`DeployWorkspace.egressBlocked`),
 *    an `internal: true` default network (`deploy_egress_exceeds_box`). Pinned by
 *    compose-check-hardening.test.ts and deploy-local-hardening.test.ts. Known cost: an app that needs
 *    a capability, a bind mount, more than the limits or an outbound connection fails the deploy; an
 *    `internal` network also means the container's published port is not reachable from the host.
 * 3. The checked JSON is kept in memory (`Checked.config`) and handed to `up`, `ps` and `down` on
 *    STDIN (`-f -`), through `dockerHostExec`. No later command names the agent's file.
 *
 * The two ports (the binding contract; production binds them for a `docker` sandbox provider,
 * `bindLocalDeployPorts` in packages/wiring/src/mission-docker-host.ts):
 * - `composeConfigExec` runs `docker compose ... config` INSIDE the sandbox with NO daemon access:
 *   `config` needs none. It reads what the agent can already read and nothing more.
 * - `dockerHostExec` runs `up`, `ps`, `down`, `inspect`, `image inspect` and `tag` OUTSIDE the box
 *   with a trusted CLI, a pinned read-only `DOCKER_CONFIG` and a fixed environment. The box never
 *   holds the daemon socket, so the agent cannot reach the daemon.
 * Both bindings: `opts.env` is `{}` and the binding adds NOTHING to the process environment except
 * a fixed `PATH`: no agent-controlled `HOME` or `DOCKER_CONFIG` on the host side, no `COMPOSE_*`, no
 * secret. `opts.stdin` is delivered to the process (only `dockerHostExec` calls are given one).
 * Pinned by deploy-local-ports.test.ts, "`config` goes to the box, every other subcommand to the host".
 *
 * Guarantees and their enforcers:
 * - "`up`, `ps` and `down` read the checked bytes and no others": `composeArgs` builds every argv
 *   with `-f -`, `--env-file /dev/null` and the fixed `-p`, and `onHost` passes `Checked.config` as
 *   stdin; the compose file, `.env` and `env_file` on disk are read once, by `config`, and what
 *   `config` printed is what was checked. Pinned by deploy-local.test.ts, "a file swapped after the
 *   check never reaches `up`".
 * - "Another stack is never touched": the project name is fixed per mission and target, a raw
 *   top-level `name:` is refused, and a resolved `name` other than the fixed one is refused
 *   (`compose_project_mismatch`). Pinned by "the project is fixed" and compose-check.test.ts.
 * - "Argv only": every call is `exec(argv, { cwd, workspaceKey, missionId, env, stdin })`; no word is
 *   built from model text except the compose path, which `normalizeComposePath` limits to
 *   `[A-Za-z0-9._/-]` with no leading dash. Pinned by "runs `docker compose`".
 * - "The previous images are recorded before `up`": `previousImages` reads `ps -a -q` of the fixed
 *   project and `docker inspect`, and refuses a container whose `com.docker.compose.project` label
 *   is not that project. A read that fails refuses the deploy (`previous_images_unreadable`).
 * - "A rollback restores what was recorded and nothing else": the recipe holds this deploy's checked
 *   `images` and `config` and the PREVIOUS deploy's checked `config` (`previousConfig`, at most 64
 *   KiB, else `compose_too_large_for_recipe`). `restoreLocal` checks the CURRENT file again, then
 *   checks `previousConfig` the same way, re-tags a recorded image id only onto the reference that
 *   previous config names for that service, and runs `up -f -` with it, so a deploy that changed an
 *   image tag is rolled back to the old tag. It records what each tag pointed at first and puts
 *   those tags back when a tag or the `up` fails. A `repo@sha256:` reference cannot be tagged and is
 *   reported in `notRestorable`. Pinned by deploy-local-recipe.test.ts, "deploy app:1 then app:2;
 *   rolling back deploy 2 restores app:1", and deploy-local.test.ts "restores the prior tags when
 *   `up` fails".
 * - "A refused or pre-effect restore changes nothing and says so": every failure before the first
 *   `tag`, `up` or `down` carries `attempted: false`, which the ledger reads as "the deploy row stays
 *   `done`" (action-ledger.ts `undo`). Pinned by mission-deploy-undo.test.ts.
 * - "Undo of a first deploy": `down` with no `-v` and no `--remove-orphans`: named and anonymous
 *   volumes are kept, and so is any container of the project the checked config no longer names.
 * Limitations:
 * - No path in a mission box is unwritable by the agent (one uid, see mission-workspace.ts), which
 *   is why the checked config is never written to disk. The host binding must deliver `stdin` to
 *   the docker process.
 * - `config` inlines `env_file` and `${VAR}` values when the CLI has no `--no-env-resolution` (2.29
 *   has none; the flag is detected by trying it, not by version). That is safe only because `config`
 *   runs in the box, where it can read nothing the agent cannot; a host-side `config` would leak
 *   host files and variables into the container. `${VAR}` is still interpolated from the box's env.
 * - `up` runs with `--no-build --pull never`: the local target deploys images that are already in
 *   the daemon. `build` is refused by the allowlist.
 * - `docker tag` moves a tag in the daemon's one image store; another stack on the same daemon that
 *   runs the same reference picks the old image up on its next recreate. A tag that pointed at
 *   nothing before a failed rollback is left on the old image (removing it could delete the image).
 * - `-f -`, `--env-file /dev/null`, `--no-build --pull never` and `$$` in `config` output are docker
 *   compose behaviour (checked by hand against v2.29); the fake exec pins the argv and stdin only.
 *   compose-check.test.ts runs the real `config` when `ETHOS_TEST_DOCKER=1`.
 * - A rollback restores image ids, not volumes or data.
 */

export interface DockerExecResult {
  code: number;
  stdout: string;
  stderr: string;
}
export interface DockerExecOptions {
  /** The workspace root. */
  cwd: string;
  /** The sandbox workspace key (`goal:<id>`). */
  workspaceKey: string;
  missionId: string;
  /** Always `{}`: the binding adds nothing to the environment but a fixed `PATH` (see the header). */
  env: Readonly<Record<string, string>>;
  /** Bytes for the process's stdin (the checked compose config for `-f -`); host calls only. */
  stdin?: string;
}
type DockerRun = (args: readonly string[], opts: DockerExecOptions) => Promise<DockerExecResult>;
/**
 * Runs `docker compose ... config` INSIDE the sandbox, no daemon access. Never throws for a non-zero
 * exit: it returns the code. Tests bind a fake; production has no binding yet.
 */
export type ComposeConfigExec = DockerRun;
/**
 * Runs `docker <args>` for `up`, `ps`, `down`, `inspect`, `image inspect` and `tag` OUTSIDE the box:
 * trusted CLI, pinned read-only `DOCKER_CONFIG`, fixed env. Never throws for a non-zero exit.
 */
export type DockerHostExec = DockerRun;

/** Where a mission's workspace is: its root in the box and its sandbox key. */
export interface DeployWorkspace {
  root: string;
  key: string;
  /**
   * `false` only when the mission's box is known to have egress. Absent or `true`: the stack's default
   * network must be `internal: true` (`deploy_egress_exceeds_box`, compose-check.ts), so a deploy
   * never has more egress than the box it was written in.
   */
  egressBlocked?: boolean;
}

export interface ImageRef {
  service: string;
  /** The image reference compose created the container from (`app:1`). */
  ref: string;
  /** The image id the container ran (`sha256:...`). */
  id: string;
}

export interface LocalRecipe {
  kind: 'local';
  compose: string;
  port: number;
  previousArtifactId: string | null;
  previousImages: ImageRef[];
  /** This deploy's checked service -> image reference. */
  images: Record<string, string>;
  /** This deploy's checked config JSON: the next deploy's `previousConfig`. */
  config: string;
  /** The previous live deploy's checked config JSON; `null` when there is none on record. */
  previousConfig: string | null;
}

export const INSPECT_FORMAT =
  '{{index .Config.Labels "com.docker.compose.project"}}\t{{index .Config.Labels "com.docker.compose.service"}}\t{{.Config.Image}}\t{{.Image}}';
/** A checked config kept in a ledger recipe may not exceed this; a bigger stack is refused. */
export const MAX_RECIPE_CONFIG_BYTES = 64 * 1024;
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const IMAGE_REF = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,254}$/;
const SERVICE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CONTAINER_ID = /^[0-9a-f]{12,64}$/;
const MAX_RESOLVED_BYTES = 1024 * 1024;
const CLEAN_ENV: Readonly<Record<string, string>> = Object.freeze({});
const NO_ENV_RESOLUTION = '--no-env-resolution';

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/**
 * The compose project of one mission and one local target: `ethos-m-<mission>-<8 hex of the
 * target>`. A mission id that is not a plain lower-case name is hashed (`ethos-mh-...`), so two ids
 * never share a project. Each target gets its own project, so one target's `up`, `ps`, `down` and
 * rollback cannot touch another's containers.
 */
export function projectNameOf(missionId: string, port: number, compose: string): string {
  const tail = sha256(`${port}:${compose}`).slice(0, 8);
  return /^[a-z0-9][a-z0-9_-]{0,39}$/.test(missionId)
    ? `ethos-m-${missionId}-${tail}`
    : `ethos-mh-${sha256(missionId).slice(0, 16)}-${tail}`;
}

export interface LocalEnv {
  /** `config`, in the box. */
  composeConfigExec: ComposeConfigExec;
  /** Everything that talks to the daemon, outside the box. */
  dockerHostExec: DockerHostExec;
  /** The text of a file in the box, or `null` when it cannot be read. */
  readFile(path: string, ws: DeployWorkspace): Promise<string | null>;
  /** The path with every symlink resolved, in the box; `null` when it does not exist. */
  realpath(path: string, ws: DeployWorkspace): Promise<string | null>;
  ws: DeployWorkspace;
  missionId: string;
}

/** A compose stack that passed the check: the bytes `up`, `ps` and `down` are given, and no others. */
export interface Checked {
  project: string;
  /** The resolved, checked config as JSON; goes to docker on stdin. */
  config: string;
  sha256: string;
  /** service -> image reference, from the checked config. */
  images: Record<string, string>;
}
export type Vetted = { ok: true; checked: Checked } | { ok: false; error: string };

async function call(
  exec: DockerRun,
  e: LocalEnv,
  args: readonly string[],
  stdin?: string,
): Promise<DockerExecResult> {
  try {
    return await exec(args, {
      cwd: e.ws.root,
      workspaceKey: e.ws.key,
      missionId: e.missionId,
      env: CLEAN_ENV,
      ...(stdin !== undefined ? { stdin } : {}),
    });
  } catch {
    return { code: 126, stdout: '', stderr: 'docker_unavailable' };
  }
}
/** `compose ... config`: the one command that runs in the box. */
const inBox = (e: LocalEnv, args: readonly string[]): Promise<DockerExecResult> =>
  call(e.composeConfigExec, e, args);
/** Every other docker command: on the host. */
const onHost = (e: LocalEnv, args: readonly string[], stdin?: string): Promise<DockerExecResult> =>
  call(e.dockerHostExec, e, args, stdin);

/** `compose` with the fixed project, no env file, and one config source (`-` is stdin). */
const composeArgs = (project: string, root: string, file: string, ...sub: string[]): string[] => [
  'compose',
  '-p',
  project,
  '--env-file',
  '/dev/null',
  '--project-directory',
  root,
  '-f',
  file,
  ...sub,
];
const onChecked = (e: LocalEnv, c: Checked, ...sub: string[]): Promise<DockerExecResult> =>
  onHost(e, composeArgs(c.project, e.ws.root, '-', ...sub), c.config);

const refused = (rule: string): Vetted => ({ ok: false, error: `compose_refused: ${rule}` });

/**
 * `config --format json` in the box. Tries `--no-env-resolution` first (an `env_file` then stays a key
 * the allowlist refuses); only an `unknown flag` answer falls back to the plain call.
 */
async function configJson(e: LocalEnv, base: string[]): Promise<DockerExecResult> {
  const first = await inBox(e, [...base, NO_ENV_RESOLUTION, '--format', 'json']);
  if (first.code === 0 || !/unknown flag/i.test(first.stderr)) return first;
  return inBox(e, [...base, '--format', 'json']);
}

/** Judges one resolved document: the allowlist (no bind, hardening injected, egress no wider than the box). */
async function checkDoc(e: LocalEnv, doc: unknown, project: string, port: number): Promise<Vetted> {
  // `up` runs on the HOST daemon, which reads a bind source as a host path: no bind at all.
  const verdict = checkResolvedCompose(doc, {
    project,
    port,
    root: e.ws.root,
    allowBind: false,
    egressBlocked: e.ws.egressBlocked !== false,
  });
  if (!verdict.ok) return refused(verdict.rule);
  // Unreachable while `allowBind: false` holds; kept so a change to that option cannot let a bind through.
  if (verdict.binds.length > 0) return refused('bind_mount_not_allowed');
  const config = JSON.stringify(verdict.doc); // the hardened copy: what `up` reads
  return { ok: true, checked: { project, config, sha256: sha256(config), images: verdict.images } };
}

/** Resolves the compose file in the box and checks the result (see the header). */
export async function vetCompose(e: LocalEnv, compose: string, port: number): Promise<Vetted> {
  const abs = posix.join(e.ws.root, compose);
  let text: string | null = null;
  try {
    text = await e.readFile(abs, e.ws);
  } catch {
    text = null;
  }
  if (text === null) return { ok: false, error: 'compose_unreadable' };
  const raw = checkRawCompose(text);
  if (!raw.ok) return refused(raw.rule);

  const project = projectNameOf(e.missionId, port, compose);
  const out = await configJson(e, composeArgs(project, e.ws.root, abs, 'config'));
  // A fixed text: compose's message quotes the agent's file.
  if (out.code !== 0) return { ok: false, error: 'compose_config_failed' };
  if (out.stdout.length > MAX_RESOLVED_BYTES) return refused('compose_too_large');
  let doc: unknown;
  try {
    doc = JSON.parse(out.stdout);
  } catch {
    return { ok: false, error: 'compose_config_failed' };
  }
  return checkDoc(e, doc, project, port);
}

/** A checked config the ledger kept (`previousConfig`), judged again as if freshly resolved. */
async function vetStored(
  e: LocalEnv,
  text: string,
  project: string,
  port: number,
): Promise<Vetted> {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { ok: false, error: 'previous_config_invalid' };
  }
  return checkDoc(e, doc, project, port);
}

/** The project's containers' image ids and references, or `null` when docker cannot say. */
export async function previousImages(e: LocalEnv, c: Checked): Promise<ImageRef[] | null> {
  const ps = await onChecked(e, c, 'ps', '-a', '-q');
  if (ps.code !== 0) return null;
  const ids = ps.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
  if (ids.length === 0) return [];
  if (!ids.every((id) => CONTAINER_ID.test(id))) return null;
  const inspect = await onHost(e, ['inspect', '--format', INSPECT_FORMAT, ...ids]);
  if (inspect.code !== 0) return null;
  const out: ImageRef[] = [];
  for (const line of inspect.stdout.split('\n')) {
    if (line.trim() === '') continue;
    const [project = '', service = '', ref = '', id = ''] = line.trim().split('\t');
    if (project !== c.project) return null;
    if (!SERVICE.test(service) || !IMAGE_REF.test(ref) || !IMAGE_ID.test(id)) return null;
    out.push({ service, ref, id });
  }
  return out.sort((a, b) => a.service.localeCompare(b.service));
}

/** A stable id for the set of images a deploy replaced, or `null` for a first deploy. */
export function artifactIdOf(images: readonly ImageRef[]): string | null {
  if (images.length === 0) return null;
  const text = images.map((i) => `${i.service}=${i.id}`).join('\n');
  return `local:${sha256(text)}`;
}

const storedConfig = (v: unknown): string | null | undefined =>
  v === undefined || v === null
    ? null
    : typeof v === 'string' && Buffer.byteLength(v) <= MAX_RECIPE_CONFIG_BYTES
      ? v
      : undefined;

/** The recipe as the store returned it, or `null` when it is not a well-formed local recipe. */
export function parseLocalRecipe(raw: unknown): LocalRecipe | null {
  if (raw === null || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const compose = normalizeComposePath(r.compose);
  const images = r.previousImages;
  const config = storedConfig(r.config);
  const previousConfig = storedConfig(r.previousConfig);
  if (
    r.kind !== 'local' ||
    compose === null ||
    compose !== r.compose ||
    typeof r.port !== 'number' ||
    !Number.isInteger(r.port) ||
    r.port < 1 ||
    r.port > 65535 ||
    !Array.isArray(images) ||
    config === undefined ||
    previousConfig === undefined
  ) {
    return null;
  }
  const previous: ImageRef[] = [];
  for (const i of images) {
    const x = i !== null && typeof i === 'object' ? (i as Record<string, unknown>) : {};
    if (
      typeof x.service !== 'string' ||
      typeof x.ref !== 'string' ||
      typeof x.id !== 'string' ||
      !SERVICE.test(x.service) ||
      !IMAGE_REF.test(x.ref) ||
      !IMAGE_ID.test(x.id)
    ) {
      return null;
    }
    previous.push({ service: x.service, ref: x.ref, id: x.id });
  }
  const checkedImages: Record<string, string> = {};
  const given = r.images !== null && typeof r.images === 'object' ? r.images : {};
  for (const [service, ref] of Object.entries(given)) {
    if (typeof ref !== 'string' || !SERVICE.test(service) || !IMAGE_REF.test(ref)) return null;
    checkedImages[service] = ref;
  }
  return {
    kind: 'local',
    compose,
    port: r.port,
    previousArtifactId: typeof r.previousArtifactId === 'string' ? r.previousArtifactId : null,
    previousImages: previous,
    images: checkedImages,
    config: config ?? '',
    previousConfig,
  };
}

/** `attempted: false`: nothing that changes the daemon ran (the ledger leaves the deploy `done`). */
export type StepResult =
  | { ok: true; result?: unknown }
  | { ok: false; error: string; attempted?: false };

const failed = (what: string, r: DockerExecResult, note = ''): StepResult => ({
  ok: false,
  error: `docker_${what}_failed: ${r.stderr.trim().slice(0, 300)}${note}`,
});
const notAttempted = (error: string): StepResult => ({ ok: false, error, attempted: false });

const UP = ['up', '-d', '--no-build', '--pull', 'never'] as const;

/** `docker compose up -d` from the checked config. */
export async function upLocal(e: LocalEnv, c: Checked): Promise<StepResult> {
  const r = await onChecked(e, c, ...UP);
  return r.code === 0
    ? { ok: true, result: { project: c.project, configSha256: c.sha256 } }
    : failed('up', r);
}

interface Retag {
  ref: string;
  id: string;
  /** What `ref` pointed at before; `null` when it pointed at nothing. */
  prior: string | null;
}

/** Puts back the tags a failed restore moved; returns a note for the error text. */
async function putBack(e: LocalEnv, moved: readonly Retag[]): Promise<string> {
  const left: string[] = [];
  for (const m of [...moved].reverse()) {
    if (m.prior === null) left.push(m.ref);
    else if ((await onHost(e, ['tag', m.prior, m.ref])).code !== 0) left.push(m.ref);
  }
  if (moved.length === 0) return '';
  return left.length === 0
    ? '; prior tags restored'
    : `; prior tags NOT restored: ${left.join(', ')}`;
}

/**
 * Brings the recorded images back (see the header): the compose file is resolved and checked again,
 * and so is the previous deploy's recorded config, which is what `up` then runs.
 */
export async function restoreLocal(e: LocalEnv, recipe: LocalRecipe): Promise<StepResult> {
  const vet = await vetCompose(e, recipe.compose, recipe.port);
  if (!vet.ok) return notAttempted(vet.error);
  let c = vet.checked;
  if (recipe.previousImages.length > 0 && recipe.previousConfig !== null) {
    const prev = await vetStored(e, recipe.previousConfig, c.project, recipe.port);
    if (!prev.ok) return notAttempted(prev.error);
    c = prev.checked;
  }
  if (recipe.previousImages.length === 0) {
    const down = await onChecked(e, c, 'down');
    return down.code === 0
      ? { ok: true, result: { stackDown: recipe.compose } }
      : failed('down', down);
  }
  const plan: Retag[] = [];
  const notRestorable: string[] = [];
  for (const img of recipe.previousImages) {
    // A digest reference cannot be re-tagged; a reference the checked config does not run for
    // that service is not this stack's to move.
    if (img.ref.includes('@') || c.images[img.service] !== img.ref) {
      notRestorable.push(img.ref);
      continue;
    }
    const now = await onHost(e, ['image', 'inspect', '--format', '{{.Id}}', img.ref]);
    const prior = now.code === 0 ? now.stdout.trim() : null;
    if (prior !== null && !IMAGE_ID.test(prior)) return notAttempted('tag_unreadable');
    plan.push({ ref: img.ref, id: img.id, prior });
  }
  if (plan.length === 0) return notAttempted('previous_images_not_restorable');
  const moved: Retag[] = [];
  for (const p of plan) {
    if (p.prior === p.id) continue;
    const tag = await onHost(e, ['tag', p.id, p.ref]);
    if (tag.code !== 0) return failed('tag', tag, await putBack(e, moved));
    moved.push(p);
  }
  const up = await onChecked(e, c, ...UP);
  if (up.code !== 0) return failed('up', up, await putBack(e, moved));
  return { ok: true, result: { restored: plan.map((p) => p.id), notRestorable } };
}
