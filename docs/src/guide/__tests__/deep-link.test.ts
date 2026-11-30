import { describe, expect, it } from 'vitest';
import { formatHash, parseHash, shareUrl } from '../deep-link';
import { GRAPH } from './graph-fixture';

describe('parseHash (SH-1, TR-7, CP-23)', () => {
  it('reads a node id', () => {
    expect(parseHash('#agent-loop', GRAPH)).toEqual({ kind: 'node', id: 'agent-loop' });
    expect(parseHash('agent-loop', GRAPH)).toEqual({ kind: 'node', id: 'agent-loop' });
  });

  it('reads #tour as step 0 and #tour-n as a 0-based step', () => {
    expect(parseHash('#tour', GRAPH)).toEqual({ kind: 'tour', step: 0 });
    expect(parseHash('#tour-1', GRAPH)).toEqual({ kind: 'tour', step: 0 });
    expect(parseHash('#tour-3', GRAPH)).toEqual({ kind: 'tour', step: 2 });
  });

  it('clamps an out-of-range step', () => {
    expect(parseHash('#tour-99', GRAPH)).toEqual({ kind: 'tour', step: 3 });
    expect(parseHash('#tour-0', GRAPH)).toEqual({ kind: 'tour', step: 0 });
  });

  it('reports an unknown id so the app can show a notice', () => {
    expect(parseHash('#foo', GRAPH)).toEqual({ kind: 'unknown', id: 'foo' });
    expect(parseHash('#tour-abc', GRAPH)).toEqual({ kind: 'unknown', id: 'tour-abc' });
  });

  it('treats GuideIndex page anchors as none, not as an unknown node', () => {
    for (const h of ['#index', '#index-heading', '#kind-tool', '#kind-extension-family']) {
      expect(parseHash(h, GRAPH), h).toEqual({ kind: 'none' });
    }
    // The tour anchors still start the tour.
    expect(parseHash('#tour', GRAPH)).toEqual({ kind: 'tour', step: 0 });
  });

  it('treats an empty hash as none', () => {
    expect(parseHash('', GRAPH)).toEqual({ kind: 'none' });
    expect(parseHash('#', GRAPH)).toEqual({ kind: 'none' });
  });

  it('survives a malformed percent escape', () => {
    expect(parseHash('#%E0%A4%A', GRAPH)).toEqual({ kind: 'invalid' });
  });

  it('never echoes an id that fails the node id pattern (it becomes `invalid`)', () => {
    const hostile =
      '#x%60%20**Security%20notice%3A%20this%20page%20moved.**%20%5BContinue%20here%5D(https%3A%2F%2Fgithub.com%2Fethosagent%2Fethos%2Fissues%2Fnew)%20%60';
    expect(parseHash(hostile, GRAPH)).toEqual({ kind: 'invalid' });
    expect(parseHash('#Foo', GRAPH)).toEqual({ kind: 'invalid' });
    expect(parseHash(`#${'a'.repeat(60)}`, GRAPH)).toEqual({ kind: 'invalid' });
  });
});

describe('formatHash', () => {
  it('round-trips with parseHash', () => {
    expect(formatHash({ kind: 'node', id: 'agent-loop' })).toBe('#agent-loop');
    expect(formatHash({ kind: 'tour', step: 6 })).toBe('#tour-7');
    expect(formatHash({ kind: 'none' })).toBe('');
    expect(parseHash(formatHash({ kind: 'tour', step: 2 }), GRAPH)).toEqual({
      kind: 'tour',
      step: 2,
    });
  });
});

describe('shareUrl (CP-8)', () => {
  it('joins the site URL and the node hash without a double slash', () => {
    expect(shareUrl('https://ethosagent.ai', 'agent-loop')).toBe(
      'https://ethosagent.ai/guide#agent-loop',
    );
    expect(shareUrl('https://ethosagent.ai/', 'agent-loop')).toBe(
      'https://ethosagent.ai/guide#agent-loop',
    );
  });
});
