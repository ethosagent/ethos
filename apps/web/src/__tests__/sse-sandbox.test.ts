import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { subscribeToSandboxActivity as Subscribe } from '../sse';

// Plan 08 Task 1.5.4: the browser side of `/sse/sandboxes/:key/activity`.
// Frames are parsed with `SandboxActivityEventSchema`; a malformed one is
// dropped to `onError` without throwing, and the stream stays open.

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  url: string;
  onmessage: ((ev: { data: string; lastEventId: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  close = vi.fn();
  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
  emit(data: unknown, lastEventId = ''): void {
    this.onmessage?.({ data: JSON.stringify(data), lastEventId });
  }
}

await import('../sse');
let subscribe: typeof Subscribe;

beforeEach(async () => {
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('window', { location: { origin: 'http://localhost' } });
  vi.resetModules();
  ({ subscribeToSandboxActivity: subscribe } = await import('../sse'));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const start = {
  kind: 'exec-start',
  command: 'ls',
  workspaceKey: 'goal:g1',
  seq: 3,
  ts: 1,
  key: 'goal:g1',
};

describe('subscribeToSandboxActivity', () => {
  it('opens the encoded per-key URL and resumes from sinceSeq', () => {
    subscribe('goal:g1', { onEvent: vi.fn(), sinceSeq: 2 });
    const url = new URL(FakeEventSource.instances[0]?.url ?? '');
    expect(url.pathname).toBe('/sse/sandboxes/goal%3Ag1/activity');
    expect(url.searchParams.get('lastEventId')).toBe('2');
  });

  it('delivers parsed frames with their seq', () => {
    const onEvent = vi.fn();
    subscribe('goal:g1', { onEvent });
    FakeEventSource.instances[0]?.emit(start, '3');
    expect(onEvent).toHaveBeenCalledWith(start, 3);
  });

  it('drops a malformed frame to onError without throwing, and keeps delivering', () => {
    const onEvent = vi.fn();
    const onError = vi.fn();
    subscribe('goal:g1', { onEvent, onError });
    const source = FakeEventSource.instances[0];
    expect(() => source?.emit({ kind: 'exec-chunk', seq: 4 }, '4')).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onEvent).not.toHaveBeenCalled();
    source?.emit({ ...start, seq: 5 }, '5');
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(source?.close).not.toHaveBeenCalled();
  });

  it('two subscribers of one key share one socket; the last close closes it', () => {
    const a = subscribe('goal:g1', { onEvent: vi.fn() });
    const b = subscribe('goal:g1', { onEvent: vi.fn() });
    expect(FakeEventSource.instances).toHaveLength(1);
    a.close();
    expect(FakeEventSource.instances[0]?.close).not.toHaveBeenCalled();
    b.close();
    expect(FakeEventSource.instances[0]?.close).toHaveBeenCalledTimes(1);
  });
});
