import { MissionLiveFrameSchema } from '@ethosagent/web-contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { rpc } from '../../../rpc';
import { missionsKeys } from './keys';

// Trailing-edge debounce for the timeline and detail refetch a live frame triggers: a burst of frames
// collapses into one refetch (the same window `useKanbanBoardSync` uses).
export const LIVE_INVALIDATE_DEBOUNCE_MS = 200;

/**
 * One mission's live view (plan B3): the first value from `rpc.missions.live`, then every frame of
 * `/sse/missions/:id/live` (sent only when the view changes) written straight into the query cache.
 * A frame that does not parse as `MissionLiveFrameSchema` is ignored, never cast. Each frame also
 * invalidates the mission's timeline and detail, debounced, so the rest of the page follows. The
 * browser's `EventSource` reconnects on its own; the stream sends the whole view on connect, so a
 * reconnect needs no cursor. Pinned by `__tests__/useMissionLive.test.ts`.
 */
export function useMissionLive(id: string) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: missionsKeys.live(id),
    queryFn: () => rpc.missions.live({ id }),
    retry: false,
  });

  useEffect(() => {
    if (!id) return;
    const base = import.meta.env.VITE_API_URL ?? '';
    const source = new EventSource(`${base}/sse/missions/${encodeURIComponent(id)}/live`, {
      withCredentials: true,
    });
    let timer: ReturnType<typeof setTimeout> | null = null;
    source.onmessage = (ev: MessageEvent) => {
      let raw: unknown;
      try {
        raw = JSON.parse(String(ev.data));
      } catch {
        return; // not JSON: not a frame
      }
      const frame = MissionLiveFrameSchema.safeParse(raw);
      if (!frame.success) return;
      const { type: _type, ...live } = frame.data;
      queryClient.setQueryData(missionsKeys.live(id), live);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void queryClient.invalidateQueries({ queryKey: missionsKeys.timeline(id) });
        void queryClient.invalidateQueries({ queryKey: missionsKeys.detail(id) });
      }, LIVE_INVALIDATE_DEBOUNCE_MS);
    };
    return () => {
      source.close();
      if (timer) clearTimeout(timer);
    };
  }, [id, queryClient]);

  return query;
}
