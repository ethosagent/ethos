// The `sandbox-example/local` adapter: a `SandboxProvider` over the small JSON-over-HTTP API of
// a sandbox server (`./local-server` is the in-process fake the tests and the local drill start).
// It only creates, runs in, hibernates, restores and destroys boxes. Hibernation policy, the
// ledger, the reapers, egress mapping, per-exec secrets and pricing stay in Ethos.
//
// Every claim in `capabilities` is one the server keeps: filesystem hibernate (processes are
// dropped), host and CIDR egress enforced per box, stdin. `claims` lets a test over-claim on
// purpose so the startup probe has something to catch.

import {
  type ExecChunk,
  type SandboxCapabilities,
  type SandboxHandle,
  type SandboxProvider,
  SandboxProviderError,
  type SandboxSpec,
} from '@ethosagent/types';

export const PROVIDER_NAME = 'sandbox-example/local';

export interface LocalSandboxOptions {
  /** Base URL of the sandbox server, e.g. `http://127.0.0.1:4790`. */
  endpoint: string;
  /** Bearer token the server checks, when it has one. */
  token?: string;
  /** Per-request timeout in milliseconds (default 30 000). */
  timeoutMs?: number;
  /** Capability overrides. Only tests set these, to over-claim. */
  claims?: Partial<SandboxCapabilities>;
}

export const LOCAL_CAPABILITIES: SandboxCapabilities = {
  provider: PROVIDER_NAME,
  hibernate: 'filesystem',
  resumeIdentity: 'same',
  snapshotTtlMs: null,
  snapshot: false,
  egress: 'cidr+domain',
  egressLive: false,
  stdin: true,
  ports: 'none',
  fork: false,
  gpu: false,
  regions: 'unpinnable',
  selfHosted: true,
  maxSessionMs: null,
  idleBackstop: 'none',
  credentialProxy: false,
};

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

export function createLocalSandboxProvider(o: LocalSandboxOptions): SandboxProvider {
  const base = o.endpoint.replace(/\/+$/, '');
  const timeoutMs = o.timeoutMs ?? 30_000;

  async function call(method: string, path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new SandboxProviderError('unavailable', true, `sandbox server: ${String(err)}`);
    }
    if (res.status === 404) throw new SandboxProviderError('not_found', false, `${path}: gone`);
    if (res.status === 401) throw new SandboxProviderError('auth', false, 'token refused');
    if (res.status === 409) throw new SandboxProviderError('busy', true, `${path}: busy`);
    if (!res.ok) throw new SandboxProviderError('unknown', false, `${path}: HTTP ${res.status}`);
    return res.status === 204 ? null : res.json();
  }

  const box = (h: SandboxHandle) => `/boxes/${encodeURIComponent(h.providerId)}`;
  const create = async (spec: SandboxSpec): Promise<SandboxHandle> => {
    // The spec has no environment field by contract; only these fields are sent.
    const r = await call('POST', '/boxes', {
      template: spec.template,
      tags: spec.tags,
      egress: spec.egress,
    });
    if (!isObject(r) || typeof r.id !== 'string') {
      throw new SandboxProviderError('unknown', false, 'create returned no id');
    }
    return { providerId: r.id };
  };

  return {
    capabilities: { ...LOCAL_CAPABILITIES, ...o.claims },
    async isAvailable() {
      try {
        await call('GET', '/health');
        return true;
      } catch {
        return false;
      }
    },
    create,
    exec(h, cmd, opts): AsyncIterable<ExecChunk> {
      return (async function* () {
        const r = await call('POST', `${box(h)}/exec`, {
          cmd,
          env: opts.env,
          ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
          ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
        });
        if (!isObject(r) || typeof r.code !== 'number') {
          throw new SandboxProviderError('unknown', false, 'exec returned no exit code');
        }
        if (typeof r.stdout === 'string' && r.stdout) yield { stream: 'stdout', data: r.stdout };
        if (typeof r.stderr === 'string' && r.stderr) yield { stream: 'stderr', data: r.stderr };
        yield { stream: 'exit', code: r.code };
      })();
    },
    async hibernate(h) {
      // The server keeps the filesystem only, whatever mode is asked: report what it did.
      await call('POST', `${box(h)}/hibernate`);
      return { handle: { ...h }, performed: 'filesystem' };
    },
    async restore(h, spec) {
      await call('POST', `${box(h)}/restore`, { egress: spec.egress });
      return { handle: { ...h }, processesPreserved: false };
    },
    async destroy(h) {
      await call('DELETE', box(h)).catch((err: unknown) => {
        if (!(err instanceof SandboxProviderError && err.code === 'not_found')) throw err;
      });
    },
    async status(h) {
      try {
        const r = await call('GET', box(h));
        return isObject(r) && r.state === 'hibernated' ? 'hibernated' : 'running';
      } catch (err) {
        if (err instanceof SandboxProviderError && err.code === 'not_found') return 'gone';
        throw err;
      }
    },
    async list(tags) {
      const r = await call('POST', '/boxes/list', { tags });
      const out: Awaited<ReturnType<SandboxProvider['list']>> = [];
      for (const b of Array.isArray(r) ? r : []) {
        if (!isObject(b) || typeof b.id !== 'string' || !isObject(b.tags)) continue;
        const tags: Record<string, string> = {};
        for (const [k, v] of Object.entries(b.tags)) if (typeof v === 'string') tags[k] = v;
        out.push({
          handle: { providerId: b.id },
          tags,
          state: b.state === 'hibernated' ? 'hibernated' : 'running',
          createdAt: typeof b.createdAt === 'number' ? b.createdAt : 0,
        });
      }
      return out;
    },
    async readFile(h, path) {
      const r = await call('POST', `${box(h)}/read`, { path });
      const data = isObject(r) && typeof r.base64 === 'string' ? r.base64 : '';
      return new Uint8Array(Buffer.from(data, 'base64'));
    },
    async writeFile(h, path, data) {
      await call('POST', `${box(h)}/write`, { path, base64: Buffer.from(data).toString('base64') });
    },
  };
}
