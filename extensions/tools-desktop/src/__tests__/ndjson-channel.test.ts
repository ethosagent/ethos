import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { DesktopError } from '../errors';

const codeOf = (e: unknown): string | undefined =>
  e instanceof DesktopError ? e.desktopCode : undefined;

import { createNdjsonChannel } from '../host/ndjson-channel';

function rig(opts: { timeoutMs?: number; maxLineBytes?: number } = {}) {
  const toDaemon = new PassThrough();
  const fromDaemon = new PassThrough();
  const written: Array<Record<string, unknown>> = [];
  let buf = '';
  toDaemon.on('data', (c: Buffer) => {
    buf += c.toString();
    let i = buf.indexOf('\n');
    while (i !== -1) {
      const parsed: unknown = JSON.parse(buf.slice(0, i));
      if (typeof parsed === 'object' && parsed !== null) written.push({ ...parsed });
      buf = buf.slice(i + 1);
      i = buf.indexOf('\n');
    }
  });
  const closed: string[] = [];
  const channel = createNdjsonChannel({
    input: fromDaemon,
    output: toDaemon,
    defaultTimeoutMs: opts.timeoutMs ?? 5000,
    ...(opts.maxLineBytes === undefined ? {} : { maxLineBytes: opts.maxLineBytes }),
    onClose: () => closed.push('closed'),
  });
  const reply = (r: Record<string, unknown>) => fromDaemon.write(`${JSON.stringify(r)}\n`);
  const tick = () => new Promise<void>((r) => setImmediate(r));
  return { channel, written, reply, fromDaemon, toDaemon, closed, tick };
}

describe('NdjsonChannel', () => {
  it('sends {v:1,id,op,...} without the host-only timeoutMs and resolves on the matching reply', async () => {
    const r = rig();
    const p = r.channel.request<{ title: string }>({ op: 'active_window', timeoutMs: 1000 });
    await r.tick();
    expect(r.written).toHaveLength(1);
    expect(r.written[0]).toMatchObject({ v: 1, op: 'active_window' });
    expect(r.written[0]).not.toHaveProperty('timeoutMs');
    r.reply({ id: r.written[0]?.id, ok: true, title: 'xterm' });
    await expect(p).resolves.toMatchObject({ title: 'xterm' });
  });

  it('matches out-of-order replies by id', async () => {
    const r = rig();
    const a = r.channel.request<{ n: number }>({ op: 'hello' });
    const b = r.channel.request<{ n: number }>({ op: 'hello' });
    await r.tick();
    const [ra, rb] = r.written;
    r.reply({ id: rb?.id, ok: true, n: 2 });
    r.reply({ id: ra?.id, ok: true, n: 1 });
    await expect(a).resolves.toMatchObject({ n: 1 });
    await expect(b).resolves.toMatchObject({ n: 2 });
  });

  it('maps an error reply to a DesktopError carrying the daemon code', async () => {
    const r = rig();
    const p = r.channel.request({ op: 'type', text: 'x' });
    await r.tick();
    r.reply({ id: r.written[0]?.id, ok: false, code: 'input_invalid', error: 'bad text' });
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DesktopError);
    expect(codeOf(err)).toBe('input_invalid');
    expect(err instanceof DesktopError ? err.cause : '').toContain('bad text');
  });

  it('rejects with a timeout DesktopError and ignores the late reply', async () => {
    const r = rig({ timeoutMs: 20 });
    const p = r.channel.request({ op: 'hello' });
    await r.tick();
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DesktopError);
    expect(codeOf(err)).toBe('timeout');
    r.reply({ id: r.written[0]?.id, ok: true });
    await r.tick();
    const next = r.channel.request({ op: 'hello' });
    await r.tick();
    r.reply({ id: r.written[1]?.id, ok: true, fine: true });
    await expect(next).resolves.toMatchObject({ fine: true });
  });

  it('honours a per-request timeoutMs over the default', async () => {
    const r = rig({ timeoutMs: 5000 });
    const err = await r.channel.request({ op: 'ocr', timeoutMs: 15 }).catch((e: unknown) => e);
    expect(codeOf(err)).toBe('timeout');
  });

  it('rejects an already-aborted signal without writing anything', async () => {
    const r = rig();
    const ac = new AbortController();
    ac.abort();
    const err = await r.channel.request({ op: 'hello' }, ac.signal).catch((e: unknown) => e);
    expect(codeOf(err)).toBe('aborted');
    await r.tick();
    expect(r.written).toHaveLength(0);
  });

  it('rejects on abort mid-flight and sends nothing further', async () => {
    const r = rig();
    const ac = new AbortController();
    const p = r.channel.request({ op: 'settle' }, ac.signal);
    await r.tick();
    expect(r.written).toHaveLength(1);
    ac.abort();
    const err = await p.catch((e: unknown) => e);
    expect(codeOf(err)).toBe('aborted');
    await r.tick();
    expect(r.written).toHaveLength(1);
  });

  it('buffers a partial line until the newline arrives', async () => {
    const r = rig();
    const p = r.channel.request<{ ok: boolean }>({ op: 'hello' });
    await r.tick();
    const full = `${JSON.stringify({ id: r.written[0]?.id, ok: true, v: 1 })}\n`;
    r.fromDaemon.write(full.slice(0, 7));
    await r.tick();
    r.fromDaemon.write(full.slice(7));
    await expect(p).resolves.toMatchObject({ v: 1 });
  });

  it('closes the channel when a line exceeds the cap and rejects pending requests', async () => {
    const r = rig({ maxLineBytes: 64 });
    const p = r.channel.request({ op: 'hello' });
    await r.tick();
    r.fromDaemon.write('x'.repeat(200));
    const err = await p.catch((e: unknown) => e);
    expect(codeOf(err)).toBe('too_large');
    expect(r.closed).toHaveLength(1);
    const later = await r.channel.request({ op: 'hello' }).catch((e: unknown) => e);
    expect(codeOf(later)).toBe('channel_closed');
  });

  it('rejects pending requests when the child exits', async () => {
    const r = rig();
    const p = r.channel.request({ op: 'hello' });
    await r.tick();
    r.fromDaemon.end();
    const err = await p.catch((e: unknown) => e);
    expect(codeOf(err)).toBe('channel_closed');
    expect(r.closed).toHaveLength(1);
  });

  it('close() rejects pending requests and calls onClose once', async () => {
    const r = rig();
    const p = r.channel.request({ op: 'hello' });
    await r.tick();
    await r.channel.close();
    await r.channel.close();
    expect(codeOf(await p.catch((e: unknown) => e))).toBe('channel_closed');
    expect(r.closed).toHaveLength(1);
  });

  describe('proxy events from desktopd', () => {
    it('dispatches proxy_open, proxy_data and proxy_close to the registered hooks, in order', async () => {
      const r = rig();
      const seen: string[] = [];
      r.channel.onProxyOpen?.((q) => seen.push(`open:${q.streamId}:${q.host}:${q.port}`));
      r.channel.onProxyData?.((id, data) => seen.push(`data:${id}:${data.toString('utf8')}`));
      r.channel.onProxyClose?.((id) => seen.push(`close:${id}`));
      r.reply({ evt: 'proxy_open', stream: 3, host: 'example.com', port: 443 });
      r.reply({ evt: 'proxy_data', stream: 3, data: Buffer.from('hi').toString('base64') });
      r.reply({ evt: 'proxy_data', stream: 3, data: Buffer.from('there').toString('base64') });
      r.reply({ evt: 'proxy_close', stream: 3 });
      await r.tick();
      expect(seen).toEqual(['open:3:example.com:443', 'data:3:hi', 'data:3:there', 'close:3']);
    });

    it('treats a malformed proxy event as stray and keeps the channel open', async () => {
      const strays: string[] = [];
      const toDaemon = new PassThrough();
      const fromDaemon = new PassThrough();
      const channel = createNdjsonChannel({
        input: fromDaemon,
        output: toDaemon,
        onStray: (l) => strays.push(l),
      });
      channel.onProxyOpen?.(() => strays.push('SHOULD NOT OPEN'));
      fromDaemon.write(`${JSON.stringify({ evt: 'proxy_open', stream: 'x', host: 1 })}\n`);
      fromDaemon.write(`${JSON.stringify({ evt: 'nope' })}\n`);
      await new Promise((res) => setImmediate(res));
      expect(strays).toHaveLength(2);
      expect(strays.join()).not.toContain('SHOULD NOT OPEN');
      await expect(channel.close()).resolves.toBeUndefined();
    });
  });
});
