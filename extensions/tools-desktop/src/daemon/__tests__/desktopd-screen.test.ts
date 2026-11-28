import { describe, expect, it } from 'vitest';
import { make } from './desktopd-make';
import { fakePng, num, sha256 } from './harness';

describe('desktopd ops', () => {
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
});
