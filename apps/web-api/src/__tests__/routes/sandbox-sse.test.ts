// Plan 08 Task 1.5.4 — `/sse/sandboxes/:key/activity` over a real runtime on the fake
// provider: frames in seq order and scrubbed, `Last-Event-ID` replays only later frames, live
// events are pushed, an abort unsubscribes (listener count back to 0), an unknown key streams
// nothing, a heartbeat comment is sent, and with no runtime the route is 503.
import { collectExec } from '@ethosagent/execution-sandbox/testing';
import { SandboxActivityEventSchema } from '@ethosagent/web-contracts';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { errorHandler } from '../../middleware/error-envelope';
import { sandboxSseRoutes } from '../../routes/sandbox-sse';
import { sandboxWorld, TOKEN } from '../services/sandbox-world';

interface Frame {
  id: number | null;
  data: unknown;
  comment: boolean;
}

function appFor(
  service: Awaited<ReturnType<typeof sandboxWorld>>['service'],
  heartbeatMs = 15_000,
) {
  const app = new Hono();
  app.onError(errorHandler);
  app.route('/sse', sandboxSseRoutes({ sandboxes: service, heartbeatMs }));
  return app;
}

const url = (key: string) => `/sse/sandboxes/${encodeURIComponent(key)}/activity`;

/** Read frames until `until` holds or `ms` passes; then cancel the body (the client hangs up). */
async function read(res: Response, until: (f: Frame[]) => boolean, ms = 1500): Promise<Frame[]> {
  const body = res.body;
  if (!body) throw new Error('no body');
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const frames: Frame[] = [];
  let buf = '';
  const deadline = Date.now() + ms;
  let pending: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
  while (Date.now() < deadline && !until(frames)) {
    pending ??= reader.read();
    const r = await Promise.race([
      pending,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 30)),
    ]);
    if (r === null) continue;
    pending = null;
    if (r.done) break;
    buf += decoder.decode(r.value, { stream: true });
    let at = buf.indexOf('\n\n');
    while (at >= 0) {
      const raw = buf.slice(0, at);
      buf = buf.slice(at + 2);
      at = buf.indexOf('\n\n');
      if (raw.startsWith(':')) {
        frames.push({ id: null, data: null, comment: true });
        continue;
      }
      const id = /^id: (\d+)$/m.exec(raw)?.[1];
      const data = /^data: (.*)$/m.exec(raw)?.[1];
      frames.push({
        id: id ? Number(id) : null,
        data: data ? JSON.parse(data) : null,
        comment: false,
      });
    }
  }
  await reader.cancel();
  return frames;
}

const dataFrames = (f: Frame[]) => f.filter((x) => !x.comment);

describe('SSE — /sse/sandboxes/:key/activity', () => {
  it('a cold connect replays the tail in seq order, scrubbed, each frame schema-valid', async () => {
    const { rt, service } = await sandboxWorld();
    await collectExec(
      (await rt.backendFor('fake')).exec('echo $TOK; echo a; echo b; echo c', {
        workspaceKey: 'goal:run',
      }),
    );
    const res = await appFor(service).request(url('goal:run'));
    expect(res.status).toBe(200);
    const frames = dataFrames(await read(res, (f) => JSON.stringify(f).includes('"data":"c\\n"')));
    const ids = frames.map((f) => f.id ?? 0);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    for (const f of frames) expect(SandboxActivityEventSchema.safeParse(f.data).success).toBe(true);
    const text = JSON.stringify(frames);
    expect(text).not.toContain(TOKEN);
    expect(text).toContain('"data":"a\\n"');
    expect(text).toContain('"data":"c\\n"');
  });

  it('Last-Event-ID replays only later frames, then pushes live events', async () => {
    const { rt, service } = await sandboxWorld();
    const all = rt.activity.tail('goal:run', 100);
    const cut = all[1]?.seq ?? 0;
    const res = await appFor(service).request(url('goal:run'), {
      headers: { 'Last-Event-ID': String(cut) },
    });
    const backend = await rt.backendFor('fake');
    const run = collectExec(backend.exec('echo live', { workspaceKey: 'goal:run' }));
    const frames = dataFrames(
      await read(res, (f) => JSON.stringify(f).includes('"data":"live\\n"')),
    );
    await run;
    expect(frames.every((f) => (f.id ?? 0) > cut)).toBe(true);
    expect(frames[0]?.id).toBe(all[2]?.seq);
    expect(JSON.stringify(frames)).toContain('live');
  });

  it('a live burst arrives once each and in order (one drain loop reads since(lastSent))', async () => {
    const { rt, service } = await sandboxWorld();
    const res = await appFor(service).request(url('goal:run'));
    const backend = await rt.backendFor('fake');
    const cmd = Array.from({ length: 30 }, (_, i) => `echo n${i}`).join('; ');
    const run = collectExec(backend.exec(cmd, { workspaceKey: 'goal:run' }));
    const frames = dataFrames(
      await read(res, (f) => JSON.stringify(f).includes('"data":"n29\\n"')),
    );
    await run;
    const ids = frames.map((f) => f.id ?? 0);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    const lines = frames.flatMap((f) => {
      const d = f.data as { kind?: string; data?: string };
      return d.kind === 'exec-chunk' && d.data?.startsWith('n') ? [d.data] : [];
    });
    expect(lines).toEqual(Array.from({ length: 30 }, (_, i) => `n${i}\n`));
  });

  it('an abort unsubscribes: the listener count returns to 0', async () => {
    const { rt, service } = await sandboxWorld();
    const res = await appFor(service).request(url('goal:run'));
    await read(res, (f) => f.length > 0, 300);
    // The cancel propagates to `stream.onAbort` asynchronously.
    for (let i = 0; i < 50 && rt.activity.listeners('goal:run') > 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(rt.activity.listeners('goal:run')).toBe(0);
  });

  it('a key with no activity streams no data frames; a heartbeat comment still arrives', async () => {
    const { service } = await sandboxWorld();
    const res = await appFor(service, 20).request(url('goal:other'));
    const frames = await read(res, (f) => f.some((x) => x.comment), 800);
    expect(dataFrames(frames)).toEqual([]);
    expect(frames.some((x) => x.comment)).toBe(true);
  });

  it('with no runtime borrowed the route is 503 before any stream opens', async () => {
    const { service, unbind } = await sandboxWorld({ rows: false });
    unbind();
    const res = await appFor(service).request(url('goal:run'));
    expect(res.status).toBe(503);
  });
});
