import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { serve } from '../lines';
import { createDesktopd } from '../server';
import { HOME, make } from './desktopd-make';
import { harness, isRecord } from './harness';

describe('desktopd ops', () => {
  it('hello returns the protocol version and screen size', async () => {
    const { d } = make();
    const r = await d.handle({ v: 1, id: 7, op: 'hello' });
    expect(r).toMatchObject({
      id: 7,
      ok: true,
      v: 1,
      daemon: 'desktopd',
      screen: { width: 1280, height: 800 },
      eval: false,
    });
  });

  it('refuses a request with the wrong protocol version', async () => {
    const { d } = make();
    expect(await d.handle({ v: 2, id: 1, op: 'hello' })).toMatchObject({
      ok: false,
      code: 'input_invalid',
    });
  });

  it('refuses an unknown op', async () => {
    const { d } = make();
    expect(await d.handle({ v: 1, id: 1, op: 'rm_rf' })).toMatchObject({
      id: 1,
      ok: false,
      code: 'unknown_op',
    });
  });

  describe('proxy ops', () => {
    it('are unknown unless desktopd was started with --proxy', async () => {
      const { d } = make();
      expect(await d.handle({ v: 1, id: 1, op: 'proxy_accept', stream: 1 })).toMatchObject({
        ok: false,
        code: 'unknown_op',
      });
    });

    it('dispatch to the proxy when it is enabled', async () => {
      const h = harness();
      const seen: unknown[] = [];
      const d = createDesktopd({
        run: h.run,
        fs: h.fs,
        now: h.now,
        sleep: h.sleep,
        evalEnabled: false,
        tmpDir: '/tmp',
        homeDir: HOME,
        proxyOps: {
          proxy_close: async (args) => {
            seen.push(args.stream);
            return {};
          },
        },
      });
      expect(await d.handle({ v: 1, id: 2, op: 'proxy_close', stream: 5 })).toEqual({
        id: 2,
        ok: true,
      });
      expect(seen).toEqual([5]);
    });
  });
});

describe('desktopd stdio loop', () => {
  async function drive(lines: Array<string | Buffer>, maxLineBytes?: number) {
    const { d } = make();
    const input = new PassThrough();
    const output = new PassThrough();
    const out: string[] = [];
    output.on('data', (c: Buffer) => out.push(c.toString()));
    const done = serve(input, output, d, maxLineBytes === undefined ? {} : { maxLineBytes });
    for (const l of lines) input.write(l);
    input.end();
    await done;
    return out
      .join('')
      .split('\n')
      .filter((l) => l.length > 0)
      .map((l): Record<string, unknown> => {
        const parsed: unknown = JSON.parse(l);
        if (!isRecord(parsed)) throw new Error(`reply is not an object: ${l}`);
        return parsed;
      });
  }

  it('answers one JSON reply per line, in order', async () => {
    const replies = await drive([
      '{"v":1,"id":1,"op":"hello"}\n{"v":1,"id":2,"op":"nope"}\n',
      '{"v":1,"id":3,"op":"hello"}\n',
    ]);
    expect(replies.map((r) => r.id)).toEqual([1, 2, 3]);
    expect(replies[1]).toMatchObject({ ok: false, code: 'unknown_op' });
  });

  it('replies input_invalid to malformed JSON and keeps running', async () => {
    const replies = await drive(['not json\n', '{"v":1,"id":9,"op":"hello"}\n']);
    expect(replies[0]).toMatchObject({ id: null, ok: false, code: 'input_invalid' });
    expect(replies[1]).toMatchObject({ id: 9, ok: true });
  });

  it('handles a request split across chunks', async () => {
    const replies = await drive(['{"v":1,"id":4,', '"op":"hello"}', '\n']);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ id: 4, ok: true });
  });

  it('refuses a line over 8 MB with too_large and keeps running', async () => {
    const big = `{"v":1,"id":5,"op":"type","text":"${'a'.repeat(8 * 1024 * 1024 + 16)}"}\n`;
    const replies = await drive([Buffer.from(big), '{"v":1,"id":6,"op":"hello"}\n']);
    expect(replies[0]).toMatchObject({ id: null, ok: false, code: 'too_large' });
    expect(replies[1]).toMatchObject({ id: 6, ok: true });
    expect(replies).toHaveLength(2);
  });
});
