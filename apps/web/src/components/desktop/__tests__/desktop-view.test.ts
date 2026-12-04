import type { DesktopStatusWire } from '@ethosagent/web-contracts';
import { describe, expect, it } from 'vitest';
import {
  desktopFrameUrl,
  parseDesktopFrame,
  transcriptHasDesktopFrame,
} from '../../../lib/desktop-frame';
import {
  controlFailureNotice,
  DESKTOP_RECONNECT_MAX,
  describeClose,
  desktopTakeoverFits,
  isNoDesktop,
  lockLine,
  parseHelloFrame,
  reconnectDelayMs,
  statusBarText,
  stepIndexAfterKey,
  targetRingFraction,
} from '../desktop-view';

const status = (over: Partial<DesktopStatusWire> = {}): DesktopStatusWire => ({
  state: 'running',
  lock: { holder: 'agent' },
  screen: { width: 1280, height: 800 },
  run: { runSeq: 3, step: 14, maxSteps: 80 },
  network: 'none',
  guarded: false,
  viewers: 1,
  frame: null,
  ...over,
});

describe('the desktop_frame transcript payload', () => {
  const structured = { _uiType: 'desktop_frame', sessionId: 's_1', runSeq: 3, step: 14 };

  it('parses through zod and names the frames route', () => {
    const ref = parseDesktopFrame(structured);
    expect(ref).toEqual({ sessionId: 's_1', runSeq: 3, step: 14 });
    expect(ref && desktopFrameUrl(ref)).toBe('/desktop/frames/s_1/3/14.png');
  });

  it('escapes the session id in the URL', () => {
    expect(desktopFrameUrl({ sessionId: 'a/b c', runSeq: 0, step: 1 })).toBe(
      '/desktop/frames/a%2Fb%20c/0/1.png',
    );
  });

  it.each([
    ['another _uiType', { ...structured, _uiType: 'image' }],
    ['a string step', { ...structured, step: '14' }],
    ['a negative runSeq', { ...structured, runSeq: -1 }],
    ['a missing session', { _uiType: 'desktop_frame', runSeq: 1, step: 1 }],
    ['undefined', undefined],
  ])('refuses %s instead of casting it', (_label, value) => {
    expect(parseDesktopFrame(value)).toBeNull();
  });

  it('knows whether a transcript holds a desktop frame (the toggle gate)', () => {
    const frame = { kind: 'desktop_frame' };
    expect(
      transcriptHasDesktopFrame([{ role: 'user' }, { role: 'assistant', blocks: [frame] }]),
    ).toBe(true);
    expect(transcriptHasDesktopFrame([{ role: 'assistant', blocks: [{ kind: 'text' }] }])).toBe(
      false,
    );
    expect(transcriptHasDesktopFrame([])).toBe(false);
  });
});

describe('the lane hello frame', () => {
  it('reads the server-issued viewer id from a text frame', () => {
    expect(parseHelloFrame('{"type":"hello","viewerId":"v_7f3a"}')).toBe('v_7f3a');
  });

  it.each([
    ['binary', new ArrayBuffer(4)],
    ['not JSON', 'RFB 003.008'],
    ['wrong type', '{"type":"bye","viewerId":"v"}'],
    ['no id', '{"type":"hello"}'],
    ['an extra field', '{"type":"hello","viewerId":"v","x":1}'],
  ])('ignores %s', (_label, data) => {
    expect(parseHelloFrame(data)).toBeNull();
  });
});

describe('close codes and reconnect', () => {
  it('says why for each lane code and does not reconnect', () => {
    for (const code of [4401, 4403, 4404, 4409, 4410, 4429]) {
      const close = describeClose(code);
      expect(close.reconnect).toBe(false);
      expect(close.notice).toBeTruthy();
    }
    expect(describeClose(4409).notice).toBe('Another viewer has control. You can only watch.');
    expect(describeClose(4410).notice).toContain('another Ethos process');
  });

  it('reconnects on any other close, with capped doubling backoff, at most five times', () => {
    expect(describeClose(1006)).toEqual({ reconnect: true, notice: null });
    expect([0, 1, 2, 3, 4, 5, 9].map(reconnectDelayMs)).toEqual([
      500, 1000, 2000, 4000, 8000, 8000, 8000,
    ]);
    expect(DESKTOP_RECONNECT_MAX).toBe(5);
  });
});

describe('the status bar text', () => {
  it('is the plan line: lock word, step, size, net', () => {
    expect(statusBarText(status(), false)).toBe('agent driving · step 14/80 · 1280×800 · net none');
  });

  it('drops the step between runs and shows the proxy network', () => {
    expect(statusBarText(status({ run: null, network: 'proxy' }), false)).toBe(
      'agent driving · 1280×800 · net proxy',
    );
  });

  it('names all three lock states as words, with a glyph', () => {
    expect(lockLine({ holder: 'agent' }, false)).toEqual({ glyph: '●', word: 'agent driving' });
    expect(lockLine({ holder: 'idle' }, false)).toEqual({ glyph: '○', word: 'idle' });
    expect(lockLine({ holder: 'human', since: 'x' }, true).word).toBe('you are driving');
    expect(lockLine({ holder: 'human', since: 'x' }, false).word).toBe('another viewer driving');
  });
});

describe('failures', () => {
  it('409 reads "Another viewer has control"', () => {
    expect(controlFailureNotice({ status: 409, code: 'CONFLICT' }, 'takeover')).toBe(
      'Another viewer has control',
    );
    expect(controlFailureNotice({ code: 'CONFLICT' }, 'takeover')).toBe(
      'Another viewer has control',
    );
  });

  it('keeps the other refusals distinct and falls back to the server message', () => {
    expect(controlFailureNotice({ status: 412 }, 'takeover')).toBe('The desktop is not running');
    expect(controlFailureNotice({ status: 403 }, 'handback')).toBe(
      'Only the viewer holding control can hand back',
    );
    expect(controlFailureNotice(new Error('boom'), 'stop')).toBe('boom');
    expect(controlFailureNotice('???', 'stop')).toBe('Stop did not go through');
  });

  it('a 404 / NOT_FOUND status means no desktop', () => {
    expect(isNoDesktop({ status: 404 })).toBe(true);
    expect(isNoDesktop({ code: 'NOT_FOUND' })).toBe(true);
    expect(isNoDesktop({ code: 'CONFLICT', status: 409 })).toBe(false);
    expect(isNoDesktop(null)).toBe(false);
  });
});

describe('the approval ring', () => {
  it('is the click target as a fraction of the screen', () => {
    expect(targetRingFraction({ x: 640, y: 200 }, { width: 1280, height: 800 })).toEqual({
      left: 0.5,
      top: 0.25,
    });
  });

  it('is absent for an off-screen or malformed target', () => {
    expect(targetRingFraction({ x: 1280, y: 0 }, { width: 1280, height: 800 })).toBeNull();
    expect(targetRingFraction({ x: '5', y: 5 }, { width: 1280, height: 800 })).toBeNull();
    expect(targetRingFraction(undefined, { width: 1280, height: 800 })).toBeNull();
  });
});

describe('narrow viewports and replay keys', () => {
  it('offers take-over from 760px up only', () => {
    expect(desktopTakeoverFits(759)).toBe(false);
    expect(desktopTakeoverFits(760)).toBe(true);
    expect(desktopTakeoverFits(undefined)).toBe(false);
  });

  it('arrow keys step, clamp at the ends, Home and End jump', () => {
    expect(stepIndexAfterKey(1, 'ArrowDown', 3)).toBe(2);
    expect(stepIndexAfterKey(2, 'ArrowDown', 3)).toBe(2);
    expect(stepIndexAfterKey(1, 'ArrowUp', 3)).toBe(0);
    expect(stepIndexAfterKey(0, 'ArrowUp', 3)).toBe(0);
    expect(stepIndexAfterKey(1, 'Home', 3)).toBe(0);
    expect(stepIndexAfterKey(1, 'End', 3)).toBe(2);
    expect(stepIndexAfterKey(1, 'x', 3)).toBe(1);
    expect(stepIndexAfterKey(5, 'ArrowDown', 0)).toBe(0);
  });
});
