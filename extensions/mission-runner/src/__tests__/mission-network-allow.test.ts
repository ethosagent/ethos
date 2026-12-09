// Task 3.0 (plan D22): `grant.network.allow` is a per-port loopback exemption inside `missionFetch`,
// audited per use; everything else private stays behind the `safeFetch` floor. Enforcer:
// `missionFetch` / `localExemption` in act/network.ts over `safeFetch` (packages/safety/network).
// The stubbed cases inject `fetchImpl` (unpinned test seam); the "real sockets" block runs the
// production path (no seam for the exempt hop) against loopback servers.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bindMissionFetch,
  localExemption,
  type MissionFetchDeps,
  missionFetch,
} from '../act/network';

interface Row {
  kind: string;
  missionId: string;
  actor: string;
  payload: Record<string, unknown>;
}

function rig(
  over: Partial<MissionFetchDeps> & {
    allow?: string[] | null;
    respond?: (url: string, init?: RequestInit) => Response;
  } = {},
) {
  const rows: Row[] = [];
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const { allow = ['localhost:3000'], respond, ...rest } = over;
  const deps: MissionFetchDeps = {
    missionId: 'm1',
    grant: async () => (allow === null ? null : { allow, grantVersion: 7 }),
    audit: {
      append: (e: unknown) => void rows.push(e as Row),
    } as unknown as MissionFetchDeps['audit'],
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, ...(init ? { init } : {}) });
      return respond ? respond(url, init) : new Response('ok', { status: 200 });
    }) as typeof fetch,
    // What a host resolver answers: `localhost` is loopback, every other name is public.
    resolveHost: async (h) => (h === 'localhost' ? ['127.0.0.1', '::1'] : ['93.184.216.34']),
    ...rest,
  };
  const kinds = () => rows.map((r) => r.kind);
  return { deps, rows, calls, kinds };
}

const redirect = (location: string): Response =>
  new Response(null, { status: 302, headers: { location } });

describe('localExemption', () => {
  it('matches only an exact declared loopback host:port', () => {
    const allow = ['localhost:3000', '127.0.0.1:8080', 'localhost:80', 'localhost:443'];
    expect(localExemption('http://localhost:3000/health', allow)).toBe('localhost:3000');
    expect(localExemption('http://LOCALHOST:3000/', allow)).toBe('localhost:3000');
    expect(localExemption('http://127.0.0.1:8080/', allow)).toBe('127.0.0.1:8080');
    expect(localExemption('http://localhost/', allow)).toBe('localhost:80');
    expect(localExemption('https://localhost/', allow)).toBe('localhost:443');
    // Another port, the other loopback spelling, IPv6 loopback, a trailing dot: not the entry.
    expect(localExemption('http://localhost:22/', allow)).toBeNull();
    expect(localExemption('http://127.0.0.1:3000/', allow)).toBeNull();
    expect(localExemption('http://localhost:8080/', allow)).toBeNull();
    expect(localExemption('http://[::1]:3000/', allow)).toBeNull();
    expect(localExemption('http://localhost.:3000/', allow)).toBeNull();
    expect(localExemption('http://localhost:3000@evil.example/', allow)).toBeNull();
    expect(localExemption('ftp://localhost:3000/', allow)).toBeNull();
    expect(localExemption('not a url', allow)).toBeNull();
  });

  it('never honours an entry that is not loopback, even when it is listed', () => {
    const allow = ['169.254.169.254:80', '10.0.0.1:80', 'evil.example:80', 'localhost:0'];
    expect(localExemption('http://169.254.169.254/', allow)).toBeNull();
    expect(localExemption('http://10.0.0.1/', allow)).toBeNull();
    expect(localExemption('http://evil.example/', allow)).toBeNull();
    expect(localExemption('http://localhost:0/', allow)).toBeNull();
  });
});

describe('missionFetch', () => {
  it('allows a declared localhost:3000 and appends network_exempt before the request', async () => {
    const r = rig();
    const res = await missionFetch('http://localhost:3000/health?token=s3cret', r.deps);
    expect(res.ok).toBe(true);
    expect(r.calls.map((c) => c.url)).toEqual(['http://localhost:3000/health?token=s3cret']);
    expect(r.rows).toEqual([
      {
        missionId: 'm1',
        kind: 'network_exempt',
        actor: 'mission:m1',
        // The query is dropped: it can carry a credential.
        payload: {
          url: 'http://localhost:3000/health',
          entry: 'localhost:3000',
          grant_version: 7,
          hop: 0,
        },
      },
    ]);
  });

  it('refuses localhost:22 (undeclared port) and audits tool_blocked', async () => {
    const r = rig();
    const res = await missionFetch('http://localhost:22/', r.deps);
    expect(res.ok).toBe(false);
    expect(r.calls).toEqual([]);
    expect(r.rows).toEqual([
      {
        missionId: 'm1',
        kind: 'tool_blocked',
        actor: 'mission:m1',
        payload: {
          tool: 'mission_fetch',
          class: null,
          target: 'http://localhost:22/',
          code: 'mission_fetch_blocked',
          gate: 'network',
        },
      },
    ]);
  });

  it('refuses 10.0.0.1 and every other private address', async () => {
    for (const url of [
      'http://10.0.0.1/',
      'http://192.168.1.1:3000/',
      'http://172.16.0.1/',
      'http://127.0.0.1:3000/',
      'http://127.0.0.2:3000/',
      'http://[::1]:3000/',
      'http://0.0.0.0:3000/',
      'http://[::]:3000/',
      'http://[::ffff:127.0.0.1]:3000/',
    ]) {
      const r = rig();
      const res = await missionFetch(url, r.deps);
      expect(res.ok, url).toBe(false);
      expect(r.calls, url).toEqual([]);
      expect(r.kinds(), url).toEqual(['tool_blocked']);
    }
  });

  it('refuses a redirect from localhost:3000 to localhost:22', async () => {
    const r = rig({ respond: () => redirect('http://localhost:22/') });
    const res = await missionFetch('http://localhost:3000/', r.deps);
    expect(res).toMatchObject({ ok: false, hop: 1, url: 'http://localhost:22/' });
    expect(r.calls.map((c) => c.url)).toEqual(['http://localhost:3000/']);
    expect(r.kinds()).toEqual(['network_exempt', 'tool_blocked']);
    expect(r.rows[1]?.payload).toMatchObject({ target: 'http://localhost:22/', gate: 'network' });
  });

  it('refuses a redirect from the exempt port to another private address', async () => {
    const r = rig({ respond: () => redirect('http://10.0.0.1/admin') });
    expect((await missionFetch('http://localhost:3000/', r.deps)).ok).toBe(false);
    expect(r.calls).toHaveLength(1);
  });

  it('refuses a redirect from a public host onto the declared port', async () => {
    const r = rig({ respond: () => redirect('http://localhost:3000/admin') });
    const res = await missionFetch('https://example.com/', r.deps);
    expect(res).toMatchObject({ ok: false, hop: 1 });
    expect(r.calls.map((c) => c.url)).toEqual(['https://example.com/']);
    expect(r.kinds()).toEqual(['tool_blocked']);
  });

  it('follows a redirect that stays on the declared port, one network_exempt per hop', async () => {
    const r = rig({
      respond: (url) => (url.endsWith('/next') ? new Response('done') : redirect('/next')),
    });
    const res = await missionFetch('http://localhost:3000/', r.deps);
    expect(res).toMatchObject({ ok: true, finalUrl: 'http://localhost:3000/next', hops: 1 });
    expect(r.kinds()).toEqual(['network_exempt', 'network_exempt']);
    expect(r.rows.map((x) => x.payload.hop)).toEqual([0, 1]);
  });

  it('refuses 169.254.169.254 even when it is listed, directly and through a redirect', async () => {
    const allow = ['localhost:3000', '169.254.169.254:80', 'fd00:ec2::254:80'];
    for (const url of [
      'http://169.254.169.254/latest/meta-data/',
      'http://[fd00:ec2::254]/',
      'http://[::ffff:169.254.169.254]/',
      'http://[::ffff:a9fe:a9fe]/',
      'http://[fe80::1]/',
      'http://metadata.google.internal/',
    ]) {
      const r = rig({ allow });
      const res = await missionFetch(url, r.deps);
      expect(res.ok, url).toBe(false);
      expect(r.calls, url).toEqual([]);
      expect(r.kinds(), url).toEqual(['tool_blocked']);
    }
    const viaRedirect = rig({ allow, respond: () => redirect('http://169.254.169.254/') });
    expect((await missionFetch('http://localhost:3000/', viaRedirect.deps)).ok).toBe(false);
    expect(viaRedirect.calls).toHaveLength(1);
  });

  it('refuses decimal, octal, hex and short IPv4 spellings, even of a declared entry', async () => {
    for (const url of [
      'http://2130706433:3000/',
      'http://0177.0.0.1:3000/',
      'http://0x7f.0.0.1:3000/',
      'http://0x7f000001:3000/',
      'http://127.1:3000/',
      'http://127.0.0.1.:3000/',
      'http://%31%32%37.0.0.1:3000/',
      'http://user@2130706433:3000/',
      'http:\\\\127.0.0.1:3000/',
    ]) {
      const r = rig({ allow: ['127.0.0.1:3000'] });
      const res = await missionFetch(url, r.deps);
      expect(res.ok, url).toBe(false);
      expect(r.calls, url).toEqual([]);
      expect(r.rows[0]?.payload.code, url).toBe('mission_fetch_encoded_ip');
    }
    // The canonical spelling of the same entry is the exemption.
    const ok = rig({ allow: ['127.0.0.1:3000'] });
    expect((await missionFetch('http://127.0.0.1:3000/', ok.deps)).ok).toBe(true);
  });

  it('refuses a backslash, tab, CR or LF in the authority, so no spelling hides an encoded IP', async () => {
    for (const url of [
      'http://2130706433\\@127.0.0.1:3000/',
      'http://2130706433\t@127.0.0.1:3000/',
      'http://2130706433\r@127.0.0.1:3000/',
      'http://2130706433\n@127.0.0.1:3000/',
      'http://127.0.0.1:3000\\@evil.example/',
      'http://127.0.0.1\n:3000/',
      'http://localhost\\.evil.example:3000/',
    ]) {
      const r = rig({ allow: ['127.0.0.1:3000', 'localhost:3000'] });
      const res = await missionFetch(url, r.deps);
      expect(res.ok, JSON.stringify(url)).toBe(false);
      expect(r.calls, JSON.stringify(url)).toEqual([]);
      expect(r.kinds(), JSON.stringify(url)).toEqual(['tool_blocked']);
      expect(r.rows[0]?.payload.code, JSON.stringify(url)).toBe('mission_fetch_ambiguous_url');
    }
  });

  it('refuses every request of a mission the guard refuses (grant() null), public ones too', async () => {
    const r = rig({ allow: null });
    const res = await missionFetch('https://example.com/', r.deps);
    expect(res.ok).toBe(false);
    expect(r.calls).toEqual([]);
    expect(r.rows[0]?.payload).toMatchObject({ code: 'mission_not_active', gate: 'network' });
    // No exemption row, and a bound fetch refuses the same way.
    await expect(bindMissionFetch(r.deps).fetch('https://example.com/')).rejects.toThrow(
      /mission_fetch_refused/,
    );
    expect(r.calls).toEqual([]);
  });

  it('logs the origin and the first path segment only: a secret path never reaches the audit', async () => {
    const r = rig({ allow: ['localhost:3000'] });
    await missionFetch('http://localhost:3000/hook/s3cr3t-token/x?k=v', r.deps);
    await missionFetch('http://localhost:22/hook/s3cr3t-token/x', r.deps);
    const rowsText = JSON.stringify(r.rows);
    expect(rowsText).not.toContain('s3cr3t-token');
    expect(r.rows.map((x) => x.payload.url ?? x.payload.target)).toEqual([
      'http://localhost:3000/hook/…',
      'http://localhost:22/hook/…',
    ]);
  });

  it('a declared port redirecting to another declared port is exempt on both, one row per entry', async () => {
    const r = rig({
      allow: ['localhost:3000', 'localhost:4000'],
      respond: (url) =>
        url.includes(':4000') ? new Response('b') : redirect('http://localhost:4000/'),
    });
    const res = await missionFetch('http://localhost:3000/', r.deps);
    expect(res).toMatchObject({ ok: true, finalUrl: 'http://localhost:4000/' });
    expect(r.rows.map((x) => x.payload.entry)).toEqual(['localhost:3000', 'localhost:4000']);
  });

  it('returns a 3xx with no Location as the response, not a refusal', async () => {
    const r = rig({ respond: () => new Response(null, { status: 304 }) });
    const res = await missionFetch('http://localhost:3000/', r.deps);
    expect(res).toMatchObject({ ok: true, hops: 0 });
    if (res.ok) expect(res.response.status).toBe(304);
    expect(r.kinds()).toEqual(['network_exempt']);
  });

  it('checks the resolved address: a name resolving to a private or metadata IP is refused', async () => {
    for (const address of ['10.0.0.5', '127.0.0.1', '169.254.169.254', '::1', 'fd00:ec2::254']) {
      const r = rig({ resolveHost: async () => ['93.184.216.34', address] });
      const res = await missionFetch('http://rebind.example:3000/', r.deps);
      expect(res.ok, address).toBe(false);
      expect(r.calls, address).toEqual([]);
    }
  });

  it('grants nothing without a grant, and nothing when the grant read throws', async () => {
    const none = rig({ allow: null });
    expect((await missionFetch('http://localhost:3000/', none.deps)).ok).toBe(false);
    expect(none.kinds()).toEqual(['tool_blocked']);
    const throwing = rig({
      grant: async () => {
        throw new Error('ledger closed');
      },
    });
    expect((await missionFetch('http://localhost:3000/', throwing.deps)).ok).toBe(false);
    expect(throwing.calls).toEqual([]);
  });

  it('refuses the exempt request when its network_exempt row cannot be written', async () => {
    const r = rig();
    r.deps.audit = {
      append: () => {
        throw new Error('disk full');
      },
    } as unknown as MissionFetchDeps['audit'];
    const res = await missionFetch('http://localhost:3000/', r.deps);
    expect(res).toMatchObject({ ok: false });
    expect(r.calls).toEqual([]);
  });

  it('refuses a non-http(s) scheme, first or as a redirect target, and a bad Location', async () => {
    const direct = rig();
    expect((await missionFetch('file:///etc/passwd', direct.deps)).ok).toBe(false);
    expect(direct.calls).toEqual([]);
    for (const location of ['file:///etc/passwd', 'gopher://localhost:3000/', 'http://[bad']) {
      const r = rig({ respond: () => redirect(location) });
      expect((await missionFetch('http://localhost:3000/', r.deps)).ok, location).toBe(false);
      expect(r.calls, location).toHaveLength(1);
      expect(r.kinds().at(-1), location).toBe('tool_blocked');
    }
  });

  it('stops at the hop limit, and at a smaller limit the caller asks for', async () => {
    const loop = rig({ respond: () => redirect('/again') });
    const res = await missionFetch('http://localhost:3000/', loop.deps);
    expect(res).toMatchObject({ ok: false, reason: 'exceeded 5 redirect hops; possible loop' });
    expect(loop.calls).toHaveLength(5);
    expect(loop.rows.at(-1)?.payload.code).toBe('mission_fetch_redirect_limit');

    const one = rig({ respond: () => redirect('/again') });
    const single = await missionFetch('http://localhost:3000/', one.deps, { maxRedirects: 1 });
    expect(single.ok === false && single.reason).toMatch(/redirect hops/);
    expect(one.calls).toHaveLength(1);
    // A caller cannot raise the limit.
    const many = rig({ respond: () => redirect('/again') });
    await missionFetch('http://localhost:3000/', many.deps, { maxRedirects: 50 });
    expect(many.calls).toHaveLength(5);
  });

  it('drops credential headers on a cross-origin redirect and keeps them on the same origin', async () => {
    const r = rig({
      respond: (url) =>
        url.startsWith('https://b.example') ? new Response('b') : redirect('https://b.example/x'),
    });
    const res = await missionFetch('https://a.example/', r.deps, {
      init: { headers: { authorization: 'Bearer t', cookie: 'c=1', accept: 'text/html' } },
    });
    expect(res.ok).toBe(true);
    expect(new Headers(r.calls[0]?.init?.headers).get('authorization')).toBe('Bearer t');
    const second = new Headers(r.calls[1]?.init?.headers);
    expect(second.get('authorization')).toBeNull();
    expect(second.get('cookie')).toBeNull();
    expect(second.get('accept')).toBe('text/html');
    expect(r.rows).toEqual([]);
  });

  it('honours the deployment deny list on an exempt host and never audits a public fetch', async () => {
    const denied = rig({ policy: { deny: ['localhost'] } });
    expect((await missionFetch('http://localhost:3000/', denied.deps)).ok).toBe(false);
    expect(denied.calls).toEqual([]);
    const open = rig();
    expect((await missionFetch('https://example.com/', open.deps)).ok).toBe(true);
    expect(open.rows).toEqual([]);
  });
});

describe('bindMissionFetch', () => {
  it('fetch: resolves the response, throws on a refusal, ignores `redirect`', async () => {
    const r = rig({
      respond: (url) => (url.endsWith('/next') ? new Response('n') : redirect('/next')),
    });
    const bound = bindMissionFetch(r.deps);
    const res = await bound.fetch('http://localhost:3000/', { method: 'GET', redirect: 'follow' });
    expect(await res.text()).toBe('n');
    expect(r.calls.every((c) => c.init?.redirect === 'manual')).toBe(true);
    await expect(bound.fetch(new URL('http://localhost:22/'))).rejects.toThrow(
      /^mission_fetch_refused: /,
    );
    await expect(bound.fetch(new Request('http://localhost:3000/'))).rejects.toThrow(TypeError);
  });

  it('safeFetch: a caller-supplied policy, fetchImpl or resolver cannot widen the floor', async () => {
    const r = rig();
    const bound = bindMissionFetch(r.deps);
    let foreign = 0;
    const res = await bound.safeFetch('http://10.0.0.1/', {
      policy: { allow_private_urls: true, allow: ['*'] },
      fetchImpl: (async () => {
        foreign++;
        return new Response('x');
      }) as typeof fetch,
      resolveHost: async () => ['93.184.216.34'],
    });
    expect(res.ok).toBe(false);
    expect(foreign).toBe(0);
    const undeclared = await bound.safeFetch('http://localhost:22/', {
      policy: { allow_private_urls: true },
    });
    expect(undeclared.ok).toBe(false);
    expect(r.calls).toEqual([]);
  });
});

describe('missionFetch on real sockets (the pinned production path)', () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))));
  });
  async function listen(handler: Parameters<typeof createServer>[1]): Promise<number> {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    return (server.address() as AddressInfo).port;
  }
  const real = (allow: string[]) => {
    const r = rig({ allow });
    // No seams: safeFetch resolves with node:dns and issues the request itself, pinned to the
    // addresses it validated.
    delete r.deps.fetchImpl;
    delete r.deps.resolveHost;
    return r;
  };

  it('reaches the declared port over loopback without trusting DNS for `localhost`', async () => {
    const port = await listen((_req, res) => res.end('hello'));
    const r = real([`localhost:${port}`]);
    // A resolver that lies about `localhost` is never consulted for the exempt hop.
    r.deps.resolveHost = async () => ['10.9.9.9'];
    const res = await missionFetch(`http://localhost:${port}/`, r.deps);
    expect(res.ok).toBe(true);
    if (res.ok) expect(await res.response.text()).toBe('hello');
    expect(r.kinds()).toEqual(['network_exempt']);
  });

  it('never connects to an undeclared loopback port a declared one redirects to', async () => {
    let hits = 0;
    const other = await listen((_req, res) => {
      hits++;
      res.end('secret');
    });
    const port = await listen((_req, res) => {
      res.writeHead(302, { location: `http://localhost:${other}/` });
      res.end();
    });
    const r = real([`localhost:${port}`]);
    const res = await missionFetch(`http://localhost:${port}/`, r.deps);
    expect(res.ok).toBe(false);
    expect(hits).toBe(0);
    expect(r.kinds()).toEqual(['network_exempt', 'tool_blocked']);
  });

  it('reports a dead declared port as a transport failure, not a refusal', async () => {
    const port = await listen((_req, res) => res.end());
    await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))));
    const r = real([`127.0.0.1:${port}`]);
    const res = await missionFetch(`http://127.0.0.1:${port}/`, r.deps);
    expect(res.ok === false && res.reason).toMatch(/^fetch failed: /);
    expect(r.kinds()).toEqual(['network_exempt']);
  });
});
