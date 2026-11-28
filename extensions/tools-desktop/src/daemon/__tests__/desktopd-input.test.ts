import { describe, expect, it } from 'vitest';
import { lastXdotool, make } from './desktopd-make';

describe('desktopd ops', () => {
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
});
