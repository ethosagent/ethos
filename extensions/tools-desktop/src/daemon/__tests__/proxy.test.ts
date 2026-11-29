import { connect, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createProxy, type Proxy as DesktopProxy } from '../ops/proxy';

type Evt = Record<string, unknown>;

let proxy: DesktopProxy | undefined;
const sockets: Socket[] = [];

afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  await proxy?.close();
  proxy = undefined;
});

async function rig() {
  const events: Evt[] = [];
  proxy = createProxy({ emit: (e) => events.push(e), host: '127.0.0.1', port: 0 });
  const port = await proxy.listen();
  const client = (): { sock: Socket; got: () => string } => {
    const sock = connect(port, '127.0.0.1');
    sockets.push(sock);
    let buf = '';
    sock.on('data', (c) => {
      buf += c.toString('latin1');
    });
    return { sock, got: () => buf };
  };
  const waitFor = async (pred: () => boolean): Promise<void> => {
    for (let i = 0; i < 200; i++) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('timed out waiting for condition');
  };
  const op = (name: string, args: Evt) => proxy?.ops[name]?.(args);
  return { events, client, waitFor, op };
}

const b64 = (s: string) => Buffer.from(s).toString('base64');

describe('desktopd proxy listener', () => {
  it('turns CONNECT into a proxy_open event and holds the client until the host answers', async () => {
    const r = await rig();
    const c = r.client();
    c.sock.write('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n');
    await r.waitFor(() => r.events.length > 0);
    expect(r.events[0]).toMatchObject({ evt: 'proxy_open', host: 'example.com', port: 443 });
    expect(c.got()).toBe('');
  });

  it('answers 200 on proxy_accept, then relays bytes both ways in order', async () => {
    const r = await rig();
    const c = r.client();
    c.sock.write('CONNECT example.com:443 HTTP/1.1\r\n\r\n');
    await r.waitFor(() => r.events.length > 0);
    const stream = r.events[0]?.stream;
    await r.op('proxy_accept', { stream });
    await r.waitFor(() => c.got().includes('200 Connection Established'));

    c.sock.write('hello ');
    c.sock.write('world');
    await r.waitFor(() =>
      r.events
        .filter((e) => e.evt === 'proxy_data')
        .map((e) => Buffer.from(String(e.data), 'base64').toString())
        .join('')
        .includes('hello world'),
    );

    await r.op('proxy_data', { stream, data: b64('one ') });
    await r.op('proxy_data', { stream, data: b64('two') });
    await r.waitFor(() => c.got().endsWith('one two'));
  });

  it('answers 403 with the reason on proxy_refuse and closes', async () => {
    const r = await rig();
    const c = r.client();
    c.sock.write('CONNECT example.org:443 HTTP/1.1\r\n\r\n');
    await r.waitFor(() => r.events.length > 0);
    await r.op('proxy_refuse', {
      stream: r.events[0]?.stream,
      reason: 'proxy_refused: not allowed',
    });
    await r.waitFor(() => c.got().includes('403 Forbidden'));
    expect(c.got()).toContain('proxy_refused: not allowed');
  });

  it('emits proxy_close when the client hangs up, and ends the client on proxy_close', async () => {
    const r = await rig();
    const a = r.client();
    a.sock.write('CONNECT example.com:443 HTTP/1.1\r\n\r\n');
    await r.waitFor(() => r.events.length > 0);
    await r.op('proxy_accept', { stream: r.events[0]?.stream });
    a.sock.end();
    await r.waitFor(() => r.events.some((e) => e.evt === 'proxy_close'));

    const b = r.client();
    let ended = false;
    b.sock.on('end', () => {
      ended = true;
    });
    b.sock.write('CONNECT example.com:80 HTTP/1.1\r\n\r\n');
    await r.waitFor(() => r.events.filter((e) => e.evt === 'proxy_open').length === 2);
    const second = r.events.filter((e) => e.evt === 'proxy_open')[1];
    await r.op('proxy_accept', { stream: second?.stream });
    await r.op('proxy_close', { stream: second?.stream });
    await r.waitFor(() => ended);
  });

  it('parses bracketed IPv6 CONNECT targets', async () => {
    const r = await rig();
    const c = r.client();
    c.sock.write('CONNECT [2001:db8::1]:8443 HTTP/1.1\r\n\r\n');
    await r.waitFor(() => r.events.length > 0);
    expect(r.events[0]).toMatchObject({ host: '2001:db8::1', port: 8443 });
  });

  it('forwards a plain-http absolute-form request as a tunnel and replays the head after accept', async () => {
    const r = await rig();
    const c = r.client();
    const head = 'GET http://example.com/x HTTP/1.1\r\nHost: example.com\r\n\r\n';
    c.sock.write(head);
    await r.waitFor(() => r.events.length > 0);
    expect(r.events[0]).toMatchObject({ evt: 'proxy_open', host: 'example.com', port: 80 });
    await r.op('proxy_accept', { stream: r.events[0]?.stream });
    await r.waitFor(() => r.events.some((e) => e.evt === 'proxy_data'));
    const replayed = Buffer.from(
      String(r.events.find((e) => e.evt === 'proxy_data')?.data),
      'base64',
    ).toString();
    expect(replayed).toBe(head);
    expect(c.got()).toBe('');
  });

  it.each([
    ['garbage\r\n\r\n', '400'],
    ['CONNECT example.com HTTP/1.1\r\n\r\n', '400'],
    ['CONNECT example.com:99999 HTTP/1.1\r\n\r\n', '400'],
    ['POST /relative HTTP/1.1\r\n\r\n', '405'],
  ])('rejects %j with %s without contacting the host', async (head, status) => {
    const r = await rig();
    const c = r.client();
    c.sock.write(head);
    await r.waitFor(() => c.got().includes(status));
    expect(r.events).toEqual([]);
  });

  it('closes a client whose head never ends within the size cap', async () => {
    const r = await rig();
    const c = r.client();
    c.sock.write(`CONNECT example.com:443 HTTP/1.1\r\nX: ${'a'.repeat(20_000)}`);
    await r.waitFor(() => c.got().includes('431'));
  });

  it('ignores ops for unknown streams (a race after close)', async () => {
    const r = await rig();
    await expect(r.op('proxy_data', { stream: 42, data: b64('x') })).resolves.toEqual({});
    await expect(r.op('proxy_close', { stream: 42 })).resolves.toEqual({});
  });

  it('rejects malformed op arguments with input_invalid', async () => {
    const r = await rig();
    await expect(r.op('proxy_accept', { stream: 'x' })).rejects.toMatchObject({
      code: 'input_invalid',
    });
    await expect(r.op('proxy_data', { stream: 1, data: '!!!' })).rejects.toMatchObject({
      code: 'input_invalid',
    });
  });
});
