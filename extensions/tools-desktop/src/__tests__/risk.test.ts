import type { BeforeToolCallPayload } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  createDesktopRiskClassifier,
  createDesktopScreenCheck,
  type DesktopRiskProbe,
} from '../risk';

interface FakeOpts {
  ocr?: string | null;
  title?: string | null;
  guarded?: boolean;
}

function fakeProbe(opts: FakeOpts = {}) {
  const calls: string[] = [];
  const probe: DesktopRiskProbe = {
    async ocrAround(_s, x, y) {
      calls.push(`ocr:${x},${y}`);
      return opts.ocr ?? null;
    },
    async activeWindowTitle() {
      calls.push('title');
      return opts.title ?? null;
    },
    isGuarded() {
      calls.push('guarded');
      return opts.guarded === true;
    },
  };
  return { probe, calls };
}

const call = (toolName: string, args: unknown): BeforeToolCallPayload => ({
  sessionId: 's1',
  toolCallId: 't1',
  toolName,
  args,
});

describe('createDesktopRiskClassifier', () => {
  it.each(['send', 'pay', 'delete', 'install', 'irreversible'])(
    'flags declared effect %s',
    async (effect) => {
      const { probe } = fakeProbe();
      const reason = await createDesktopRiskClassifier(probe)(
        call('desktop_click', { x: 10, y: 10, effect }),
      );
      expect(reason).toContain(effect);
    },
  );

  it('flags effect edit when the crop reads Send, and names both', async () => {
    const { probe } = fakeProbe({ ocr: 'Discard  Send' });
    const reason = await createDesktopRiskClassifier(probe)(
      call('desktop_click', { x: 100, y: 50, effect: 'edit' }),
    );
    expect(reason).toBe("desktop_click target reads 'Send' (effect declared: edit)");
  });

  it('does not flag effect none on a Cancel crop', async () => {
    const { probe } = fakeProbe({ ocr: 'Cancel' });
    expect(
      await createDesktopRiskClassifier(probe)(
        call('desktop_click', { x: 100, y: 50, effect: 'none' }),
      ),
    ).toBeNull();
  });

  it('OCR-checks a click whose effect is unknown (native adapter) and does not gate on it alone', async () => {
    const clean = fakeProbe({ ocr: 'Cancel' });
    expect(
      await createDesktopRiskClassifier(clean.probe)(
        call('desktop_click', { x: 1, y: 1, effect: 'unknown' }),
      ),
    ).toBeNull();
    expect(clean.calls).toContain('ocr:1,1');
    const risky = fakeProbe({ ocr: 'Buy now' });
    expect(
      await createDesktopRiskClassifier(risky.probe)(call('desktop_click', { x: 1, y: 1 })),
    ).toContain("reads 'Buy'");
  });

  it('flags desktop_key Return in a Compose window', async () => {
    const { probe } = fakeProbe({ title: 'Compose — Mail' });
    const reason = await createDesktopRiskClassifier(probe)(
      call('desktop_key', { keys: 'Return', effect: 'edit' }),
    );
    expect(reason).toContain("window 'Compose — Mail'");
  });

  it.each(['ctrl+Return', 'ctrl+Enter', 'KP_Enter'])('treats %s as a commit key', async (keys) => {
    const { probe } = fakeProbe({ title: 'Compose' });
    expect(
      await createDesktopRiskClassifier(probe)(call('desktop_key', { keys, effect: 'edit' })),
    ).not.toBeNull();
  });

  it('does not treat other keys as commit keys or look up the title', async () => {
    const { probe, calls } = fakeProbe({ title: 'Compose' });
    expect(
      await createDesktopRiskClassifier(probe)(
        call('desktop_key', { keys: 'ctrl+s', effect: 'edit' }),
      ),
    ).toBeNull();
    expect(calls).not.toContain('title');
  });

  it('flags desktop_type ending in a newline in a Checkout window', async () => {
    const { probe } = fakeProbe({ title: 'Checkout — Shop' });
    const reason = await createDesktopRiskClassifier(probe)(
      call('desktop_type', { text: '4242\n', effect: 'edit' }),
    );
    expect(reason).toContain("window 'Checkout — Shop'");
  });

  it('does not flag desktop_type without a trailing newline', async () => {
    const { probe } = fakeProbe({ title: 'Checkout — Shop' });
    expect(
      await createDesktopRiskClassifier(probe)(
        call('desktop_type', { text: 'hello', effect: 'edit' }),
      ),
    ).toBeNull();
  });

  it('flags a guarded session with effect edit, not with effect none', async () => {
    const { probe } = fakeProbe({ guarded: true, ocr: 'Cancel' });
    const classify = createDesktopRiskClassifier(probe);
    expect(await classify(call('desktop_scroll', { x: 1, y: 1, effect: 'edit' }))).toContain(
      'guarded',
    );
    expect(await classify(call('desktop_scroll', { x: 1, y: 1, effect: 'none' }))).toBeNull();
  });

  it('checks the drop point of a drag', async () => {
    const { probe, calls } = fakeProbe({ ocr: 'Delete' });
    const reason = await createDesktopRiskClassifier(probe)(
      call('desktop_drag', { from: { x: 1, y: 2 }, to: { x: 300, y: 400 }, effect: 'edit' }),
    );
    expect(reason).toContain("desktop_drag target reads 'Delete'");
    expect(calls).toContain('ocr:300,400');
  });

  it.each([
    'desktop_screenshot',
    'desktop_zoom',
    'desktop_wait',
    'desktop_put_file',
    'desktop_get_file',
    'terminal',
  ])('returns null for %s without touching the probe', async (toolName) => {
    const { probe, calls } = fakeProbe({ guarded: true, ocr: 'Send', title: 'Compose' });
    expect(
      await createDesktopRiskClassifier(probe)(call(toolName, { effect: 'send', x: 1, y: 1 })),
    ).toBeNull();
    expect(calls).toEqual([]);
  });

  it('passes the click point through unclipped; clipping is the probe job (edge click is not refused)', async () => {
    const { probe, calls } = fakeProbe({ ocr: 'OK' });
    expect(
      await createDesktopRiskClassifier(probe)(
        call('desktop_click', { x: 0, y: 799, effect: 'none' }),
      ),
    ).toBeNull();
    expect(calls).toContain('ocr:0,799');
  });

  it('returns null when no desktop runs (probe returns null)', async () => {
    const { probe } = fakeProbe({ ocr: null, title: null });
    const classify = createDesktopRiskClassifier(probe);
    expect(await classify(call('desktop_click', { x: 1, y: 1, effect: 'edit' }))).toBeNull();
    expect(await classify(call('desktop_key', { keys: 'Return', effect: 'edit' }))).toBeNull();
  });

  describe('classifier bypasses (DSK-002)', () => {
    it('OCR-checks the click point of desktop_type with x and y', async () => {
      const { probe, calls } = fakeProbe({ ocr: 'Cancel  Send' });
      const reason = await createDesktopRiskClassifier(probe)(
        call('desktop_type', { text: 'hi', x: 40, y: 50, effect: 'edit' }),
      );
      expect(reason).toBe("desktop_type target reads 'Send' (effect declared: edit)");
      expect(calls).toContain('ocr:40,50');
    });

    it('a newline anywhere in typed text commits', async () => {
      const { probe } = fakeProbe({ title: 'Compose' });
      for (const text of ['a\nb', 'a\rb', '\nb']) {
        const r = await createDesktopRiskClassifier(probe)(
          call('desktop_type', { text, effect: 'edit' }),
        );
        expect(r).toContain("commits in window 'Compose'");
      }
    });

    it.each(['shift+Return', 'alt+Return', 'super+KP_Enter', 'ctrl+shift+Return'])(
      'any modifier plus %s commits',
      async (keys) => {
        const { probe } = fakeProbe({ title: 'Compose' });
        const r = await createDesktopRiskClassifier(probe)(
          call('desktop_key', { keys, effect: 'edit' }),
        );
        expect(r).toContain("commits in window 'Compose'");
      },
    );

    it.each(['space', 'Tab space'])(
      '%s activates a focused button in a risky window',
      async (keys) => {
        const { probe } = fakeProbe({ title: 'Compose' });
        const r = await createDesktopRiskClassifier(probe)(
          call('desktop_key', { keys, effect: 'edit' }),
        );
        expect(r).toContain("commits in window 'Compose'");
      },
    );
  });

  it('createDesktopScreenCheck runs rules 2 and 3 only, ignoring declared effect and guard', async () => {
    const { probe, calls } = fakeProbe({ ocr: 'Cancel', guarded: true });
    const check = createDesktopScreenCheck(probe);
    expect(await check(call('desktop_click', { x: 1, y: 1, effect: 'send' }))).toBeNull();
    expect(calls).not.toContain('guarded');
    const hot = fakeProbe({ ocr: 'Send' });
    expect(
      await createDesktopScreenCheck(hot.probe)(
        call('desktop_click', { x: 1, y: 1, effect: 'none' }),
      ),
    ).toContain("reads 'Send'");
  });

  it('marks the approval asked with the reason when a call is flagged, not otherwise', async () => {
    const marks: Array<[string, string]> = [];
    const { probe } = fakeProbe();
    const classify = createDesktopRiskClassifier({
      ...probe,
      markApprovalAsked: (id, reason) => marks.push([id, reason]),
    });
    await classify(call('desktop_click', { x: 1, y: 1, effect: 'none' }));
    expect(marks).toEqual([]);
    await classify(call('desktop_click', { x: 1, y: 1, effect: 'send' }));
    expect(marks).toEqual([['t1', expect.stringContaining('send')]]);
  });
});
