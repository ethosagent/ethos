import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ActivityItem } from '../../lib/activity';
import { ActivityLog, type ActivityLogProps } from '../ActivityPanel';

const exec = (over: Partial<Extract<ActivityItem, { type: 'exec' }>> = {}): ActivityItem => ({
  type: 'exec',
  seq: 1,
  ts: 0,
  command: 'make test',
  lines: [
    { seq: 2, stream: 'stdout', data: 'ok line\n' },
    { seq: 3, stream: 'stderr', data: 'bad line\n' },
  ],
  end: { code: 1, durationMs: 42 },
  ...over,
});

function render(props: Partial<ActivityLogProps> = {}): string {
  return renderToStaticMarkup(
    createElement(ActivityLog, {
      items: [exec()],
      following: true,
      pendingCount: 0,
      connection: 'open',
      onPause: () => {},
      onResume: () => {},
      ...props,
    }),
  );
}

describe('ActivityLog', () => {
  it('marks the command line with $', () => {
    expect(render()).toContain('$ make test');
  });

  it('marks stderr only on the stderr line', () => {
    const html = render();
    expect(html.match(/data-stream="stderr"/g)).toHaveLength(1);
    expect(html.match(/data-stream="stdout"/g)).toHaveLength(1);
    expect(html).toMatch(/data-stream="stderr"[^>]*>.*?! .*?bad line/);
    expect(html).not.toMatch(/data-stream="stdout"[^>]*>[^<]*<span[^>]*>! /);
  });

  it('shows exit status with its marker', () => {
    expect(render()).toContain('✗ (exit 1, 42 ms)');
    expect(render({ items: [exec({ end: { code: 0, durationMs: 5 } })] })).toContain(
      '✓ (exit 0, 5 ms)',
    );
    expect(render({ items: [exec({ end: null })] })).toContain('⏳');
  });

  it('shows the pending count on the Follow button when paused', () => {
    const html = render({ following: false, pendingCount: 2 });
    expect(html).toContain('Follow (2 new)');
    expect(render()).toContain('Pause');
  });

  it('shows the connection state', () => {
    expect(render({ connection: 'reconnecting' })).toContain('reconnecting…');
    expect(render({ connection: 'closed' })).toContain('disconnected');
    expect(render({ connection: 'open' })).toContain('live');
  });

  it('escapes workspace output', () => {
    const html = render({
      items: [exec({ lines: [{ seq: 2, stream: 'stdout', data: '<script>alert(1)</script>' }] })],
    });
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('renders lifecycle lines and the empty state', () => {
    expect(render({ items: [{ type: 'lifecycle', seq: 1, ts: 0, text: 'created' }] })).toContain(
      '· created',
    );
    expect(render({ items: [] })).toContain('No activity in this process yet.');
  });
});
