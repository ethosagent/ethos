import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DesktopStatusWire } from '@ethosagent/web-contracts';
import { createElement, createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DesktopReplayView, stepRowText } from '../DesktopReplay';
import { DesktopStage, type DesktopStageProps } from '../DesktopStage';
import { DesktopStatusBar } from '../DesktopStatusBar';
import { DesktopThumbnail, thumbnailSrc } from '../DesktopThumbnail';

const status = (over: Partial<DesktopStatusWire> = {}): DesktopStatusWire => ({
  state: 'running',
  lock: { holder: 'agent' },
  screen: { width: 1280, height: 800 },
  run: { runSeq: 3, step: 14, maxSteps: 80 },
  network: 'none',
  guarded: false,
  viewers: 1,
  frame: '/desktop/frames/s_1/3/12.png',
  ...over,
});

function stage(props: Partial<DesktopStageProps> = {}): string {
  return renderToStaticMarkup(
    createElement(DesktopStage, {
      hostRef: createRef<HTMLDivElement>(),
      viewStatus: 'live',
      notice: null,
      status: status(),
      holding: false,
      pending: null,
      controlNotice: null,
      canTakeOver: true,
      approvalTarget: undefined,
      replayOpen: false,
      onTakeOver: () => {},
      onHandBack: () => {},
      onStop: () => {},
      onToggleReplay: () => {},
      onBackToChat: () => {},
      ...props,
    }),
  );
}

const css = readFileSync(join(import.meta.dirname, '..', '..', '..', 'styles.css'), 'utf8');
function block(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start, `missing rule: ${selector}`).toBeGreaterThan(-1);
  return css.slice(start, css.indexOf('}', start));
}

describe('the status bar', () => {
  it('renders the agent lock as a word', () => {
    const html = renderToStaticMarkup(
      createElement(DesktopStatusBar, { status: status(), holding: false }),
    );
    expect(html).toContain('agent driving · step 14/80 · 1280×800 · net none');
  });

  it('renders the human lock for the holder and for another viewer', () => {
    const human = status({ lock: { holder: 'human', since: '2026-11-27T10:04:11Z' } });
    expect(
      renderToStaticMarkup(createElement(DesktopStatusBar, { status: human, holding: true })),
    ).toContain('you are driving');
    expect(
      renderToStaticMarkup(createElement(DesktopStatusBar, { status: human, holding: false })),
    ).toContain('another viewer driving');
  });

  it('renders the idle lock', () => {
    const html = renderToStaticMarkup(
      createElement(DesktopStatusBar, {
        status: status({ lock: { holder: 'idle' }, run: null }),
        holding: false,
      }),
    );
    expect(html).toContain('idle · 1280×800 · net none');
  });

  it('shows guarded as a word, only when set', () => {
    const on = renderToStaticMarkup(
      createElement(DesktopStatusBar, { status: status({ guarded: true }), holding: false }),
    );
    expect(on).toContain('desktop-statusbar-guarded');
    expect(on).toContain('guarded');
    expect(
      renderToStaticMarkup(createElement(DesktopStatusBar, { status: status(), holding: false })),
    ).not.toContain('guarded');
  });

  it('is Geist Mono 13px with tabular numbers, and guarded uses --warning', () => {
    const rule = block('.desktop-statusbar');
    expect(rule).toContain('"Geist Mono"');
    expect(rule).toContain('font-size: 13px');
    expect(rule).toContain('font-variant-numeric: tabular-nums');
    expect(block('.desktop-statusbar-guarded')).toContain('var(--warning)');
  });
});

describe('the stage buttons', () => {
  it('uses verbs only: Take over, Replay, Stop desktop', () => {
    const html = stage();
    for (const verb of ['Take over', 'Replay', 'Stop desktop']) expect(html).toContain(verb);
    expect(html).not.toContain('Hand back');
  });

  it('offers Hand back instead of Take over to the holder', () => {
    const html = stage({ holding: true });
    expect(html).toContain('Hand back');
    expect(html).not.toContain('>Take over<');
  });

  it('disables Take over while a call is pending, and says what is happening', () => {
    const html = stage({ pending: 'takeover' });
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Taking over…<\/button>/);
  });

  it('disables Take over until the live view is connected', () => {
    expect(stage({ viewStatus: 'connecting' })).toMatch(
      /<button[^>]*disabled=""[^>]*>Take over<\/button>/,
    );
  });

  it('narrow: hides Take over and shows the existing narrow note', () => {
    const html = stage({ canTakeOver: false });
    expect(html).not.toContain('Take over<');
    expect(html).toContain('Open on a desktop browser to take over');
    expect(html).toContain('Replay');
  });

  it('shows a 409 as "Another viewer has control"', () => {
    expect(stage({ controlNotice: 'Another viewer has control' })).toContain(
      'Another viewer has control',
    );
  });

  it('draws the approval ring at the scaled coordinates, only with a target', () => {
    const html = stage({ approvalTarget: { x: 640, y: 200 } });
    expect(html).toContain('desktop-stage-ring');
    expect(html).toContain('left:50%');
    expect(html).toContain('top:25%');
    expect(stage()).not.toContain('desktop-stage-ring');
    expect(block('.desktop-stage-ring')).toContain('2px solid var(--warning)');
  });
});

describe('motion and layout', () => {
  it('fades lock changes on opacity at --motion-default, and reduced motion removes it', () => {
    expect(block('.desktop-stage-canvas')).toContain(
      'transition: opacity var(--motion-default, 180ms)',
    );
    const reduced = css.slice(css.indexOf('.desktop-stage-canvas,\n  .desktop-statusbar-lock'));
    expect(reduced).toContain('transition: none');
  });

  it('draws the canvas on --bg-base', () => {
    expect(block('.desktop-stage-canvas')).toContain('background: var(--bg-base)');
  });

  it('keeps the drawer thumbnail at 320px, inside the 360px drawer', () => {
    expect(block('.desktop-thumb-img')).toContain('max-width: 320px');
  });
});

describe('the drawer thumbnail', () => {
  it('shows the latest recorded frame with an "Open desktop" button', () => {
    // run.step is a counter (14) and says nothing about which step has a frame.
    expect(thumbnailSrc(status())).toBe('/desktop/frames/s_1/3/12.png');
    const html = renderToStaticMarkup(
      createElement(DesktopThumbnail, { status: status(), onOpen: () => {} }),
    );
    expect(html).toContain('src="/desktop/frames/s_1/3/12.png"');
    expect(html).toContain('Open desktop');
  });

  it('shows no image when no frame is recorded, even mid-run', () => {
    const noFrame = status({ frame: null });
    expect(thumbnailSrc(noFrame)).toBeNull();
    const html = renderToStaticMarkup(
      createElement(DesktopThumbnail, { status: noFrame, onOpen: () => {} }),
    );
    expect(html).not.toContain('<img');
    expect(html).toContain('No recorded frame. Open the desktop for the live view.');
  });
});

describe('replay', () => {
  const step = (n: number, frame: string | null) => ({
    runSeq: 3,
    step: n,
    ts: '2026-11-27T10:04:11Z',
    actor: 'agent' as const,
    tool: 'desktop_click',
    effect: 'edit' as const,
    approval: 'none' as const,
    frame,
  });
  const view = (index: number, steps = [step(1, '/desktop/frames/s_1/3/1.png'), step(2, null)]) =>
    renderToStaticMarkup(
      createElement(DesktopReplayView, {
        steps,
        index,
        onIndex: () => {},
        hasMore: false,
        loadingMore: false,
        onLoadMore: () => {},
      }),
    );

  it('lists dense rows and previews the selected step frame', () => {
    const html = view(0);
    expect(html).toContain(stepRowText(step(1, null)));
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain('src="/desktop/frames/s_1/3/1.png"');
    expect(html).toContain('role="listbox"');
  });

  it('says when the selected step has no frame, and when there are no steps', () => {
    expect(view(1)).toContain('No frame was recorded for this step.');
    expect(view(0, [])).toContain('No steps recorded');
  });

  it('shows an approval word on a non-"none" step', () => {
    expect(stepRowText({ ...step(1, null), approval: 'granted' })).toContain('granted');
    expect(stepRowText(step(1, null))).not.toContain('none ·');
  });
});
