import { posix } from 'node:path';
import { parse } from 'yaml';

/**
 * Reads a compose file BEFORE `docker compose up` and refuses what a mission grant for one local
 * port does not cover (plan Task 3.2b, decision 5). Pure: text in, verdict out.
 *
 * Refused (`rule`): `port_not_declared` (any published host port other than the declared one,
 * including a container-only port, which docker publishes on a random host port, and a range),
 * `port_not_loopback` (a host ip other than loopback), `host_network` (`network_mode: host`, or
 * `container:*`), `privileged`, `host_namespace` (`pid`/`ipc`/`userns_mode: host`), `docker_socket`
 * (a bind or secret/config file whose path ends in `docker.sock`), `host_path_outside_workspace`
 * (a bind, `secrets.*.file` or `configs.*.file` that resolves outside the workspace root),
 * `compose_interpolation` (`$` other than `$$`: an `.env` file could turn a safe-looking value into
 * `host`), `compose_include` / `compose_extends` (they pull in a file this check never reads),
 * `compose_invalid`, `compose_too_large`. YAML merge keys are resolved (`merge: true`) so a port
 * smuggled through `<<: *base` is seen.
 * Enforcer: `createDeployTool`, `createRollbackTool` and `createDeployUndoPort` (deploy.ts) call
 * this before every `up`; pinned by deploy-local.test.ts.
 * Limitations: bind paths are compared as text, so a symlink inside the workspace that points out is
 * not seen; a port with no host ip publishes on every interface (docker's default), which this does
 * not refuse; `build.context`, `env_file`, `devices` and `cap_add` are not checked.
 */

const MAX_BYTES = 256 * 1024;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
const SOCKETS = new Set(['/var/run/docker.sock', '/run/docker.sock']);

export type ComposeVerdict = { ok: true } | { ok: false; rule: string };
export interface ComposeCheckEnv {
  /** The one host port the grant names. */
  port: number;
  /** The directory of the compose file, absolute (relative binds resolve against it). */
  composeDir: string;
  /** The workspace root; a bind must be at or under it. */
  root: string;
}

const no = (rule: string): ComposeVerdict => ({ ok: false, rule });
const OK: ComposeVerdict = { ok: true };
const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

function checkPort(entry: unknown, port: number): ComposeVerdict {
  let host: string | null = null;
  let ip: string | null = null;
  if (typeof entry === 'number') {
    host = null;
  } else if (typeof entry === 'string') {
    let rest = entry.split('/')[0] ?? '';
    if (rest.startsWith('[')) {
      const close = rest.indexOf(']');
      if (close < 0) return no('port_not_declared');
      ip = rest.slice(1, close);
      rest = rest.slice(close + 2);
    }
    const parts = rest.split(':');
    if (ip === null && parts.length === 3) ip = parts.shift() ?? null;
    if (parts.length === 2) host = parts[0] ?? null;
    else if (parts.length !== 1) return no('port_not_declared');
  } else if (isRecord(entry)) {
    const p = entry.published;
    host = typeof p === 'number' || typeof p === 'string' ? String(p) : null;
    ip = typeof entry.host_ip === 'string' ? entry.host_ip : null;
  } else {
    return no('port_not_declared');
  }
  if (host === null || !/^\d+$/.test(host) || Number(host) !== port) return no('port_not_declared');
  return ip === null || LOOPBACK.has(ip) ? OK : no('port_not_loopback');
}

/** A host path the compose file reads or mounts: the socket first, then the workspace boundary. */
function checkHostPath(source: string, env: ComposeCheckEnv): ComposeVerdict {
  if (source.startsWith('~')) return no('host_path_outside_workspace');
  const resolved = source.startsWith('/')
    ? posix.normalize(source)
    : posix.resolve(env.composeDir, source);
  if (SOCKETS.has(resolved) || posix.basename(resolved) === 'docker.sock')
    return no('docker_socket');
  const root = posix.normalize(env.root).replace(/\/+$/, '');
  return resolved === root || resolved.startsWith(`${root}/`)
    ? OK
    : no('host_path_outside_workspace');
}

const looksLikePath = (s: string): boolean => /^[/.~]/.test(s);

function checkVolume(entry: unknown, env: ComposeCheckEnv): ComposeVerdict {
  let source: string | null = null;
  if (typeof entry === 'string') {
    const first = entry.split(':')[0] ?? '';
    source = entry.includes(':') && looksLikePath(first) ? first : null;
  } else if (isRecord(entry)) {
    const s = entry.source;
    if (typeof s === 'string' && (entry.type === 'bind' || looksLikePath(s))) source = s;
  }
  return source === null ? OK : checkHostPath(source, env);
}

const isTrue = (v: unknown): boolean =>
  v === true || (typeof v === 'string' && v.toLowerCase() === 'true');
const isHost = (v: unknown): boolean => typeof v === 'string' && v.trim().toLowerCase() === 'host';

function checkService(svc: Record<string, unknown>, env: ComposeCheckEnv): ComposeVerdict {
  if (svc.extends !== undefined) return no('compose_extends');
  const net = svc.network_mode;
  if (
    typeof net === 'string' &&
    (isHost(net) || net.trim().toLowerCase().startsWith('container:'))
  ) {
    return no('host_network');
  }
  if (isTrue(svc.privileged)) return no('privileged');
  if (isHost(svc.pid) || isHost(svc.ipc) || isHost(svc.userns_mode)) return no('host_namespace');
  for (const p of Array.isArray(svc.ports) ? svc.ports : []) {
    const v = checkPort(p, env.port);
    if (!v.ok) return v;
  }
  for (const vol of Array.isArray(svc.volumes) ? svc.volumes : []) {
    const v = checkVolume(vol, env);
    if (!v.ok) return v;
  }
  return OK;
}

export function checkCompose(text: string, env: ComposeCheckEnv): ComposeVerdict {
  if (text.length > MAX_BYTES) return no('compose_too_large');
  if (text.replaceAll('$$', '').includes('$')) return no('compose_interpolation');
  let doc: unknown;
  try {
    doc = parse(text, { merge: true });
  } catch {
    return no('compose_invalid');
  }
  if (!isRecord(doc) || !isRecord(doc.services)) return no('compose_invalid');
  if (doc.include !== undefined) return no('compose_include');
  for (const svc of Object.values(doc.services)) {
    if (!isRecord(svc)) return no('compose_invalid');
    const v = checkService(svc, env);
    if (!v.ok) return v;
  }
  for (const group of [doc.secrets, doc.configs]) {
    for (const item of isRecord(group) ? Object.values(group) : []) {
      if (isRecord(item) && typeof item.file === 'string') {
        const v = checkHostPath(item.file, env);
        if (!v.ok) return v;
      }
    }
  }
  return OK;
}
