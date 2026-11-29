import { Duplex } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createEgressRelay, MAX_PROXY_STREAMS } from '../egress';
import type { DesktopChannel, DesktopOp, ProxyOpenRequest } from '../host/types';

const tick = () => new Promise<void>((r) => setTimeout(r, 5));

function fakeChannel() {
  const sent: DesktopOp[] = [];
  let open: (req: ProxyOpenRequest) => void = () => undefined;
  let data: (id: number, d: Buffer) => void = () => undefined;
  let close: (id: number) => void = () => undefined;
  const channel: DesktopChannel = {
    async request<T>(op: DesktopOp): Promise<T> {
      sent.push(op);
      return {} as T;
    },
    onProxyOpen: (cb) => {
      open = cb;
    },
    onProxyData: (cb) => {
      data = cb;
    },
    onProxyClose: (cb) => {
      close = cb;
    },
    async close() {},
  };
  return {
    channel,
    sent,
    open: (host: string, streamId: number, port = 443) => open({ host, port, streamId }),
    data: (id: number, s: string) => data(id, Buffer.from(s)),
    dataBytes: (id: number, b: Buffer) => data(id, b),
    close: (id: number) => close(id),
    ops: (name: string) => sent.filter((o) => o.op === name),
  };
}

/** An upstream Duplex: writes are recorded, reads are whatever the test pushes. */
function fakeUpstream() {
  const written: string[] = [];
  const duplex = new Duplex({
    read() {},
    write(chunk: Buffer, _enc, cb) {
      written.push(chunk.toString());
      cb();
    },
  });
  return {
    duplex,
    written,
    push: (s: string) => duplex.push(Buffer.from(s)),
    end: () => duplex.push(null),
  };
}

const publicDns = async () => ['93.184.216.34'];

describe('createEgressRelay', () => {
  it('opens an allowed host: connects to the validated address and accepts the stream', async () => {
    const f = fakeChannel();
    const connects: Array<{ host: string; port: number }> = [];
    const up = fakeUpstream();
    createEgressRelay({
      channel: f.channel,
      policy: { allow: ['example.com'] },
      resolveHost: publicDns,
      connect: async (addr) => {
        connects.push(addr);
        return up.duplex;
      },
    });
    f.open('example.com', 1);
    await tick();
    expect(connects).toEqual([{ host: '93.184.216.34', port: 443 }]);
    expect(f.ops('proxy_accept')).toEqual([{ op: 'proxy_accept', stream: 1 }]);
    expect(f.ops('proxy_refuse')).toEqual([]);
  });

  it('refuses a host outside the allowlist with proxy_refused and the reason', async () => {
    const f = fakeChannel();
    createEgressRelay({
      channel: f.channel,
      policy: { allow: ['example.com'] },
      resolveHost: publicDns,
      connect: async () => fakeUpstream().duplex,
    });
    f.open('example.org', 2);
    await tick();
    const refuse = f.ops('proxy_refuse')[0];
    expect(refuse).toMatchObject({ op: 'proxy_refuse', stream: 2 });
    expect(String(refuse?.reason)).toMatch(
      /proxy_refused: .*example\.org.*not on the personality allowlist/,
    );
  });

  it('always refuses the cloud-metadata address, even with allow_private_urls', async () => {
    const f = fakeChannel();
    createEgressRelay({
      channel: f.channel,
      policy: { allow_private_urls: true },
      resolveHost: publicDns,
      connect: async () => fakeUpstream().duplex,
    });
    f.open('169.254.169.254', 3, 80);
    await tick();
    expect(String(f.ops('proxy_refuse')[0]?.reason)).toMatch(/cloud-metadata/);
  });

  it.each(['::ffff:169.254.169.254', '::ffff:a9fe:a9fe', '::ffff:100.100.100.200'])(
    'refuses the IPv6-embedded metadata address %s even with allow_private_urls (DSK-004)',
    async (host) => {
      const f = fakeChannel();
      createEgressRelay({
        channel: f.channel,
        policy: { allow_private_urls: true },
        resolveHost: publicDns,
        connect: async () => fakeUpstream().duplex,
      });
      f.open(host, 1, 80);
      await tick();
      expect(String(f.ops('proxy_refuse')[0]?.reason)).toMatch(/cloud-metadata/);
    },
  );

  it('refuses a private IP unless allow_private_urls is set', async () => {
    const denied = fakeChannel();
    createEgressRelay({
      channel: denied.channel,
      policy: {},
      resolveHost: publicDns,
      connect: async () => fakeUpstream().duplex,
    });
    denied.open('10.0.0.5', 1, 80);
    await tick();
    expect(String(denied.ops('proxy_refuse')[0]?.reason)).toMatch(/private\/reserved/);

    const allowed = fakeChannel();
    const connects: string[] = [];
    createEgressRelay({
      channel: allowed.channel,
      policy: { allow_private_urls: true },
      resolveHost: publicDns,
      connect: async (a) => {
        connects.push(a.host);
        return fakeUpstream().duplex;
      },
    });
    allowed.open('10.0.0.5', 1, 80);
    await tick();
    expect(connects).toEqual(['10.0.0.5']);
    expect(allowed.ops('proxy_accept')).toHaveLength(1);
  });

  it('refuses DNS rebinding: a public name that resolves to a private address', async () => {
    const f = fakeChannel();
    createEgressRelay({
      channel: f.channel,
      policy: {},
      resolveHost: async () => ['127.0.0.1'],
      connect: async () => fakeUpstream().duplex,
    });
    f.open('rebind.example.com', 4);
    await tick();
    expect(String(f.ops('proxy_refuse')[0]?.reason)).toMatch(
      /resolves to private IP '127\.0\.0\.1'/,
    );
  });

  it('refuses a name that does not resolve (nothing validated to connect to)', async () => {
    const f = fakeChannel();
    createEgressRelay({
      channel: f.channel,
      policy: {},
      resolveHost: async () => {
        throw new Error('ENOTFOUND');
      },
      connect: async () => fakeUpstream().duplex,
    });
    f.open('nope.example.com', 5);
    await tick();
    expect(String(f.ops('proxy_refuse')[0]?.reason)).toMatch(/did not resolve/);
  });

  it(`caps concurrent streams at ${MAX_PROXY_STREAMS}`, async () => {
    const f = fakeChannel();
    createEgressRelay({
      channel: f.channel,
      policy: {},
      resolveHost: publicDns,
      connect: async () => fakeUpstream().duplex,
    });
    for (let i = 1; i <= MAX_PROXY_STREAMS; i++) f.open('example.com', i);
    await tick();
    expect(f.ops('proxy_accept')).toHaveLength(MAX_PROXY_STREAMS);
    f.open('example.com', 999);
    await tick();
    expect(String(f.ops('proxy_refuse')[0]?.reason)).toMatch(/too many concurrent/);
    f.close(1);
    await tick();
    f.open('example.com', 1000);
    await tick();
    expect(f.ops('proxy_accept')).toHaveLength(MAX_PROXY_STREAMS + 1);
  });

  it('relays bytes in order in both directions and closes both ends', async () => {
    const f = fakeChannel();
    const up = fakeUpstream();
    createEgressRelay({
      channel: f.channel,
      policy: {},
      resolveHost: publicDns,
      connect: async () => up.duplex,
    });
    f.open('example.com', 7);
    await tick();
    f.data(7, 'one ');
    f.data(7, 'two ');
    f.data(7, 'three');
    await tick();
    expect(up.written.join('')).toBe('one two three');

    up.push('a');
    up.push('b');
    up.push('c');
    await tick();
    const fromUpstream = f
      .ops('proxy_data')
      .map((o) => Buffer.from(String(o.data), 'base64').toString());
    expect(fromUpstream.join('')).toBe('abc');
    expect(f.ops('proxy_data').every((o) => o.stream === 7)).toBe(true);

    up.end();
    await tick();
    expect(f.ops('proxy_close')).toEqual([{ op: 'proxy_close', stream: 7 }]);
  });

  it.each([22, 25, 3306, 8080])('refuses port %i: only 443 and 80 are tunnelled', async (port) => {
    const f = fakeChannel();
    const connects: unknown[] = [];
    createEgressRelay({
      channel: f.channel,
      policy: {},
      resolveHost: publicDns,
      connect: async (a) => {
        connects.push(a);
        return fakeUpstream().duplex;
      },
    });
    f.open('example.com', 1, port);
    await tick();
    expect(connects).toEqual([]);
    expect(String(f.ops('proxy_refuse')[0]?.reason)).toContain(`port ${port}`);
  });

  it('allows port 80 as well as 443', async () => {
    const f = fakeChannel();
    createEgressRelay({
      channel: f.channel,
      policy: {},
      resolveHost: publicDns,
      connect: async () => fakeUpstream().duplex,
    });
    f.open('example.com', 1, 80);
    await tick();
    expect(f.ops('proxy_accept')).toHaveLength(1);
  });

  it('closes a stream whose upstream stops draining instead of buffering without bound (DSK-005)', async () => {
    const f = fakeChannel();
    let destroyed = false;
    const stalled = new Duplex({
      read() {},
      write() {
        // never calls back: everything written stays buffered
      },
      destroy(err, cb) {
        destroyed = true;
        cb(err);
      },
    });
    createEgressRelay({
      channel: f.channel,
      policy: {},
      resolveHost: publicDns,
      connect: async () => stalled,
    });
    f.open('example.com', 3);
    await tick();
    const chunk = Buffer.alloc(256 * 1024, 1);
    for (let i = 0; i < 8; i++) f.dataBytes(3, chunk);
    await tick();
    expect(destroyed).toBe(true);
    expect(f.ops('proxy_close')).toEqual([{ op: 'proxy_close', stream: 3 }]);
  });

  it('reports each decision through onDecision', async () => {
    const f = fakeChannel();
    const seen: string[] = [];
    createEgressRelay({
      channel: f.channel,
      policy: { allow: ['example.com'] },
      resolveHost: publicDns,
      connect: async () => fakeUpstream().duplex,
      onDecision: (d) => seen.push(`${d.allowed ? 'allow' : 'refuse'}:${d.host}`),
    });
    f.open('example.com', 1);
    f.open('example.org', 2);
    await tick();
    expect(seen.sort()).toEqual(['allow:example.com', 'refuse:example.org']);
  });

  it('refuses when the upstream connect fails', async () => {
    const f = fakeChannel();
    createEgressRelay({
      channel: f.channel,
      policy: {},
      resolveHost: publicDns,
      connect: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    f.open('example.com', 1);
    await tick();
    expect(String(f.ops('proxy_refuse')[0]?.reason)).toMatch(/connect failed: ECONNREFUSED/);
  });
});
