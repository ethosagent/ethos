import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { checkCompose } from './compose-check';
import { normalizeComposePath } from './compose-path';

/**
 * The `local` deploy target (plan Task 3.2b): `docker compose -f <compose> up -d` inside the
 * mission's box, and the restore of the image ids it replaced.
 *
 * Guarantees and their enforcers:
 * - "Argv only, in the box": every call is `exec(argv, { cwd, workspaceKey, missionId })`; the
 *   binding quotes argv for the box's shell (wiring `createSandboxGitExec` is the model), no word
 *   is built from model text except the compose path, which `normalizeComposePath` limits to
 *   `[A-Za-z0-9._/-]` with no leading dash. Pinned by deploy-local.test.ts, "runs `docker compose`".
 * - "The compose file is vetted before every `up`, the rollback's too": `vetCompose` runs
 *   `checkCompose` on the file as it is NOW, so a file edited after the deploy to publish a second
 *   port cannot be brought up by a rollback or an undo. Pinned by "re-checks the compose file".
 * - "The previous images are recorded before `up`": `previousImages` reads `docker compose ps -a -q`
 *   and `docker inspect` (read-only) and the caller writes them into the ledger intent's undo
 *   recipe first. A read that fails refuses the deploy (`previous_images_unreadable`).
 * - "A rollback restores what was recorded and nothing else": `restoreLocal` tags each recorded
 *   image id back onto the reference compose used, then `up -d --no-build --pull never`, so compose
 *   recreates the services whose image changed from the old ids without building or pulling. With
 *   no previous image (a first deploy) it runs `docker compose down` (volumes kept). A recipe is
 *   re-validated (`parseLocalRecipe`: image ids are `sha256:<64 hex>`, references cannot start with
 *   a dash) because it is parsed JSON from the store.
 * Limitation: `--no-build --pull never` and the label `com.docker.compose.service` are docker
 *   compose behaviour this code relies on and that no test here runs against a real docker; the fake
 *   exec pins the argv only. Limitation: a rollback restores image ids, not volumes or data.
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
}
/**
 * Runs `docker <args>` in the mission's box with no shell. Never throws for a non-zero exit: it
 * returns the code. Wiring binds it to the sandbox exec; tests bind a fake.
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
  '{{index .Config.Labels "com.docker.compose.service"}}\t{{.Config.Image}}\t{{.Image}}';
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const IMAGE_REF = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,254}$/;
const SERVICE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CONTAINER_ID = /^[0-9a-f]{12,64}$/;

export interface LocalEnv {
  exec: DockerExec;
  ws: DeployWorkspace;
  missionId: string;
}
const opts = (e: LocalEnv): DockerExecOptions => ({
  cwd: e.ws.root,
  workspaceKey: e.ws.key,
  missionId: e.missionId,
});

export type Vetted = { ok: true; abs: string; text: string } | { ok: false; error: string };

/** Reads the compose file through the box and runs `checkCompose` on it. */
export async function vetCompose(
  readFile: (path: string, ws: DeployWorkspace) => Promise<string | null>,
  ws: DeployWorkspace,
  compose: string,
  port: number,
): Promise<Vetted> {
  const abs = posix.join(ws.root, compose);
  let text: string | null = null;
  try {
    text = await readFile(abs, ws);
  } catch {
    text = null;
  }
  if (text === null) return { ok: false, error: 'compose_unreadable' };
  const verdict = checkCompose(text, { port, composeDir: posix.dirname(abs), root: ws.root });
  return verdict.ok
    ? { ok: true, abs, text }
    : { ok: false, error: `compose_refused: ${verdict.rule}` };
}

/** The running services' image ids and references, or `null` when docker cannot say. */
export async function previousImages(e: LocalEnv, abs: string): Promise<ImageRef[] | null> {
  const ps = await e.exec(['compose', '-f', abs, 'ps', '-a', '-q'], opts(e));
  if (ps.code !== 0) return null;
  const ids = ps.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
  if (ids.length === 0) return [];
  if (!ids.every((id) => CONTAINER_ID.test(id))) return null;
  const inspect = await e.exec(['inspect', '--format', INSPECT_FORMAT, ...ids], opts(e));
  if (inspect.code !== 0) return null;
  const out: ImageRef[] = [];
  for (const line of inspect.stdout.split('\n')) {
    if (line.trim() === '') continue;
    const [service = '', ref = '', id = ''] = line.trim().split('\t');
    if (!SERVICE.test(service) || !IMAGE_REF.test(ref) || !IMAGE_ID.test(id)) return null;
    out.push({ service, ref, id });
  }
  return out.sort((a, b) => a.service.localeCompare(b.service));
}

/** A stable id for the set of images a deploy replaced, or `null` for a first deploy. */
export function artifactIdOf(images: readonly ImageRef[]): string | null {
  if (images.length === 0) return null;
  const text = images.map((i) => `${i.service}=${i.id}`).join('\n');
  return `local:${createHash('sha256').update(text).digest('hex')}`;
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

const failed = (what: string, r: DockerExecResult): StepResult => ({
  ok: false,
  error: `docker_${what}_failed: ${r.stderr.trim().slice(0, 300)}`,
});

/** `docker compose up -d` on a vetted compose file. */
export async function upLocal(e: LocalEnv, abs: string): Promise<StepResult> {
  const r = await e.exec(['compose', '-f', abs, 'up', '-d'], opts(e));
  return r.code === 0 ? { ok: true } : failed('up', r);
}

/** Brings the recorded images back (see the header); the compose file is vetted again first. */
export async function restoreLocal(
  e: LocalEnv,
  readFile: (path: string, ws: DeployWorkspace) => Promise<string | null>,
  recipe: LocalRecipe,
): Promise<StepResult> {
  const vet = await vetCompose(readFile, e.ws, recipe.compose, recipe.port);
  if (!vet.ok) return { ok: false, error: vet.error };
  if (recipe.previousImages.length === 0) {
    const down = await e.exec(['compose', '-f', vet.abs, 'down'], opts(e));
    return down.code === 0
      ? { ok: true, result: { stackDown: recipe.compose } }
      : failed('down', down);
  }
  for (const img of recipe.previousImages) {
    const tag = await e.exec(['tag', img.id, img.ref], opts(e));
    if (tag.code !== 0) return failed('tag', tag);
  }
  const up = await e.exec(
    ['compose', '-f', vet.abs, 'up', '-d', '--no-build', '--pull', 'never'],
    opts(e),
  );
  return up.code === 0
    ? { ok: true, result: { restored: recipe.previousImages.map((i) => i.id) } }
    : failed('up', up);
}
