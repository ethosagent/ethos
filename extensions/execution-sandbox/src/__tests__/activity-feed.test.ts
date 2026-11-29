import { describe, expect, it } from 'vitest';
import {
  ACTIVITY_LINE_MAX,
  ACTIVITY_MAX_KEYS,
  ActivityFeed,
  type ActivityReader,
  scrubbedActivity,
  scrubbedReader,
} from '../activity-feed';

const start = (feed: ActivityFeed, key = 'goal:a', command = 'ls') => {
  const e = feed.record(key, { kind: 'exec-start', command, workspaceKey: key });
  if (!e) throw new Error('exec-start not recorded');
  return e.seq;
};

describe('ActivityFeed (plan 08 Task 1.5.1)', () => {
  it('seq is one global counter: monotonic across keys and lifecycle kinds', () => {
    const feed = new ActivityFeed();
    feed.lifecycle('goal:a', { kind: 'created' });
    feed.lifecycle('goal:b', { kind: 'created' });
    feed.lifecycle('goal:a', { kind: 'hibernated', performed: 'filesystem', reason: 'idle' });
    expect(feed.tail('goal:a', 10).map((e) => e.seq)).toEqual([1, 3]);
    expect(feed.tail('goal:b', 10).map((e) => e.seq)).toEqual([2]);
  });

  it('lifecycle records the typed entry and hands it to onLifecycle', () => {
    const seen: unknown[] = [];
    const feed = new ActivityFeed({ onLifecycle: (key, entry) => seen.push([key, entry]) });
    feed.lifecycle('goal:a', { kind: 'seed', step: 'seed_clone', ok: false });
    expect(feed.tail('goal:a', 1)[0]).toMatchObject({
      kind: 'seed',
      step: 'seed_clone',
      ok: false,
    });
    expect(seen).toEqual([['goal:a', { kind: 'seed', step: 'seed_clone', ok: false }]]);
  });

  it('never holds more than bufferLines and a lowered value trims on the next append', () => {
    let lines = 100;
    const feed = new ActivityFeed({ bufferLines: () => lines });
    for (let i = 0; i < 150; i++) feed.lifecycle('goal:a', { kind: 'created' });
    expect(feed.tail('goal:a', 1000)).toHaveLength(100);
    lines = 60;
    expect(feed.tail('goal:a', 1000)).toHaveLength(100);
    feed.lifecycle('goal:a', { kind: 'created' });
    expect(feed.tail('goal:a', 1000)).toHaveLength(60);
  });

  it('clamps an out-of-range bufferLines to 50..5000', () => {
    const feed = new ActivityFeed({ bufferLines: () => 10 });
    for (let i = 0; i < 80; i++) feed.lifecycle('goal:a', { kind: 'created' });
    expect(feed.tail('goal:a', 1000)).toHaveLength(50);
  });

  it('splits output into lines, carries a partial line, flushes it at exec-end', () => {
    const feed = new ActivityFeed();
    const exec = start(feed);
    feed.record('goal:a', { kind: 'exec-chunk', exec, stream: 'stdout', data: 'one\ntw' });
    feed.record('goal:a', { kind: 'exec-chunk', exec, stream: 'stdout', data: 'o\nthr' });
    feed.record('goal:a', { kind: 'exec-end', exec, code: 0, durationMs: 5 });
    const out = feed
      .tail('goal:a', 10)
      .filter((e) => e.kind === 'exec-chunk')
      .map((e) => (e.kind === 'exec-chunk' ? e.data : ''));
    expect(out).toEqual(['one\n', 'two\n', 'thr']);
    expect(feed.tail('goal:a', 1)[0]?.kind).toBe('exec-end');
  });

  it('cuts a 10 KiB line with the marker', () => {
    const feed = new ActivityFeed();
    const exec = start(feed);
    feed.record('goal:a', {
      kind: 'exec-chunk',
      exec,
      stream: 'stdout',
      data: `${'x'.repeat(10 * 1024)}\n`,
    });
    const line = feed.tail('goal:a', 1)[0];
    expect(line?.kind).toBe('exec-chunk');
    if (line?.kind !== 'exec-chunk') return;
    expect(line.data.length).toBe(ACTIVITY_LINE_MAX + 1);
    expect(line.data.endsWith('…\n')).toBe(true);
  });

  it('cuts an overlong partial line once and drops its remainder', () => {
    const feed = new ActivityFeed();
    const exec = start(feed);
    feed.record('goal:a', { kind: 'exec-chunk', exec, stream: 'stdout', data: 'y'.repeat(5000) });
    feed.record('goal:a', { kind: 'exec-chunk', exec, stream: 'stdout', data: 'tail\nnext\n' });
    const data = feed.tail('goal:a', 10).flatMap((e) => (e.kind === 'exec-chunk' ? [e.data] : []));
    expect(data).toHaveLength(3);
    expect(data[0]?.endsWith('…')).toBe(true);
    expect(data.slice(1)).toEqual(['tail\n', 'next\n']);
  });

  it('the 65th key evicts the least recently appended one', () => {
    const feed = new ActivityFeed();
    for (let i = 0; i < ACTIVITY_MAX_KEYS; i++) feed.lifecycle(`goal:${i}`, { kind: 'created' });
    feed.lifecycle('goal:0', { kind: 'created' }); // goal:0 is now the newest
    feed.lifecycle('goal:new', { kind: 'created' });
    expect(feed.tail('goal:1', 10)).toEqual([]);
    expect(feed.tail('goal:0', 10)).toHaveLength(2);
    expect(feed.tail('goal:new', 10)).toHaveLength(1);
  });

  it('since(key, seq) returns only later events', () => {
    const feed = new ActivityFeed();
    feed.lifecycle('goal:a', { kind: 'created' });
    const mark = feed.tail('goal:a', 1)[0]?.seq ?? 0;
    feed.lifecycle('goal:a', { kind: 'hibernated', performed: 'filesystem', reason: 'idle' });
    feed.lifecycle('goal:a', { kind: 'restored', mode: 'filesystem' });
    expect(feed.since('goal:a', mark).map((e) => e.kind)).toEqual(['hibernated', 'restored']);
    expect(feed.since('goal:a', 1e9)).toEqual([]);
  });

  it('subscribe delivers in order and an unsubscribe stops delivery', () => {
    const feed = new ActivityFeed();
    const got: string[] = [];
    const off = feed.subscribe('goal:a', (e) => got.push(e.kind));
    feed.subscribe('goal:b', () => got.push('wrong key'));
    expect(feed.listeners('goal:a')).toBe(1);
    feed.lifecycle('goal:a', { kind: 'created' });
    feed.lifecycle('goal:a', { kind: 'destroyed', reason: 'cli' });
    off();
    expect(feed.listeners('goal:a')).toBe(0);
    feed.lifecycle('goal:a', { kind: 'created' });
    expect(got).toEqual(['created', 'destroyed']);
  });

  it('redacts a secret-shaped token in a command and in output (the second pass)', () => {
    const feed = new ActivityFeed();
    const token = `ghp_${'A1b2C3d4E5'.repeat(4)}`;
    const exec = start(feed, 'goal:a', `curl -H "Authorization: token ${token}"`);
    feed.record('goal:a', { kind: 'exec-chunk', exec, stream: 'stderr', data: `${token}\n` });
    expect(JSON.stringify(feed.tail('goal:a', 10))).not.toContain(token);
  });
});

describe('a huge newline-free chunk', () => {
  it('is clipped to the line max before redaction and still redacts a token at the start', () => {
    const feed = new ActivityFeed();
    const exec = start(feed);
    const token = `ghp_${'A1b2C3d4E5'.repeat(4)}`;
    const data = `${token} ${'z'.repeat(4 * 1024 * 1024)}`;
    feed.record('goal:a', { kind: 'exec-chunk', exec, stream: 'stdout', data });
    const line = feed.tail('goal:a', 1)[0];
    if (line?.kind !== 'exec-chunk') throw new Error('no line');
    expect(line.data.length).toBe(ACTIVITY_LINE_MAX);
    expect(line.data).not.toContain(token);
  });
});

describe('scrubbedReader / scrubbedActivity (the edge pass)', () => {
  const SECRET = 'sekrit-value-123456';
  const seeded = (): ActivityFeed => {
    const feed = new ActivityFeed();
    const exec = start(feed, 'goal:a', `echo ${SECRET}`);
    feed.record('goal:a', { kind: 'exec-chunk', exec, stream: 'stdout', data: `${SECRET}\n` });
    return feed;
  };

  it('scrubs command and output in tail, since and subscribe; lifecycle passes through', () => {
    const feed = seeded();
    const r = scrubbedReader(feed, (t) => t.split(SECRET).join('‹secret:X›'));
    expect(JSON.stringify(r.tail('goal:a', 10))).not.toContain(SECRET);
    expect(JSON.stringify(r.since('goal:a', 0))).not.toContain(SECRET);
    const got: string[] = [];
    const off = r.subscribe('goal:a', (e) => got.push(JSON.stringify(e)));
    expect(r.listeners('goal:a')).toBe(1);
    const exec = feed.tail('goal:a', 2)[0]?.seq ?? 0;
    feed.record('goal:a', { kind: 'exec-chunk', exec, stream: 'stderr', data: `${SECRET}\n` });
    feed.lifecycle('goal:a', { kind: 'created' });
    off();
    expect(got).toHaveLength(2);
    expect(got.join('')).not.toContain(SECRET);
    expect(got[1]).toContain('created');
  });

  it('resolves the bound values once per reader, not per read', async () => {
    const feed = seeded();
    let gets = 0;
    const secrets = {
      get: async () => {
        gets++;
        return SECRET;
      },
    };
    const r: ActivityReader = await scrubbedActivity(feed, { TOKEN: 'ref' }, secrets as never);
    r.tail('goal:a', 10);
    r.since('goal:a', 0);
    expect(gets).toBe(1);
    expect(JSON.stringify(r.tail('goal:a', 10))).toContain('‹secret:TOKEN›');
  });
});
