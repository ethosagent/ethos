// The real `FlyClientLike`: Fly Machines REST over an injected `fetch` (never the global one),
// `https://api.machines.dev/v1`. The token goes in `Authorization`, from the vault via the
// factory context; this module reads no host env (`__tests__/no-process-env.test.ts`).

import { SandboxProviderError } from '@ethosagent/types';
import type { FlyClientLike, FlyConnection, FlyExecRequest } from './client-like';
import { EXEC_MAX_TIMEOUT_SEC, execCommand, FlyApiError } from './map';
import { ErrorBodySchema, ExecResponseSchema, narrow } from './schemas';

export const FLY_API_BASE = 'https://api.machines.dev/v1';
/** Per-call ceiling for everything except exec and wait, which add their own timeout. */
const CALL_TIMEOUT_MS = 30_000;
const LEASE_HEADER = 'fly-machine-lease-nonce';
const MAX_LIST_PAGES = 100;
/** Raw bytes per write chunk (a multiple of 3, so each chunk is whole base64). */
const WRITE_CHUNK_BYTES = 192 * 1024;
/** `base64 < path` exits this when the file is missing. */
const MISSING_FILE_EXIT = 44;

export function authHeader(token: string): string {
  // `fly tokens create` prints `FlyV1 fm2_...`; either form is accepted by the API.
  return token.startsWith('FlyV1 ') ? token : `Bearer ${token}`;
}

interface Reply {
  status: number;
  body: unknown;
  header(name: string): string | null;
}

export function createFlyClient(conn: FlyConnection): FlyClientLike {
  const appBase = `${FLY_API_BASE}/apps/${encodeURIComponent(conn.app)}`;

  async function call(
    method: string,
    path: string,
    o: {
      query?: Record<string, string>;
      body?: unknown;
      nonce?: string;
      timeoutMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<Reply> {
    const qs = o.query ? new URLSearchParams(o.query).toString() : '';
    const url = `${appBase}${path}${qs ? `?${qs}` : ''}`;
    const headers: Record<string, string> = {
      Authorization: authHeader(conn.token),
      Accept: 'application/json',
      ...(o.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(o.nonce ? { [LEASE_HEADER]: o.nonce } : {}),
    };
    const timeout = AbortSignal.timeout(o.timeoutMs ?? CALL_TIMEOUT_MS);
    const signal = o.signal ? AbortSignal.any([timeout, o.signal]) : timeout;
    let res: Awaited<ReturnType<FlyConnection['fetch']>>;
    try {
      res = await conn.fetch(url, {
        method,
        headers,
        ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
        signal,
      });
    } catch (err) {
      throw new FlyApiError(0, `${method} ${path}: ${String(err)}`);
    }
    const text = await res.text().catch(() => '');
    let body: unknown;
    try {
      body = text === '' ? undefined : JSON.parse(text);
    } catch {
      body = undefined;
    }
    if (res.status < 200 || res.status >= 300) {
      const parsed = ErrorBodySchema.safeParse(body);
      const e = parsed.success ? parsed.data : {};
      const flyCode = typeof e.status === 'string' ? e.status : undefined;
      throw new FlyApiError(
        res.status,
        `${method} ${path}: ${e.error ?? e.message ?? (text.slice(0, 200) || 'no body')}`,
        flyCode,
      );
    }
    return { status: res.status, body, header: (n) => res.headers.get(n) };
  }

  const machine = (id: string) => `/machines/${encodeURIComponent(id)}`;
  const sh = (id: string, script: string, args: string[], stdin: string | undefined, sec: number) =>
    call('POST', `${machine(id)}/exec`, {
      body: {
        command: ['sh', '-c', script, 'sh', ...args],
        ...(stdin !== undefined ? { stdin } : {}),
        timeout: sec,
      },
      timeoutMs: (sec + 15) * 1000,
    }).then((r) => narrow(ExecResponseSchema, r.body, 'exec response'));

  return {
    async createVolume(req) {
      return (await call('POST', '/volumes', { body: { ...req, require_unique_zone: false } }))
        .body;
    },
    async deleteVolume(volumeId) {
      await call('DELETE', `/volumes/${encodeURIComponent(volumeId)}`);
    },
    async listVolumes() {
      const r = await call('GET', '/volumes');
      return Array.isArray(r.body) ? r.body : [];
    },
    async createMachine(req) {
      return (await call('POST', '/machines', { body: req })).body;
    },
    async getMachine(id) {
      return (await call('GET', machine(id))).body;
    },
    async listMachines({ metadata }) {
      const out: unknown[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < MAX_LIST_PAGES; i++) {
        const query: Record<string, string> = { limit: '1000' };
        for (const [k, v] of Object.entries(metadata)) query[`metadata.${k}`] = v;
        if (cursor) query.cursor = cursor;
        const r = await call('GET', '/machines', { query });
        if (Array.isArray(r.body)) out.push(...r.body);
        cursor = r.header('fly-next-cursor');
        if (!cursor) break;
      }
      return out;
    },
    async startMachine(id, nonce) {
      await call('POST', `${machine(id)}/start`, { ...(nonce ? { nonce } : {}) });
    },
    async stopMachine(id, nonce) {
      await call('POST', `${machine(id)}/stop`, {
        body: { signal: 'SIGTERM', timeout: '5s' },
        ...(nonce ? { nonce } : {}),
      });
    },
    async suspendMachine(id, nonce) {
      await call('POST', `${machine(id)}/suspend`, { ...(nonce ? { nonce } : {}) });
    },
    async waitMachine(id, { state, timeoutSec, instanceId }) {
      await call('GET', `${machine(id)}/wait`, {
        query: {
          state,
          timeout: String(timeoutSec),
          ...(instanceId ? { instance_id: instanceId } : {}),
        },
        timeoutMs: (timeoutSec + 10) * 1000,
      });
    },
    async deleteMachine(id, { force, nonce }) {
      await call('DELETE', machine(id), {
        ...(force ? { query: { force: 'true' } } : {}),
        ...(nonce ? { nonce } : {}),
      });
    },
    async setMetadata(id, key, value, nonce) {
      await call('POST', `${machine(id)}/metadata/${encodeURIComponent(key)}`, {
        body: { value },
        ...(nonce ? { nonce } : {}),
      });
    },
    async acquireLease(id, { ttlSec }) {
      // The OpenAPI spec lists `ttl` as a parameter and the docs page shows it in the body: both.
      return (
        await call('POST', `${machine(id)}/lease`, {
          query: { ttl: String(ttlSec) },
          body: { ttl: ttlSec, description: 'ethos sandbox lifecycle' },
        })
      ).body;
    },
    async releaseLease(id, nonce) {
      await call('DELETE', `${machine(id)}/lease`, { nonce });
    },
    async exec(id, req: FlyExecRequest) {
      const timeoutSec = Math.min(Math.max(1, Math.ceil(req.timeoutSec)), EXEC_MAX_TIMEOUT_SEC);
      return (
        await call('POST', `${machine(id)}/exec`, {
          body: {
            command: execCommand(req.cmd, req.cwd, req.env),
            ...(req.stdin !== undefined ? { stdin: req.stdin } : {}),
            timeout: timeoutSec,
          },
          timeoutMs: (timeoutSec + 15) * 1000,
          ...(req.signal ? { signal: req.signal } : {}),
        })
      ).body;
    },
    async readFile(id, path) {
      const r = await sh(
        id,
        '[ -f "$1" ] || exit 44; base64 < "$1" | tr -d "\\n"',
        [path],
        undefined,
        120,
      );
      if (r.exit_code === MISSING_FILE_EXIT) {
        throw new FlyApiError(404, `no file ${path}`);
      }
      if (r.exit_code !== 0) {
        throw new SandboxProviderError(
          'unknown',
          false,
          `Fly Machines: reading ${path} exited ${r.exit_code}`,
        );
      }
      return new Uint8Array(Buffer.from(r.stdout, 'base64'));
    },
    async writeFile(id, path, data) {
      const buf = Buffer.from(data);
      for (let off = 0, first = true; first || off < buf.length; first = false) {
        const chunk = buf.subarray(off, off + WRITE_CHUNK_BYTES);
        off += WRITE_CHUNK_BYTES;
        const script = first
          ? 'mkdir -p -- "$(dirname -- "$1")" && base64 -d > "$1"'
          : 'base64 -d >> "$1"';
        const r = await sh(id, script, [path], chunk.toString('base64'), 120);
        if (r.exit_code !== 0) {
          throw new SandboxProviderError(
            'unknown',
            false,
            `Fly Machines: writing ${path} exited ${r.exit_code}: ${r.stderr.slice(0, 200)}`,
          );
        }
      }
    },
    async bootId(id) {
      const r = await sh(id, 'cat /proc/sys/kernel/random/boot_id', [], undefined, 20);
      const v = r.stdout.trim();
      return r.exit_code === 0 && v !== '' ? v : null;
    },
  };
}
