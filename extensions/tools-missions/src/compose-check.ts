import { posix } from 'node:path';
import { parse } from 'yaml';

/**
 * Judges a compose stack for the `local` deploy target (plan Task 3.2b, review fix R1). Pure: data
 * in, verdict out. Two checks:
 *
 * - `checkRawCompose` reads the file as the agent wrote it and refuses a top-level `name:`
 *   (`compose_name_not_allowed`), text that is not one YAML mapping (`compose_invalid`) and a file
 *   over 256 KiB (`compose_too_large`). It is a courtesy check: the YAML parser here is not
 *   compose's, so nothing below relies on it.
 * - `checkResolvedCompose` reads what `docker compose config --format json` printed, which is the
 *   stack AFTER compose resolved interpolation, `include`, `extends`, `env_file`, merge keys and YAML
 *   escapes. It is an ALLOWLIST: a key that is not listed is refused, so a compose feature this code
 *   has never heard of is refused too.
 *
 * The allowlist (`checkResolvedCompose`; pinned by compose-check.test.ts):
 * - top level: `name` (must equal the fixed project, else `compose_project_mismatch`), `services`
 *   (at least one, else `compose_no_services`), `volumes`, `networks`. Anything else:
 *   `compose_top_level_not_allowed:<key>`.
 * - `networks`: only `default`, named `<project>_default`, with an empty `ipam` and no other key
 *   (compose prints that entry for every stack). Anything else: `network_not_default`.
 * - `volumes`: named volumes whose only key is `name: <project>_<key>` (compose prints it). A
 *   `driver`, `driver_opts`, `external` or another name: `volume_not_plain`.
 * - per service: `image` (required), `command`, `entrypoint`, `environment`, `ports`, `volumes`,
 *   `working_dir`, `user`, `healthcheck`, `restart`, `depends_on`, `labels`, `networks`. Anything
 *   else: `compose_key_not_allowed:<key>`. That covers `build` (the local target deploys images),
 *   `network_mode`, `privileged`, `cap_add`, `security_opt`, `devices`, `pid`, `ipc`, `uts`,
 *   `cgroup`, `cgroup_parent`, `userns_mode`, `sysctls`, `volumes_from`, `gpus`, `runtime`,
 *   `secrets`, `configs`, `env_file`, `label_file`, `provider`, `container_name`, `tmpfs`, `expose`.
 *   `env_file` is only seen as a key when the CLI printed it unresolved (`config
 *   --no-env-resolution`, tried first by `vetCompose`, deploy-local.ts); an older CLI inlines the
 *   file into `environment` before this check runs (see the Limitations).
 * - service `networks`: `{ default: null }` only (`network_not_default`).
 * - service `volumes`: `type: volume` with a `source` declared at the top level, or `type: bind`
 *   whose `source` is absolute, normalised, at or under the workspace root and not named
 *   `docker.sock` (`host_path_outside_workspace`, `docker_socket`), and `read_only: true`
 *   (`bind_not_read_only`; writable state uses a named volume). No `tmpfs`, no anonymous volume,
 *   no bind propagation or volume subpath (`volume_not_allowed`).
 * - service `ports`: long form only (what `config` prints), `mode: ingress`, `published` exactly the
 *   declared port (`port_not_declared`), `host_ip` exactly `127.0.0.1` or `::1`: a port with no host
 *   ip is refused (`port_not_loopback`), `protocol: tcp` (`port_not_tcp`).
 * - `environment`: a map of literal strings; `null` (pass the caller's variable through) and the
 *   list form are refused (`env_not_literal`).
 * - `labels`: a map of strings, no `com.docker.*` key (`label_not_allowed`): compose finds a
 *   project's containers by those labels.
 * - every string, key or value, anywhere: no `$` other than `$$` (`compose_interpolation`). `config`
 *   prints a literal dollar as `$$`; a lone `$` would be interpolated when the checked config is
 *   read again by `up`.
 * Limitations: `config` inlines `env_file` contents and `${VAR}` values from its own process into
 *   `environment` when the CLI has no `--no-env-resolution`, and those values reach the container.
 *   That is acceptable only because `config` runs INSIDE the box (`composeConfigExec`,
 *   deploy-local.ts), where it reads nothing the agent cannot already read; a host-side `config`
 *   would leak host files and variables into the container's environment.
 *   A bind is judged here as text; the symlink check is the caller's (`vetCompose`,
 * deploy-local.ts). `healthcheck` and `depends_on` are checked for `$` only; they run inside the
 * container or order the start. An image's own `VOLUME` line still creates an anonymous volume.
 */

const MAX_BYTES = 256 * 1024;
const LOOPBACK = new Set(['127.0.0.1', '::1']);
const TOP_KEYS = new Set(['name', 'services', 'volumes', 'networks']);
const SERVICE_KEYS = new Set([
  'image',
  'command',
  'entrypoint',
  'environment',
  'ports',
  'volumes',
  'working_dir',
  'user',
  'healthcheck',
  'restart',
  'depends_on',
  'labels',
  'networks',
]);
const PORT_KEYS = new Set(['mode', 'host_ip', 'target', 'published', 'protocol']);
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type ComposeVerdict = { ok: true } | { ok: false; rule: string };
export type ResolvedVerdict =
  | {
      ok: true;
      /** Every bind source, absolute and normalised; the caller resolves symlinks. */
      binds: string[];
      /** service -> the image reference it runs. */
      images: Record<string, string>;
    }
  | { ok: false; rule: string };

export interface ResolvedCheckEnv {
  /** The fixed compose project name of this mission and target. */
  project: string;
  /** The one host port the grant names. */
  port: number;
  /** The workspace root; a bind must be at or under it. */
  root: string;
}

type Refusal = { ok: false; rule: string };
const no = (rule: string): Refusal => ({ ok: false, rule });
const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const plainKey = (k: string): string => k.replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 40);
const onlyKeys = (v: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(v).every((k) => keys.includes(k));
const isEmpty = (v: unknown): boolean =>
  v === undefined || v === null || (isRecord(v) && Object.keys(v).length === 0);

/** True when `path` is at or under `root` (both absolute POSIX paths, compared as text). */
export function insideRoot(path: string, root: string): boolean {
  const r = posix.normalize(root).replace(/\/+$/, '');
  return path === r || path.startsWith(`${r}/`);
}

/** A lone `$` in any key or string value, at any depth. */
function hasInterpolation(v: unknown): boolean {
  if (typeof v === 'string') return v.replaceAll('$$', '').includes('$');
  if (Array.isArray(v)) return v.some(hasInterpolation);
  if (isRecord(v))
    return Object.entries(v).some(([k, x]) => hasInterpolation(k) || hasInterpolation(x));
  return false;
}

function checkPort(entry: unknown, port: number): Refusal | null {
  if (!isRecord(entry) || !Object.keys(entry).every((k) => PORT_KEYS.has(k))) {
    return no('port_not_declared');
  }
  if (entry.published !== String(port) || entry.mode !== 'ingress') return no('port_not_declared');
  if (typeof entry.target !== 'number' || !Number.isInteger(entry.target)) {
    return no('port_not_declared');
  }
  if (typeof entry.host_ip !== 'string' || !LOOPBACK.has(entry.host_ip)) {
    return no('port_not_loopback');
  }
  return entry.protocol === 'tcp' ? null : no('port_not_tcp');
}

function checkVolume(
  entry: unknown,
  env: ResolvedCheckEnv,
  declared: ReadonlySet<string>,
  binds: string[],
): Refusal | null {
  if (!isRecord(entry) || typeof entry.target !== 'string') return no('volume_not_allowed');
  if (entry.read_only !== undefined && typeof entry.read_only !== 'boolean') {
    return no('volume_not_allowed');
  }
  if (entry.type === 'volume') {
    const plain =
      onlyKeys(entry, ['type', 'source', 'target', 'read_only', 'volume']) &&
      isEmpty(entry.volume) &&
      typeof entry.source === 'string' &&
      declared.has(entry.source);
    return plain ? null : no('volume_not_allowed');
  }
  if (entry.type !== 'bind' || typeof entry.source !== 'string') return no('volume_not_allowed');
  if (!onlyKeys(entry, ['type', 'source', 'target', 'read_only', 'bind'])) {
    return no('volume_not_allowed');
  }
  const b = entry.bind;
  if (b !== undefined && !(isRecord(b) && onlyKeys(b, ['create_host_path']))) {
    return no('volume_not_allowed');
  }
  const source = entry.source;
  if (posix.basename(source) === 'docker.sock') return no('docker_socket');
  if (!source.startsWith('/') || posix.normalize(source) !== source) {
    return no('host_path_outside_workspace');
  }
  if (!insideRoot(source, env.root)) return no('host_path_outside_workspace');
  // A writable bind lets a container write a setuid file into the workspace that the agent then
  // runs; writable state uses a named volume.
  if (entry.read_only !== true) return no('bind_not_read_only');
  binds.push(source);
  return null;
}

const isArgv = (v: unknown): boolean =>
  v === null ||
  typeof v === 'string' ||
  (Array.isArray(v) && v.every((x) => typeof x === 'string'));

function checkService(
  svc: Record<string, unknown>,
  env: ResolvedCheckEnv,
  declared: ReadonlySet<string>,
  binds: string[],
): Refusal | null {
  for (const k of Object.keys(svc)) {
    if (!SERVICE_KEYS.has(k)) return no(`compose_key_not_allowed:${plainKey(k)}`);
  }
  if (typeof svc.image !== 'string' || svc.image === '') return no('compose_value_invalid');
  for (const k of ['working_dir', 'user', 'restart'] as const) {
    if (svc[k] !== undefined && typeof svc[k] !== 'string') return no('compose_value_invalid');
  }
  if (!isArgv(svc.command ?? null) || !isArgv(svc.entrypoint ?? null)) {
    return no('compose_value_invalid');
  }
  for (const k of ['healthcheck', 'depends_on'] as const) {
    if (svc[k] !== undefined && !isRecord(svc[k])) return no('compose_value_invalid');
  }
  if (svc.environment !== undefined) {
    const e = svc.environment;
    if (!isRecord(e) || !Object.values(e).every((v) => typeof v === 'string')) {
      return no('env_not_literal');
    }
  }
  if (svc.labels !== undefined) {
    const l = svc.labels;
    if (!isRecord(l) || !Object.values(l).every((v) => typeof v === 'string')) {
      return no('compose_value_invalid');
    }
    if (Object.keys(l).some((k) => k.toLowerCase().startsWith('com.docker.'))) {
      return no('label_not_allowed');
    }
  }
  if (svc.networks !== undefined) {
    const n = svc.networks;
    if (!isRecord(n) || !onlyKeys(n, ['default']) || !isEmpty(n.default)) {
      return no('network_not_default');
    }
  }
  if (svc.ports !== undefined && !Array.isArray(svc.ports)) return no('port_not_declared');
  for (const p of (svc.ports as unknown[] | undefined) ?? []) {
    const r = checkPort(p, env.port);
    if (r !== null) return r;
  }
  if (svc.volumes !== undefined && !Array.isArray(svc.volumes)) return no('volume_not_allowed');
  for (const v of (svc.volumes as unknown[] | undefined) ?? []) {
    const r = checkVolume(v, env, declared, binds);
    if (r !== null) return r;
  }
  return null;
}

/** The compose file as written: see the header. */
export function checkRawCompose(text: string): ComposeVerdict {
  if (text.length > MAX_BYTES) return no('compose_too_large');
  let doc: unknown;
  try {
    doc = parse(text, { merge: true });
  } catch {
    return no('compose_invalid');
  }
  if (!isRecord(doc)) return no('compose_invalid');
  return doc.name === undefined ? { ok: true } : no('compose_name_not_allowed');
}

/** The stack `docker compose config --format json` resolved: see the header for the allowlist. */
export function checkResolvedCompose(doc: unknown, env: ResolvedCheckEnv): ResolvedVerdict {
  if (!isRecord(doc)) return no('compose_invalid');
  if (doc.name !== env.project) return no('compose_project_mismatch');
  for (const k of Object.keys(doc)) {
    if (!TOP_KEYS.has(k)) return no(`compose_top_level_not_allowed:${plainKey(k)}`);
  }
  if (!isRecord(doc.services)) return no('compose_invalid');
  if (Object.keys(doc.services).length === 0) return no('compose_no_services');

  if (doc.networks !== undefined) {
    const n = doc.networks;
    if (!isRecord(n) || !onlyKeys(n, ['default'])) return no('network_not_default');
    const d = n.default;
    if (d !== undefined) {
      const plain =
        isRecord(d) &&
        onlyKeys(d, ['name', 'ipam']) &&
        d.name === `${env.project}_default` &&
        isEmpty(d.ipam);
      if (!plain) return no('network_not_default');
    }
  }
  const declared = new Set<string>();
  if (doc.volumes !== undefined) {
    if (!isRecord(doc.volumes)) return no('volume_not_plain');
    for (const [key, v] of Object.entries(doc.volumes)) {
      const plain =
        NAME.test(key) &&
        isRecord(v) &&
        onlyKeys(v, ['name']) &&
        v.name === `${env.project}_${key}`;
      if (!plain) return no('volume_not_plain');
      declared.add(key);
    }
  }
  const binds: string[] = [];
  const images: Record<string, string> = {};
  for (const [name, svc] of Object.entries(doc.services)) {
    if (!NAME.test(name) || !isRecord(svc)) return no('compose_invalid');
    const r = checkService(svc, env, declared, binds);
    if (r !== null) return r;
    images[name] = svc.image as string;
  }
  // Last, so a refused key is named before a `$` inside it is.
  if (hasInterpolation(doc)) return no('compose_interpolation');
  return { ok: true, binds, images };
}
