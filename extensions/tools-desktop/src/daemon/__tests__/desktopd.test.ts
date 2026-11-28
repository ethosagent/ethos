import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { serve } from '../lines';
import { createDesktopd } from '../server';
import { fakePng, type Harness, harness, isRecord, num, sha256 } from './harness';

const HOME = '/home/ethos';

function make(opts: { evalEnabled?: boolean } = {}) {
  const h = harness();
  const d = createDesktopd({
    run: h.run,
    fs: h.fs,
    now: h.now,
    sleep: h.sleep,
    evalEnabled: opts.evalEnabled ?? false,
    tmpDir: '/tmp',
    homeDir: HOME,
  });
  return { h, d };
}

const lastXdotool = (h: Harness) => [...h.calls].reverse().find((c) => c.binary === 'xdotool');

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

  describe('pointer', () => {
    it('click produces the xdotool argv with --repeat count and button', async () => {
      const { h, d } = make();
      const r = await d.handle({
        v: 1,
        id: 1,
        op: 'pointer',
        action: 'click',
        x: 10,
        y: 20,
        button: 'right',
        count: 2,
      });
      expect(r.ok).toBe(true);
      expect(lastXdotool(h)?.argv).toEqual([
        'mousemove',
        '10',
        '20',
        'click',
        '--repeat',
        '2',
        '3',
      ]);
    });

    it('click holds modifier keys around the click and refuses unknown ones', async () => {
      const { h, d } = make();
      await d.handle({
        v: 1,
        id: 1,
        op: 'pointer',
        action: 'click',
        x: 1,
        y: 2,
        modifiers: ['ctrl', 'shift'],
      });
      expect(lastXdotool(h)?.argv).toEqual([
        'keydown',
        'ctrl',
        'keydown',
        'shift',
        'mousemove',
        '1',
        '2',
        'click',
        '--repeat',
        '1',
        '1',
        'keyup',
        'shift',
        'keyup',
        'ctrl',
      ]);
      const bad = await d.handle({
        v: 1,
        id: 2,
        op: 'pointer',
        action: 'click',
        x: 1,
        y: 2,
        modifiers: ['Return'],
      });
      expect(bad.ok).toBe(false);
    });

    it('defaults to a single left click', async () => {
      const { h, d } = make();
      await d.handle({ v: 1, id: 1, op: 'pointer', action: 'click', x: 1, y: 2 });
      expect(lastXdotool(h)?.argv).toEqual(['mousemove', '1', '2', 'click', '--repeat', '1', '1']);
    });

    it('move, down and up', async () => {
      const { h, d } = make();
      await d.handle({ v: 1, id: 1, op: 'pointer', action: 'move', x: 5, y: 6 });
      expect(lastXdotool(h)?.argv).toEqual(['mousemove', '5', '6']);
      await d.handle({ v: 1, id: 2, op: 'pointer', action: 'down', button: 1 });
      expect(lastXdotool(h)?.argv).toEqual(['mousedown', '1']);
      await d.handle({ v: 1, id: 3, op: 'pointer', action: 'up', button: 1 });
      expect(lastXdotool(h)?.argv).toEqual(['mouseup', '1']);
    });

    it('refuses out-of-screen coordinates, bad counts and bad buttons without running xdotool', async () => {
      const { h, d } = make();
      for (const bad of [
        { action: 'click', x: 1280, y: 0 },
        { action: 'click', x: -1, y: 0 },
        { action: 'click', x: 1.5, y: 0 },
        { action: 'click', x: 0, y: 0, count: 4 },
        { action: 'click', x: 0, y: 0, button: 'back' },
        { action: 'click', x: 0, y: 0, button: 'toString' },
        { action: 'click', x: 0, y: 0, button: '__proto__' },
        { action: 'wiggle', x: 0, y: 0 },
        { action: 'click', x: 0 },
      ]) {
        const r = await d.handle({ v: 1, id: 1, op: 'pointer', ...bad });
        expect(r, JSON.stringify(bad)).toMatchObject({ ok: false, code: 'input_invalid' });
      }
      expect(h.calls.filter((c) => c.argv.includes('mousemove'))).toHaveLength(0);
    });
  });

  it('drag moves, presses, moves through a midpoint and releases in one xdotool call', async () => {
    const { h, d } = make();
    const r = await d.handle({
      v: 1,
      id: 1,
      op: 'drag',
      from: { x: 100, y: 100 },
      to: { x: 300, y: 200 },
    });
    expect(r.ok).toBe(true);
    const argv = lastXdotool(h)?.argv ?? [];
    expect(argv.slice(0, 3)).toEqual(['mousemove', '100', '100']);
    expect(argv).toContain('mousedown');
    expect(argv.slice(-2)).toEqual(['mouseup', '1']);
    expect(argv).toContain('200');
    expect(argv).toContain('150');
  });

  it('scroll maps dy/dx to buttons 4-7 with a repeat count', async () => {
    const { h, d } = make();
    await d.handle({ v: 1, id: 1, op: 'scroll', x: 50, y: 60, dy: 3 });
    expect(lastXdotool(h)?.argv).toEqual(['mousemove', '50', '60', 'click', '--repeat', '3', '5']);
    await d.handle({ v: 1, id: 2, op: 'scroll', dy: -2 });
    expect(lastXdotool(h)?.argv).toEqual(['click', '--repeat', '2', '4']);
    await d.handle({ v: 1, id: 3, op: 'scroll', dx: 1 });
    expect(lastXdotool(h)?.argv).toEqual(['click', '--repeat', '1', '7']);
    expect(await d.handle({ v: 1, id: 4, op: 'scroll' })).toMatchObject({ code: 'input_invalid' });
    expect(await d.handle({ v: 1, id: 5, op: 'scroll', dy: 51 })).toMatchObject({
      code: 'input_invalid',
    });
  });

  describe('type', () => {
    it('produces xdotool type --delay 12 -- <text> and never goes through a shell', async () => {
      const { h, d } = make();
      const r = await d.handle({ v: 1, id: 1, op: 'type', text: '-rf $(reboot); hi' });
      expect(r.ok).toBe(true);
      const c = lastXdotool(h);
      expect(c?.binary).toBe('xdotool');
      expect(c?.argv).toEqual(['type', '--delay', '12', '--', '-rf $(reboot); hi']);
    });

    it('refuses text over 2000 characters, empty text and NUL', async () => {
      const { h, d } = make();
      expect(await d.handle({ v: 1, id: 1, op: 'type', text: 'a'.repeat(2001) })).toMatchObject({
        ok: false,
        code: 'input_invalid',
      });
      expect(await d.handle({ v: 1, id: 2, op: 'type', text: '' })).toMatchObject({
        code: 'input_invalid',
      });
      expect(await d.handle({ v: 1, id: 3, op: 'type', text: 'a\0b' })).toMatchObject({
        code: 'input_invalid',
      });
      expect((await d.handle({ v: 1, id: 4, op: 'type', text: 'a'.repeat(2000) })).ok).toBe(true);
      expect(h.calls.filter((c) => c.argv[0] === 'type')).toHaveLength(1);
    });
  });

  it('key parses the combo and calls xdotool key --clearmodifiers --', async () => {
    const { h, d } = make();
    expect((await d.handle({ v: 1, id: 1, op: 'key', combo: 'ctrl+s' })).ok).toBe(true);
    expect(lastXdotool(h)?.argv).toEqual(['key', '--clearmodifiers', '--', 'ctrl+s']);
    const bad = await d.handle({ v: 1, id: 2, op: 'key', combo: 'ctrl+$(id)' });
    expect(bad).toMatchObject({ ok: false, code: 'input_invalid' });
    expect(h.calls.filter((c) => c.argv[0] === 'key')).toHaveLength(1);
  });

  describe('screenshot', () => {
    it('refuses a PNG over 5 MB with too_large instead of emitting an oversize reply line', async () => {
      const { h, d } = make();
      h.frames = [Buffer.concat([fakePng(1280, 800, 'x'), Buffer.alloc(5 * 1024 * 1024)])];
      expect(await d.handle({ v: 1, id: 1, op: 'screenshot' })).toMatchObject({
        ok: false,
        code: 'too_large',
      });
    });

    it('returns a base64 PNG with dimensions and sha256, and removes the temp file', async () => {
      const { h, d } = make();
      const png = fakePng(1280, 800, 'x');
      h.frames = [png];
      const r = await d.handle({ v: 1, id: 1, op: 'screenshot' });
      expect(r).toMatchObject({
        ok: true,
        mime: 'image/png',
        width: 1280,
        height: 800,
        data: png.toString('base64'),
        sha256: sha256(png),
      });
      const scrot = h.calls.find((c) => c.binary === 'scrot');
      expect(scrot?.argv[0]).toBe('-o');
      expect(h.fs.entries.size).toBe(0);
    });

    it('crops a region with scrot -a x,y,w,h', async () => {
      const { h, d } = make();
      h.frames = [fakePng(320, 96)];
      const r = await d.handle({
        v: 1,
        id: 1,
        op: 'screenshot',
        region: { x: 10, y: 20, w: 320, h: 96 },
      });
      expect(r).toMatchObject({ ok: true, width: 320, height: 96 });
      expect(h.calls.find((c) => c.binary === 'scrot')?.argv).toContain('10,20,320,96');
      const bad = await d.handle({
        v: 1,
        id: 2,
        op: 'screenshot',
        region: { x: 1200, y: 0, w: 320, h: 96 },
      });
      expect(bad).toMatchObject({ ok: false, code: 'input_invalid' });
    });

    it('reports exec_failed when scrot fails', async () => {
      const { h, d } = make();
      h.canned.set('scrot', { code: 1, stdout: Buffer.alloc(0), stderr: 'no display' });
      expect(await d.handle({ v: 1, id: 1, op: 'screenshot' })).toMatchObject({
        ok: false,
        code: 'exec_failed',
      });
    });
  });

  describe('settle', () => {
    it('stops at two equal consecutive frame hashes', async () => {
      const { h, d } = make();
      h.frames = [fakePng(1280, 800, '1'), fakePng(1280, 800, '2'), fakePng(1280, 800, '2')];
      const r = await d.handle({ v: 1, id: 1, op: 'settle', pollMs: 100, maxMs: 2000 });
      expect(r).toMatchObject({ ok: true, settled: true, frames: 3 });
      expect(h.calls.filter((c) => c.binary === 'scrot')).toHaveLength(3);
    });

    it('gives up at the deadline when the screen keeps changing', async () => {
      const { h, d } = make();
      h.frames = Array.from({ length: 50 }, (_, i) => fakePng(1280, 800, String(i)));
      const r = await d.handle({ v: 1, id: 1, op: 'settle', pollMs: 100, maxMs: 500 });
      expect(r).toMatchObject({ ok: true, settled: false });
      expect(num(r, 'waitedMs')).toBeGreaterThanOrEqual(500);
      expect(num(r, 'waitedMs')).toBeLessThan(1500);
    });

    it('refuses nonsense timings', async () => {
      const { d } = make();
      expect(await d.handle({ v: 1, id: 1, op: 'settle', pollMs: 0 })).toMatchObject({
        code: 'input_invalid',
      });
      expect(await d.handle({ v: 1, id: 2, op: 'settle', maxMs: 60_000 })).toMatchObject({
        code: 'input_invalid',
      });
    });
  });

  describe('ocr', () => {
    const header =
      'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n';

    it('parses tesseract TSV into words with boxes and joined lines', async () => {
      const { h, d } = make();
      h.tesseractTsv =
        header +
        '1\t1\t0\t0\t0\t0\t0\t0\t1280\t800\t-1\t\n' +
        '5\t1\t1\t1\t1\t1\t10\t20\t40\t12\t96.5\tHello\n' +
        '5\t1\t1\t1\t1\t2\t60\t20\t50\t12\t91\tworld\n' +
        '5\t1\t1\t1\t2\t1\t10\t40\t30\t12\t88\tSend\n' +
        '5\t1\t1\t1\t2\t2\t45\t40\t30\t12\t-1\t \n';
      const r = await d.handle({ v: 1, id: 1, op: 'ocr' });
      expect(r).toMatchObject({
        ok: true,
        text: 'Hello world\nSend',
        words: [
          { text: 'Hello', x: 10, y: 20, w: 40, h: 12, conf: 96.5 },
          { text: 'world', x: 60, y: 20, w: 50, h: 12, conf: 91 },
          { text: 'Send', x: 10, y: 40, w: 30, h: 12, conf: 88 },
        ],
      });
      const t = h.calls.find((c) => c.binary === 'tesseract');
      expect(t?.argv).toEqual(['stdin', 'stdout', 'tsv']);
      expect(t?.input).toBeInstanceOf(Uint8Array);
    });

    it('offsets word boxes by the region origin and caches by frame sha', async () => {
      const { h, d } = make();
      h.frames = [fakePng(320, 96, 'same')];
      h.tesseractTsv = `${header}5\t1\t1\t1\t1\t1\t5\t6\t40\t12\t90\tOK\n`;
      const req = { v: 1, id: 1, op: 'ocr', region: { x: 100, y: 200, w: 320, h: 96 } };
      const a = await d.handle(req);
      expect(a).toMatchObject({ ok: true, cached: false, words: [{ x: 105, y: 206 }] });
      const b = await d.handle({ ...req, id: 2 });
      expect(b).toMatchObject({ ok: true, cached: true });
      expect(h.calls.filter((c) => c.binary === 'tesseract')).toHaveLength(1);
    });
  });

  it('active_window returns the title and an empty title when no window is active', async () => {
    const { h, d } = make();
    h.canned.set('xdotool', { code: 0, stdout: Buffer.from('Compose - Mail\n'), stderr: '' });
    expect(await d.handle({ v: 1, id: 1, op: 'active_window' })).toMatchObject({
      ok: true,
      title: 'Compose - Mail',
    });
    h.canned.set('xdotool', { code: 1, stdout: Buffer.alloc(0), stderr: 'no window' });
    expect(await d.handle({ v: 1, id: 2, op: 'active_window' })).toMatchObject({
      ok: true,
      title: '',
    });
  });

  describe('files', () => {
    it('file_put writes chunks into Inbox, appends, and enforces the 25 MB cap', async () => {
      const { h, d } = make();
      const r1 = await d.handle({
        v: 1,
        id: 1,
        op: 'file_put',
        name: 'a.txt',
        data: Buffer.from('hello ').toString('base64'),
      });
      expect(r1).toMatchObject({ ok: true, path: `${HOME}/Inbox/a.txt`, size: 6 });
      const r2 = await d.handle({
        v: 1,
        id: 2,
        op: 'file_put',
        name: 'a.txt',
        append: true,
        data: Buffer.from('world').toString('base64'),
      });
      expect(r2).toMatchObject({ ok: true, size: 11 });
      expect(h.fs.entries.get(`${HOME}/Inbox/a.txt`)?.data?.toString()).toBe('hello world');

      h.fs.entries.set(`${HOME}/Inbox/big.bin`, {
        kind: 'file',
        data: Buffer.alloc(25 * 1024 * 1024),
      });
      const over = await d.handle({
        v: 1,
        id: 3,
        op: 'file_put',
        name: 'big.bin',
        append: true,
        data: Buffer.from('x').toString('base64'),
      });
      expect(over).toMatchObject({ ok: false, code: 'too_large' });
    });

    it('file_put refuses path-like names, dotfiles, bad base64 and symlink targets', async () => {
      const { h, d } = make();
      const data = Buffer.from('x').toString('base64');
      for (const name of ['../x', 'a/b', '.hidden', '', '..', 'a\0b']) {
        expect(await d.handle({ v: 1, id: 1, op: 'file_put', name, data }), name).toMatchObject({
          ok: false,
          code: 'input_invalid',
        });
      }
      expect(
        await d.handle({ v: 1, id: 2, op: 'file_put', name: 'ok.txt', data: '***' }),
      ).toMatchObject({ code: 'input_invalid' });
      h.fs.entries.set(`${HOME}/Inbox/link`, { kind: 'symlink' });
      expect(await d.handle({ v: 1, id: 3, op: 'file_put', name: 'link', data })).toMatchObject({
        code: 'forbidden',
      });
    });

    it('file_get reads a chunk from Outbox with size and eof', async () => {
      const { h, d } = make();
      h.fs.entries.set(`${HOME}/Outbox`, { kind: 'dir' });
      h.fs.entries.set(`${HOME}/Outbox/out.txt`, { kind: 'file', data: Buffer.from('0123456789') });
      const r = await d.handle({
        v: 1,
        id: 1,
        op: 'file_get',
        name: 'out.txt',
        offset: 2,
        length: 4,
      });
      expect(r).toMatchObject({
        ok: true,
        size: 10,
        offset: 2,
        eof: false,
        data: Buffer.from('2345').toString('base64'),
      });
      const tail = await d.handle({ v: 1, id: 2, op: 'file_get', name: 'out.txt', offset: 6 });
      expect(tail).toMatchObject({
        ok: true,
        eof: true,
        data: Buffer.from('6789').toString('base64'),
      });
    });

    it('file_get refuses .., absolute paths outside Outbox and symlinks', async () => {
      const { h, d } = make();
      h.fs.entries.set(`${HOME}/Outbox`, { kind: 'dir' });
      h.fs.entries.set(`${HOME}/Outbox/link`, { kind: 'symlink' });
      h.fs.entries.set(`${HOME}/Outbox/sub`, { kind: 'dir' });
      h.fs.entries.set(`${HOME}/Outbox/sub/inner-link`, { kind: 'symlink' });
      h.fs.entries.set('/etc/passwd', { kind: 'file', data: Buffer.from('root') });
      for (const name of [
        '../Inbox/a',
        '/etc/passwd',
        `${HOME}/Outbox/../../../etc/passwd`,
        'link',
        'sub/inner-link',
        'a/../../b',
      ]) {
        const r = await d.handle({ v: 1, id: 1, op: 'file_get', name });
        expect(r.ok, name).toBe(false);
        expect(['forbidden', 'input_invalid'], name).toContain(r.ok ? undefined : r.code);
      }
      expect(await d.handle({ v: 1, id: 2, op: 'file_get', name: 'missing.txt' })).toMatchObject({
        ok: false,
        code: 'not_found',
      });
    });

    it('file_get accepts an absolute path that is inside Outbox', async () => {
      const { h, d } = make();
      h.fs.entries.set(`${HOME}/Outbox`, { kind: 'dir' });
      h.fs.entries.set(`${HOME}/Outbox/ok.txt`, { kind: 'file', data: Buffer.from('yo') });
      expect(
        await d.handle({ v: 1, id: 1, op: 'file_get', name: `${HOME}/Outbox/ok.txt` }),
      ).toMatchObject({ ok: true, size: 2 });
    });
  });

  describe('eval ops', () => {
    it('are refused without --eval', async () => {
      const { d } = make();
      expect(await d.handle({ v: 1, id: 1, op: 'eval_setup', files: [] })).toMatchObject({
        ok: false,
        code: 'eval_disabled',
      });
      expect(
        await d.handle({ v: 1, id: 2, op: 'eval_check', kind: 'file_exists', path: `${HOME}/x` }),
      ).toMatchObject({ ok: false, code: 'eval_disabled' });
    });

    it('hello reports eval: true when enabled', async () => {
      const { d } = make({ evalEnabled: true });
      expect(await d.handle({ v: 1, id: 1, op: 'hello' })).toMatchObject({ eval: true });
    });

    it('eval_setup writes seed files under the home directory only', async () => {
      const { h, d } = make({ evalEnabled: true });
      const ok = await d.handle({
        v: 1,
        id: 1,
        op: 'eval_setup',
        files: [{ path: `${HOME}/Desktop/seed.csv`, data: Buffer.from('a,b').toString('base64') }],
      });
      expect(ok).toMatchObject({ ok: true, written: 1 });
      expect(h.fs.entries.get(`${HOME}/Desktop/seed.csv`)?.data?.toString()).toBe('a,b');
      for (const path of ['/etc/cron.d/x', `${HOME}/../etc/x`, 'relative.txt']) {
        const bad = await d.handle({
          v: 1,
          id: 2,
          op: 'eval_setup',
          files: [{ path, data: 'eA==' }],
        });
        expect(bad, path).toMatchObject({ ok: false, code: 'input_invalid' });
      }
    });

    it('eval_check file_exists passes and fails with evidence', async () => {
      const { h, d } = make({ evalEnabled: true });
      h.fs.entries.set(`${HOME}/Outbox/r.txt`, { kind: 'file', data: Buffer.from('z') });
      expect(
        await d.handle({
          v: 1,
          id: 1,
          op: 'eval_check',
          kind: 'file_exists',
          path: `${HOME}/Outbox/r.txt`,
        }),
      ).toMatchObject({ ok: true, pass: true });
      expect(
        await d.handle({
          v: 1,
          id: 2,
          op: 'eval_check',
          kind: 'file_exists',
          path: `${HOME}/Outbox/nope.txt`,
        }),
      ).toMatchObject({ ok: true, pass: false });
    });

    it('eval_check exec_exit0 runs only allowlisted binaries by execFile argv', async () => {
      const { h, d } = make({ evalEnabled: true });
      expect(
        await d.handle({
          v: 1,
          id: 1,
          op: 'eval_check',
          kind: 'exec_exit0',
          binary: 'grep',
          argv: ['-q', 'needle', `${HOME}/Outbox/r.txt`],
        }),
      ).toMatchObject({ ok: true, pass: true });
      expect(h.calls.at(-1)).toMatchObject({
        binary: 'grep',
        argv: ['-q', 'needle', `${HOME}/Outbox/r.txt`],
      });
      h.canned.set('grep', { code: 1, stdout: Buffer.alloc(0), stderr: '' });
      expect(
        await d.handle({
          v: 1,
          id: 2,
          op: 'eval_check',
          kind: 'exec_exit0',
          binary: 'grep',
          argv: ['-q', 'x', 'y'],
        }),
      ).toMatchObject({ ok: true, pass: false });
      expect(
        await d.handle({
          v: 1,
          id: 3,
          op: 'eval_check',
          kind: 'exec_exit0',
          binary: 'bash',
          argv: ['-c', 'true'],
        }),
      ).toMatchObject({ ok: false, code: 'forbidden' });
      expect(await d.handle({ v: 1, id: 4, op: 'eval_check', kind: 'bogus' })).toMatchObject({
        ok: false,
        code: 'input_invalid',
      });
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
