// `execution.sandbox.proxy.<NAME>.{enabled,hosts,header,prefix}` (plan 08 Wave 4, Task 4.2): a
// bound `execution.sandbox.env.<NAME>` secret the provider injects as a header OUTSIDE the box,
// for the listed hosts only, instead of placing it in the exec env. Out of sandbox.ts for the
// size gate. The ONE definition of each field's grammar: `buildSandbox` (warnings), apps/web-api's
// `validateExecutionSandbox` (refusals) and web-contracts' mirror (`SandboxProxy*`, the same
// words, pinned by apps/web-api/src/__tests__/services/sandbox-contract-parity.test.ts).
//
// Fail closed: a bad value on an entry never drops the entry (which would put the secret back in
// the exec env). The entry stays, `enabled` as written, with `invalid` set, and resolves with an
// `error` that refuses the sandbox backend (packages/wiring compose-sandbox.ts). Pinned by
// `__tests__/config-sandbox-proxy.test.ts`.

import type { ResolvedSandboxProxy, SandboxProxyConfig } from '../section-types';
import { splitList } from './utils';

/** The four per-binding fields. */
export const SANDBOX_PROXY_FIELDS = ['enabled', 'hosts', 'header', 'prefix'] as const;

/** Headers a proxy may not set: request framing, hop-by-hop, the host and cookies. */
export const SANDBOX_PROXY_REFUSED_HEADERS: readonly string[] = [
  'host',
  'content-length',
  'cookie',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];

/** At most this many hosts per binding. */
export const SANDBOX_PROXY_MAX_HOSTS = 20;
/** At most this many characters of prefix. */
export const SANDBOX_PROXY_MAX_PREFIX = 64;
export const SANDBOX_PROXY_DEFAULT_HEADER = 'Authorization';

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;
const HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Why one `hosts` entry is refused, or `null` for an exact lowercase hostname. */
export function sandboxProxyHostError(host: string): string | null {
  if (host.includes('*'))
    return "must be an exact hostname like 'api.github.com'; wildcards are refused";
  return host.length <= 253 && HOST.test(host)
    ? null
    : "must be an exact hostname like 'api.github.com'";
}

/** Why `header` is refused, or `null` for an HTTP token the proxy may set. */
export function sandboxProxyHeaderError(header: string): string | null {
  if (!TOKEN.test(header)) return 'must be an HTTP header name (letters, digits, -)';
  if (SANDBOX_PROXY_REFUSED_HEADERS.includes(header.toLowerCase())) {
    return 'is a framing, hop-by-hop, host or cookie header and cannot be proxied';
  }
  return null;
}

/** Why `prefix` is refused, or `null`. An empty prefix is allowed. */
export function sandboxProxyPrefixError(prefix: string): string | null {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are the subject.
  if (/[\u0000-\u001f\u007f]/.test(prefix))
    return 'must not contain a line break or control character';
  return prefix.length <= SANDBOX_PROXY_MAX_PREFIX
    ? null
    : `must be at most ${SANDBOX_PROXY_MAX_PREFIX} characters`;
}

/**
 * The default prefix: `Bearer ` for an `Authorization` header, none for any other header (an
 * `x-api-key` style header carries the bare secret).
 */
export function defaultSandboxProxyPrefix(header: string): string {
  return header.toLowerCase() === 'authorization' ? 'Bearer ' : '';
}

/**
 * The `proxy` block from the flat keys (`sandbox.proxy.<NAME>.<field>`). An entry whose NAME has
 * no `execution.sandbox.env.<NAME>` binding is dropped with a warning (there is nothing to proxy).
 */
export function buildSandboxProxy(
  kv: Record<string, string>,
  bound: ReadonlySet<string>,
  warnings: string[],
): Record<string, SandboxProxyConfig> | undefined {
  const out: Record<string, SandboxProxyConfig> = {};
  for (const [key, raw] of Object.entries(kv)) {
    if (!key.startsWith('sandbox.proxy.')) continue;
    const [name = '', field = ''] = key.slice('sandbox.proxy.'.length).split('.');
    if (!bound.has(name)) {
      warnings.push(
        `execution.${key}: no execution.sandbox.env.${name} binding to proxy; ignored.`,
      );
      continue;
    }
    const entry: SandboxProxyConfig = out[name] ?? {};
    out[name] = entry;
    const bad = (why: string) => {
      warnings.push(
        `execution.${key}: invalid value '${raw}' (${why}); the binding is refused until fixed.`,
      );
      entry.invalid = `execution.${key} ${why}`;
    };
    if (field === 'enabled') {
      if (raw === 'true' || raw === 'false') entry.enabled = raw === 'true';
      else bad('expected true or false');
    } else if (field === 'hosts') {
      const hosts = splitList(raw).map((h) => h.toLowerCase());
      const why = hosts.map(sandboxProxyHostError).find((w) => w !== null);
      if (why) bad(why);
      else if (hosts.length > SANDBOX_PROXY_MAX_HOSTS)
        bad(`at most ${SANDBOX_PROXY_MAX_HOSTS} hosts`);
      else entry.hosts = [...new Set(hosts)];
    } else if (field === 'header') {
      const why = sandboxProxyHeaderError(raw);
      if (why) bad(why);
      else entry.header = raw;
    } else if (field === 'prefix') {
      const why = sandboxProxyPrefixError(raw);
      if (why) bad(why);
      else entry.prefix = raw;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Defaults applied; an enabled entry with a bad value or no host carries `error`. */
export function resolveSandboxProxy(
  c: Record<string, SandboxProxyConfig> | undefined,
): Record<string, ResolvedSandboxProxy> {
  const out: Record<string, ResolvedSandboxProxy> = {};
  for (const [name, e] of Object.entries(c ?? {})) {
    const header = e.header ?? SANDBOX_PROXY_DEFAULT_HEADER;
    const enabled = e.enabled ?? false;
    const error =
      e.invalid ??
      (enabled && (e.hosts ?? []).length === 0
        ? `execution.sandbox.proxy.${name}.hosts must name at least one host when enabled`
        : undefined);
    out[name] = {
      enabled,
      hosts: e.hosts ?? [],
      header,
      prefix: e.prefix ?? defaultSandboxProxyPrefix(header),
      ...(error !== undefined ? { error } : {}),
    };
  }
  return out;
}

/** config.yaml lines for the block (the serializer's half); an empty prefix is spelled `""`. */
export function sandboxProxyLines(c: Record<string, SandboxProxyConfig> | undefined): string[] {
  const lines: string[] = [];
  for (const [name, e] of Object.entries(c ?? {})) {
    for (const field of SANDBOX_PROXY_FIELDS) {
      const v = e[field];
      if (v === undefined || (Array.isArray(v) && v.length === 0)) continue;
      const text = Array.isArray(v) ? v.join(',') : v === '' ? '""' : String(v);
      lines.push(`execution.sandbox.proxy.${name}.${field}: ${text}`);
    }
  }
  return lines;
}
