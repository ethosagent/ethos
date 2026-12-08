// @vitest-environment jsdom
import type { MissionsLiveOutput } from '@ethosagent/web-contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { missionsKeys } from '../api/keys';
import { LIVE_INVALIDATE_DEBOUNCE_MS, useMissionLive } from '../api/useMissionLive';

// Plan B3: a live frame replaces the cached view (never cast: `MissionLiveFrameSchema.safeParse`), a
// frame that does not parse is ignored, and frames refetch the timeline and detail once, debounced.

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

const FIRST: MissionsLiveOutput = {
  missionId: 'm1',
  state: 'active',
  now: { sentence: 'first', tone: 'neutral' },
  items: [],
  feed: [],
  digest: 'd1',
};

vi.mock('../../../rpc', () => ({
  rpc: { missions: { live: vi.fn(async () => FIRST) } },
}));

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onmessage: ((ev: MessageEvent) => void) | null = null;
  readonly url: string;
  closed = false;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
  close(): void {
    this.closed = true;
  }
  emit(data: string): void {
    this.onmessage?.({ data } as MessageEvent);
  }
}

function Harness({ id }: { id: string }) {
  useMissionLive(id);
  return null;
}

describe('useMissionLive', () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;
  let original: typeof EventSource;

  beforeEach(() => {
    vi.useFakeTimers();
    original = globalThis.EventSource;
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
    FakeEventSource.instances = [];
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(Harness, { id: 'm1' }),
        ),
      );
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    globalThis.EventSource = original;
    vi.useRealTimers();
  });

  it('opens the mission stream and writes a valid frame into the cache', () => {
    const source = FakeEventSource.instances[0];
    expect(source?.url).toBe('/sse/missions/m1/live');
    const next = {
      ...FIRST,
      type: 'live',
      now: { sentence: 'second', tone: 'neutral' },
      digest: 'd2',
    };
    act(() => source?.emit(JSON.stringify(next)));
    const cached = queryClient.getQueryData<MissionsLiveOutput>(missionsKeys.live('m1'));
    expect(cached?.now.sentence).toBe('second');
    expect(cached && 'type' in cached).toBe(false);
  });

  it('ignores a frame that does not parse, and one that is not JSON', () => {
    queryClient.setQueryData(missionsKeys.live('m1'), FIRST);
    const source = FakeEventSource.instances[0];
    act(() => source?.emit(JSON.stringify({ type: 'live', now: 'not an object' })));
    act(() => source?.emit('not json'));
    const cached = queryClient.getQueryData<MissionsLiveOutput>(missionsKeys.live('m1'));
    expect(cached?.digest).toBe('d1');
  });

  it('a burst of frames refetches timeline and detail once each, after the debounce', () => {
    const spy = vi.spyOn(queryClient, 'invalidateQueries');
    const source = FakeEventSource.instances[0];
    act(() => {
      for (const d of ['a', 'b', 'c']) {
        source?.emit(JSON.stringify({ ...FIRST, type: 'live', digest: d }));
      }
    });
    expect(spy).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(LIVE_INVALIDATE_DEBOUNCE_MS));
    expect(spy.mock.calls.map((c) => c[0]?.queryKey)).toEqual([
      missionsKeys.timeline('m1'),
      missionsKeys.detail('m1'),
    ]);
  });

  it('closes the stream on unmount', () => {
    const source = FakeEventSource.instances[0];
    act(() => root.unmount());
    expect(source?.closed).toBe(true);
    root = createRoot(container);
  });
});
