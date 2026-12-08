import { MissionLiveFrameSchema, type MissionsLiveOutput } from '@ethosagent/web-contracts';
import { ORPCError } from '@orpc/server';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { missionSseRoutes } from '../../routes/mission-sse';

// Route-level test for `/sse/missions/:id/live` (plan B2), a bare Hono app like `kanban-sse.test.ts`
// (auth on `/sse/*` is mounted in routes/index.ts; its scope is pinned by missions-bearer-scope.test.ts).
// A fake `live` answers a scripted sequence of views; a frame is written only when the digest changes.

const view = (digest: string, sentence = digest): MissionsLiveOutput => ({
  missionId: 'm1',
  state: 'active',
  now: { sentence, tone: 'neutral' },
  items: [],
  feed: [],
  digest,
});

function fake(sequence: Array<MissionsLiveOutput | 'gone'>) {
  let i = 0;
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    live: async (id: string): Promise<MissionsLiveOutput> => {
      calls += 1;
      if (id !== 'm1') throw new ORPCError('NOT_FOUND', { status: 404, message: 'nope' });
      const next = sequence[Math.min(i, sequence.length - 1)];
      i += 1;
      if (next === 'gone' || next === undefined) {
        throw new ORPCError('NOT_FOUND', { status: 404, message: 'gone' });
      }
      return next;
    },
  };
}

interface Frame {
  event?: string;
  data: string;
}

async function readFrames(res: Response, ms: number, abort?: AbortController): Promise<Frame[]> {
  if (!res.body) throw new Error('no body');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const out: Frame[] = [];
  const deadline = Date.now() + ms;
  let pending: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
  const timedOut = Symbol('timeout');
  try {
    while (Date.now() < deadline) {
      if (!pending) pending = reader.read();
      const race = await Promise.race([
        pending,
        new Promise<typeof timedOut>((r) => setTimeout(() => r(timedOut), 20)),
      ]);
      if (race === timedOut) continue;
      pending = null;
      if (race.done) break;
      buf += decoder.decode(race.value, { stream: true });
      for (let split = buf.indexOf('\n\n'); split !== -1; split = buf.indexOf('\n\n')) {
        const lines = buf.slice(0, split).split('\n');
        buf = buf.slice(split + 2);
        const event = lines
          .find((l) => l.startsWith('event:'))
          ?.slice(6)
          .trim();
        const data = lines
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trimStart())
          .join('\n');
        out.push({ ...(event ? { event } : {}), data });
      }
    }
  } finally {
    abort?.abort();
    await reader.cancel().catch(() => undefined);
  }
  return out;
}

const app = (missions: ReturnType<typeof fake>, keepaliveMs = 60_000) => {
  const a = new Hono();
  a.route('/sse', missionSseRoutes({ missions, pollMs: 20, keepaliveMs }));
  return a;
};

describe('SSE — /sse/missions/:id/live', () => {
  it('404 before the stream opens for a mission that does not exist', async () => {
    const res = await app(fake([view('a')])).request('/sse/missions/nope/live');
    expect(res.status).toBe(404);
  });

  it('sends the view at once, then a frame only when the digest changes', async () => {
    const missions = fake([view('a'), view('a'), view('a'), view('b'), view('b')]);
    const res = await app(missions).request('/sse/missions/m1/live');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/event-stream/i);
    const frames = (await readFrames(res, 300)).filter((f) => f.event === undefined);
    const parsed = frames.map((f) => MissionLiveFrameSchema.parse(JSON.parse(f.data)));
    expect(parsed.map((p) => p.digest)).toEqual(['a', 'b']);
    expect(parsed[0]?.type).toBe('live');
    expect(missions.calls).toBeGreaterThan(3);
  });

  it('writes a keepalive event while nothing changes', async () => {
    const res = await app(fake([view('a')]), 40).request('/sse/missions/m1/live');
    const frames = await readFrames(res, 200);
    expect(frames.filter((f) => f.event === 'keepalive').length).toBeGreaterThanOrEqual(2);
    expect(frames.filter((f) => f.event === undefined)).toHaveLength(1);
  });

  it('ends the stream when the mission disappears', async () => {
    const res = await app(fake([view('a'), 'gone'])).request('/sse/missions/m1/live');
    const started = Date.now();
    const frames = await readFrames(res, 2_000);
    expect(frames).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it('stops polling once the client goes away', async () => {
    const missions = fake([view('a')]);
    const abort = new AbortController();
    const res = await app(missions).request('/sse/missions/m1/live', { signal: abort.signal });
    await readFrames(res, 80, abort);
    await new Promise((r) => setTimeout(r, 60));
    const after = missions.calls;
    await new Promise((r) => setTimeout(r, 120));
    expect(missions.calls).toBe(after);
  });
});
