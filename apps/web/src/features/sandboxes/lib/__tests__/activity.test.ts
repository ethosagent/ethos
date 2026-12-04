import type { SandboxActivityEvent } from '@ethosagent/web-contracts';
import { describe, expect, it } from 'vitest';
import {
  followReducer,
  groupActivity,
  initialFollow,
  joinPath,
  parentPath,
  parseLs,
} from '../activity';

const k = 'goal:g1';
const start = (seq: number, command: string): SandboxActivityEvent => ({
  kind: 'exec-start',
  command,
  workspaceKey: k,
  seq,
  ts: seq,
  key: k,
});
const chunk = (seq: number, exec: number, data: string, stream: 'stdout' | 'stderr' = 'stdout') =>
  ({ kind: 'exec-chunk', exec, stream, data, seq, ts: seq, key: k }) as const;
const end = (seq: number, exec: number, code = 0) =>
  ({ kind: 'exec-end', exec, code, durationMs: 5, seq, ts: seq, key: k }) as const;

describe('groupActivity', () => {
  it('groups output under its exec-start, keeps stdout/stderr apart, lifecycle inline', () => {
    const items = groupActivity([
      { kind: 'created', seq: 1, ts: 1, key: k },
      start(2, 'make'),
      chunk(3, 2, 'ok\n'),
      chunk(4, 2, 'warn\n', 'stderr'),
      end(5, 2, 1),
    ]);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ type: 'lifecycle', text: 'created' });
    expect(items[1]).toMatchObject({
      type: 'exec',
      seq: 2,
      command: 'make',
      end: { code: 1, durationMs: 5 },
      lines: [
        { stream: 'stdout', data: 'ok\n' },
        { stream: 'stderr', data: 'warn\n' },
      ],
    });
  });

  it('reads followReducer output (deduped, ordered); an orphan chunk gets an empty command', () => {
    const { shown } = followReducer(initialFollow, {
      type: 'events',
      events: [start(10, 'ls'), chunk(9, 7, 'late\n'), start(10, 'ls')],
    });
    const items = groupActivity(shown);
    expect(items.map((i) => i.seq)).toEqual([7, 10]);
    expect(items[0]).toMatchObject({ type: 'exec', command: '' });
  });
});

describe('followReducer', () => {
  it('buffers while paused, counts pending, flushes on resume, drops seen seqs', () => {
    let s = followReducer(initialFollow, { type: 'events', events: [start(1, 'a')] });
    expect(s.shown).toHaveLength(1);
    s = followReducer(s, { type: 'pause' });
    s = followReducer(s, { type: 'events', events: [chunk(2, 1, 'x'), chunk(2, 1, 'x')] });
    expect(s.shown).toHaveLength(1);
    expect(s.pending).toHaveLength(1);
    s = followReducer(s, { type: 'events', events: [start(1, 'a')] });
    expect(s.pending).toHaveLength(1);
    s = followReducer(s, { type: 'resume' });
    expect(s.shown.map((e) => e.seq)).toEqual([1, 2]);
    expect(s.pending).toEqual([]);
    expect(s.lastSeq).toBe(2);
  });

  it('sorts only an out-of-order batch and trims to max in the same step', () => {
    const small = { ...initialFollow, max: 2 };
    let s = followReducer(small, {
      type: 'events',
      events: [chunk(3, 1, 'c'), start(1, 'a'), chunk(2, 1, 'b')],
    });
    expect(s.shown.map((e) => e.seq)).toEqual([2, 3]);
    expect(s.lastSeq).toBe(3);
    s = followReducer(s, { type: 'pause' });
    s = followReducer(s, { type: 'events', events: [chunk(4, 1, 'd'), chunk(5, 1, 'e')] });
    s = followReducer(s, { type: 'events', events: [chunk(6, 1, 'f')] });
    expect(s.pending.map((e) => e.seq)).toEqual([5, 6]);
    expect(followReducer(s, { type: 'resume' }).shown.map((e) => e.seq)).toEqual([5, 6]);
  });
});

describe('parseLs', () => {
  it('reads ls -la rows, skipping total, . and .., trimming symlink targets', () => {
    const text = [
      'total 12',
      'drwxr-xr-x 3 user user 4096 Nov 29 10:00 .',
      'drwxr-xr-x 9 root root 4096 Nov 29 09:00 ..',
      'drwxr-xr-x 2 user user 4096 Nov 29 10:00 src',
      '-rw-r--r-- 1 user user   42 Nov 29 10:00 my file.txt',
      'lrwxrwxrwx 1 user user    7 Nov 29 10:00 link -> src',
      'garbage',
    ].join('\n');
    expect(parseLs(text).map((e) => [e.type, e.name, e.size])).toEqual([
      ['d', 'src', 4096],
      ['-', 'my file.txt', 42],
      ['l', 'link', 7],
    ]);
  });

  it('joins and climbs paths without leaving the root', () => {
    expect(joinPath('/workspace', 'a')).toBe('/workspace/a');
    expect(joinPath('/workspace/', 'a')).toBe('/workspace/a');
    expect(parentPath('/workspace/a/b', '/workspace')).toBe('/workspace/a');
    expect(parentPath('/workspace/a', '/workspace')).toBe('/workspace');
    expect(parentPath('/workspace', '/workspace')).toBe('/workspace');
  });
});
