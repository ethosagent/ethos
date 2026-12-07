import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { checkRawCompose, checkResolvedCompose, insideRoot } from './compose-check';
import { normalizeComposePath } from './compose-path';

/**
 * The `local` deploy target (plan Task 3.2b, review fix R1): bring a compose stack up inside the
 * mission's box, and restore the image ids it replaced.
 *
 * How a stack is brought up (`vetCompose`, then `upLocal` / `restoreLocal`):
 * 1. `docker compose -p <project> --env-file /dev/null --project-directory <root> -f <file> config
 *    --format json` resolves the agent's file. `<project>` is `projectNameOf(mission, port, compose)`,
 *    fixed, never read from the file, `.env` or the environment.
 * 2. `checkResolvedCompose` (compose-check.ts) judges the resolved JSON against an allowlist, and
 *    every bind source is resolved through `realpath` and must still be under the workspace.
 * 3. The checked JSON is kept in memory (`Checked.config`) and handed to `up`, `ps` and `down` on
 *    STDIN (`-f -`). No later command names the agent's file.
 *
 * Guarantees and their enforcers:
 * - "`up`, `ps` and `down` read the checked bytes and no others": `composeArgs` builds every argv
 *   with `-f -`, `--env-file /dev/null` and the fixed `-p`, and `run` passes `Checked.config` as
 *   stdin; the compose file, `.env` and `env_file` on disk are read once, by `config`, and what
 *   `config` printed is what was checked. Pinned by deploy-local.test.ts, "a file swapped after the
 *   check never reaches `up`".
 * - "Another stack is never touched": the project name is fixed per mission and target, a raw
 *   top-level `name:` is refused, and a resolved `name` other than the fixed one is refused
 *   (`compose_project_mismatch`). Pinned by "the project is fixed" and compose-check.test.ts.
 * - "Argv only, in the box": every call is `exec(argv, { cwd, workspaceKey, missionId, env, stdin })`;
 *   no word is built from model text except the compose path, which `normalizeComposePath` limits
 *   to `[A-Za-z0-9._/-]` with no leading dash. Pinned by "runs `docker compose`".
 * - "The previous images are recorded before `up`": `previousImages` reads `ps -a -q` of the fixed
 *   project and `docker inspect`, and refuses a container whose `com.docker.compose.project` label
 *   is not that project. A read that fails refuses the deploy (`previous_images_unreadable`).
 * - "A rollback restores what was recorded and nothing else": `restoreLocal` re-tags a recorded
 *   image id only onto the reference the CHECKED config names for that service, records what each
 *   tag pointed at first, and puts those tags back when a tag or the `up` fails. A `repo@sha256:`
 *   reference cannot be tagged and is reported in `notRestorable`. Pinned by "restores the prior
 *   tags when `up` fails".
 * - "Undo of a first deploy": `down` with no `-v` and no `--remove-orphans`: named and anonymous
 *   volumes are kept, and so is any container of the project the checked config no longer names.
 * Limitations:
 * - No path in a mission box is unwritable by the agent (one uid, see mission-workspace.ts), which
 *   is why the checked config is never written to disk. The exec binding must deliver `stdin` to
 *   the docker process and must not add to `env`; no production binding exists yet (deploy.ts).
 * - `up` runs with `--no-build --pull never`: the local target deploys images that are already in
 *   the daemon. `build` is refused by the allowlist.
 * - A bind source is checked through `realpath` before `up`; a directory swapped for a symlink
 *   between that check and the container start is not seen. Bind paths are compared as the box sees
 *   them, so a daemon that sees the workspace at another path is not supported.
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
  /** The workspace root in the box. */
  cwd: string;
  /** The sandbox workspace key (`goal:<id>`). */
  workspaceKey: string;
  missionId: string;
  /**
   * Variables to set for the docker process. The binding may add what the box needs to find and
   * reach docker (`PATH`, `HOME`, `DOCKER_HOST`) and nothing else: no `COMPOSE_*`, no secret.
   */
  env: Readonly<Record<string, string>>;
  /** Bytes for the process's stdin (the checked compose config for `-f -`). */
  stdin?: string;
}
/**
 * Runs `docker <args>` in the mission's box with no shell. Never throws for a non-zero exit: it
 * returns the code. Tests bind a fake; production has no binding yet.
 */
export type DockerExec = (
  args: readonly string[],
  opts: DockerExecOptions,
) => Promise<DockerExecResult>;

/** Where a mission's workspace is: its root in the box and its sandbox key. */
export interface DeployWorkspace {
  root: string;
  key: string;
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
}

export const INSPECT_FORMAT =
  '{{index .Config.Labels "com.docker.compose.project"}}\t{{index .Config.Labels "com.docker.compose.service"}}\t{{.Config.Image}}\t{{.Image}}';
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const IMAGE_REF = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,254}$/;
const SERVICE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CONTAINER_ID = /^[0-9a-f]{12,64}$/;
const MAX_RESOLVED_BYTES = 1024 * 1024;
const CLEAN_ENV: Readonly<Record<string, string>> = Object.freeze({});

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
  exec: DockerExec;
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

async function run(
  e: LocalEnv,
  args: readonly string[],
  stdin?: string,
): Promise<DockerExecResult> {
  try {
    return await e.exec(args, {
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
  run(e, composeArgs(c.project, e.ws.root, '-', ...sub), c.config);

const refused = (rule: string): Vetted => ({ ok: false, error: `compose_refused: ${rule}` });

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
  const out = await run(e, composeArgs(project, e.ws.root, abs, 'config', '--format', 'json'));
  // A fixed text: compose's message quotes the agent's file.
  if (out.code !== 0) return { ok: false, error: 'compose_config_failed' };
  if (out.stdout.length > MAX_RESOLVED_BYTES) return refused('compose_too_large');
  let doc: unknown;
  try {
    doc = JSON.parse(out.stdout);
  } catch {
    return { ok: false, error: 'compose_config_failed' };
  }
  const verdict = checkResolvedCompose(doc, { project, port, root: e.ws.root });
  if (!verdict.ok) return refused(verdict.rule);

  if (verdict.binds.length > 0) {
    const real = async (path: string): Promise<string | null> => {
      try {
        return await e.realpath(path, e.ws);
      } catch {
        return null;
      }
    };
    const root = await real(e.ws.root);
    if (root === null) return refused('bind_source_unresolvable');
    for (const source of verdict.binds) {
      const at = await real(source);
      if (at === null) return refused('bind_source_unresolvable');
      if (posix.basename(at) === 'docker.sock') return refused('docker_socket');
      if (!insideRoot(at, root)) return refused('host_path_outside_workspace');
    }
  }
  const config = JSON.stringify(doc);
  return {
    ok: true,
    checked: { project, config, sha256: sha256(config), images: verdict.images },
  };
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
  const inspect = await run(e, ['inspect', '--format', INSPECT_FORMAT, ...ids]);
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

/** The recipe as the store returned it, or `null` when it is not a well-formed local recipe. */
export function parseLocalRecipe(raw: unknown): LocalRecipe | null {
  if (raw === null || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const compose = normalizeComposePath(r.compose);
  const images = r.previousImages;
  if (
    r.kind !== 'local' ||
    compose === null ||
    compose !== r.compose ||
    typeof r.port !== 'number' ||
    !Number.isInteger(r.port) ||
    r.port < 1 ||
    r.port > 65535 ||
    !Array.isArray(images)
  ) {
    return null;
  }
  const previousImages: ImageRef[] = [];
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
    previousImages.push({ service: x.service, ref: x.ref, id: x.id });
  }
  return {
    kind: 'local',
    compose,
    port: r.port,
    previousArtifactId: typeof r.previousArtifactId === 'string' ? r.previousArtifactId : null,
    previousImages,
  };
}

export type StepResult = { ok: true; result?: unknown } | { ok: false; error: string };

const failed = (what: string, r: DockerExecResult, note = ''): StepResult => ({
  ok: false,
  error: `docker_${what}_failed: ${r.stderr.trim().slice(0, 300)}${note}`,
});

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
    else if ((await run(e, ['tag', m.prior, m.ref])).code !== 0) left.push(m.ref);
  }
  if (moved.length === 0) return '';
  return left.length === 0
    ? '; prior tags restored'
    : `; prior tags NOT restored: ${left.join(', ')}`;
}

/** Brings the recorded images back (see the header); the compose file is resolved and checked again. */
export async function restoreLocal(e: LocalEnv, recipe: LocalRecipe): Promise<StepResult> {
  const vet = await vetCompose(e, recipe.compose, recipe.port);
  if (!vet.ok) return { ok: false, error: vet.error };
  const c = vet.checked;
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
    const now = await run(e, ['image', 'inspect', '--format', '{{.Id}}', img.ref]);
    const prior = now.code === 0 ? now.stdout.trim() : null;
    if (prior !== null && !IMAGE_ID.test(prior)) return { ok: false, error: 'tag_unreadable' };
    plan.push({ ref: img.ref, id: img.id, prior });
  }
  if (plan.length === 0) return { ok: false, error: 'previous_images_not_restorable' };
  const moved: Retag[] = [];
  for (const p of plan) {
    if (p.prior === p.id) continue;
    const tag = await run(e, ['tag', p.id, p.ref]);
    if (tag.code !== 0) return failed('tag', tag, await putBack(e, moved));
    moved.push(p);
  }
  const up = await onChecked(e, c, ...UP);
  if (up.code !== 0) return failed('up', up, await putBack(e, moved));
  return { ok: true, result: { restored: plan.map((p) => p.id), notRestorable } };
}
