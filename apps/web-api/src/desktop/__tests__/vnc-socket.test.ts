import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Duplex } from 'node:stream';
import {
  DESKTOP_VNC_CLOSE_CODES,
  DESKTOP_VNC_SOCKET_PATH,
  DesktopVncHelloSchema,
} from '@ethosagent/web-contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { readCookie } from '../../voice/voice-socket';
import type {
  DesktopLockState,
  DesktopLockView,
  DesktopStepRecord,
  DesktopViewRegistry,
  DesktopViewSnapshot,
} from '../registry';
import {
  createDesktopVncSocket,
  DESKTOP_CLOSE_SENTENCES,
  type DesktopVncSocket,
  MAX_DESKTOP_CLIENT_FRAME_BYTES,
} from '../vnc-socket';

// The live-view lane over a REAL `ws` connection against a fake registry: upgrade policy, the
// hello frame, bytes both ways, the view -> control -> view swap, hand-back on close and the
// viewer cap. Plan 08 Task 6.2.

const COOKIE = 'ethos_auth=good';
const RFB_VERSION = Buffer.from('RFB 003.008\n');

/** A VNC upstream stand-in: `received` is what the lane wrote, `push` is what the server sends. */
class FakeUpstream extends Duplex {
  received: Buffer[] = [];
  destroyedByLane = false;
  constructor(readonly mode: 'view' | 'control') {
    super();
  }
  override _read(): void {}
  override _write(chunk: Buffer, _enc: BufferEncoding, cb: () => void): void {
    this.received.push(Buffer.from(chunk));
    cb();
  }
  override _destroy(err: Error | null, cb: (e: Error | null) => void): void {
    this.destroyedByLane = true;
    cb(err);
  }
  push(data: Buffer | null): boolean {
    return super.push(data);
  }
}

class FakeRegistry implements DesktopViewRegistry {
  lock = new Map<string, DesktopLockView>();
  upstreams: FakeUpstream[] = [];
  handbacks: Array<[string, string]> = [];
  private listeners = new Set<(id: string, from: DesktopLockState, to: DesktopLockState) => void>();
  openDelayMs = 0;

  addSession(id: string): void {
    this.lock.set(id, { holder: 'idle' });
  }
  snapshot(id: string): DesktopViewSnapshot | undefined {
    const lock = this.lock.get(id);
    return lock
      ? { lock, screen: { width: 1280, height: 800 }, run: null, network: 'none', guarded: false }
      : undefined;
  }
  async openVnc(_id: string, mode: 'view' | 'control'): Promise<Duplex> {
    if (this.openDelayMs) await new Promise((r) => setTimeout(r, this.openDelayMs));
    const up = new FakeUpstream(mode);
    this.upstreams.push(up);
    return up;
  }
  async takeover(id: string, viewerId: string): Promise<{ since: number }> {
    this.transition(id, { holder: 'human', viewerId, since: 1 });
    return { since: 1 };
  }
  handback(id: string, viewerId: string): void {
    this.handbacks.push([id, viewerId]);
    this.transition(id, { holder: 'idle' });
  }
  async stop(): Promise<boolean> {
    return true;
  }
  onLockTransition(
    l: (id: string, from: DesktopLockState, to: DesktopLockState) => void,
  ): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  async listSteps(): Promise<DesktopStepRecord[]> {
    return [];
  }
  async latestFramedStep(): Promise<DesktopStepRecord | null> {
    return null;
  }
  async readFrame(): Promise<Uint8Array | null> {
    return null;
  }
  transition(id: string, to: DesktopLockView): void {
    const label = (l: DesktopLockView | undefined): DesktopLockState =>
      l?.holder === 'human' ? `human:${l.viewerId}` : (l?.holder ?? 'idle');
    const from = label(this.lock.get(id));
    this.lock.set(id, to);
    for (const l of this.listeners) l(id, from, label(to));
  }
}

let server: Server;
let lane: DesktopVncSocket;
let registry: FakeRegistry;
let url: string;
const sockets: WebSocket[] = [];

async function boot(over: { registry?: FakeRegistry | null; visible?: boolean } = {}) {
  registry = over.registry === null ? new FakeRegistry() : (over.registry ?? new FakeRegistry());
  registry.addSession('s1');
  server = createServer();
  lane = createDesktopVncSocket({
    ...(over.registry === null ? {} : { registry }),
    authenticate: async (req) => readCookie(req.headers.cookie, 'ethos_auth') === 'good',
    sessionVisible: async (id) => (over.visible ?? true) && id !== 'ghost',
  });
  lane.attach(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}${DESKTOP_VNC_SOCKET_PATH}`;
}

interface Client {
  ws: WebSocket;
  texts: string[];
  binary: Buffer[];
  closed: Promise<{ code: number; reason: string }>;
  opened: Promise<void>;
}

function connect(
  sessionId: string | null = 's1',
  headers: Record<string, string> = { cookie: COOKIE },
): Client {
  const q = sessionId === null ? '' : `?sessionId=${encodeURIComponent(sessionId)}`;
  const ws = new WebSocket(`${url}${q}`, { headers });
  sockets.push(ws);
  const texts: string[] = [];
  const binary: Buffer[] = [];
  ws.on('message', (data: Buffer, isBinary: boolean) => {
    if (isBinary) binary.push(Buffer.from(data));
    else texts.push(data.toString('utf8'));
  });
  return {
    ws,
    texts,
    binary,
    opened: new Promise((r) => ws.once('open', () => r())),
    closed: new Promise((r) =>
      ws.once('close', (code, reason) => r({ code, reason: reason.toString() })),
    ),
  };
}

async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const helloOf = (c: Client, i = 0): { viewerId: string } => {
  const parsed = DesktopVncHelloSchema.parse(JSON.parse(c.texts[i] ?? 'null'));
  return { viewerId: parsed.viewerId };
};

beforeEach(() => {
  sockets.length = 0;
});
afterEach(async () => {
  for (const s of sockets) {
    s.on('error', () => undefined);
    s.terminate();
  }
  await lane.close();
  await new Promise<void>((r) => server.close(() => r()));
});

describe('desktop VNC lane: admission', () => {
  it('closes 4401 without a valid cookie', async () => {
    await boot();
    const c = connect('s1', {});
    expect((await c.closed).code).toBe(DESKTOP_VNC_CLOSE_CODES.unauthenticated);
  });

  it('refuses a foreign Origin at the upgrade, before any socket exists', async () => {
    await boot();
    const ws = new WebSocket(`${url}?sessionId=s1`, {
      headers: { cookie: COOKIE, origin: 'https://evil.example' },
    });
    sockets.push(ws);
    const status = await new Promise<number>((resolve) => {
      ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.once('open', () => resolve(101));
    });
    expect(status).toBe(403);
    expect(lane.laneCount).toBe(0);
  });

  it('allows a same-origin localhost Origin', async () => {
    await boot();
    const port = new URL(url.replace('ws:', 'http:')).port;
    const c = connect('s1', { cookie: COOKIE, origin: `http://127.0.0.1:${port}` });
    await until(() => c.texts.length > 0);
    expect(helloOf(c).viewerId).toBeTruthy();
  });

  it('closes 4404 for an unknown session and for a missing sessionId', async () => {
    await boot();
    expect((await connect('ghost').closed).code).toBe(DESKTOP_VNC_CLOSE_CODES.session_unknown);
    expect((await connect(null).closed).code).toBe(DESKTOP_VNC_CLOSE_CODES.session_unknown);
  });

  it('closes 4410 with a sentence for a session whose desktop another process owns', async () => {
    await boot();
    const c = connect('other-process-session');
    const close = await c.closed;
    expect(close.code).toBe(DESKTOP_VNC_CLOSE_CODES.session_unavailable);
    expect(close.reason).toBe(DESKTOP_CLOSE_SENTENCES.session_unavailable);
    expect(close.reason).toMatch(/No desktop is running for this session in this process/);
  });

  it('closes 4410 for a visible session when no registry is injected at all', async () => {
    await boot({ registry: null });
    expect((await connect('s1').closed).code).toBe(DESKTOP_VNC_CLOSE_CODES.session_unavailable);
  });

  it('keeps every close sentence inside the 123-byte WebSocket limit', () => {
    for (const s of Object.values(DESKTOP_CLOSE_SENTENCES)) {
      expect(Buffer.byteLength(s)).toBeLessThanOrEqual(123);
    }
  });

  it('closes 4429 for the fifth viewer of one session, and frees the slot when one leaves', async () => {
    await boot();
    const four = [connect(), connect(), connect(), connect()];
    await Promise.all(four.map((c) => until(() => c.texts.length > 0)));
    expect(lane.viewers.count('s1')).toBe(4);
    const fifth = connect();
    expect((await fifth.closed).code).toBe(DESKTOP_VNC_CLOSE_CODES.too_many_viewers);
    four[0]?.ws.close();
    await until(() => lane.viewers.count('s1') === 3);
    const again = connect();
    await until(() => again.texts.length > 0);
  });
});

describe('desktop VNC lane: relay', () => {
  it('sends the hello TEXT frame first with a server-issued id, then relays RFB bytes both ways unchanged', async () => {
    await boot();
    const c = connect();
    await until(() => c.texts.length === 1);
    const { viewerId } = helloOf(c);
    expect(viewerId.length).toBeGreaterThanOrEqual(16);
    expect(lane.viewers.has('s1', viewerId)).toBe(true);
    expect(lane.viewers.has('s2', viewerId)).toBe(false);
    expect(lane.viewers.has('s1', 'someone-else')).toBe(false);

    const up = registry.upstreams[0];
    expect(up?.mode).toBe('view');
    const payload = Buffer.from([0, 1, 2, 250, 251, 252]);
    up?.push(Buffer.concat([RFB_VERSION, payload]));
    await until(() => c.binary.length > 0);
    expect(Buffer.concat(c.binary)).toEqual(Buffer.concat([RFB_VERSION, payload]));

    c.ws.send(RFB_VERSION);
    c.ws.send(Buffer.from([4, 0, 0, 0, 1, 2, 3, 4]));
    await until(() => (up?.received.length ?? 0) === 2);
    expect(Buffer.concat(up?.received ?? [])).toEqual(
      Buffer.concat([RFB_VERSION, Buffer.from([4, 0, 0, 0, 1, 2, 3, 4])]),
    );
  });

  it('issues a different viewer id to every socket', async () => {
    await boot();
    const a = connect();
    const b = connect();
    await until(() => a.texts.length > 0 && b.texts.length > 0);
    expect(helloOf(a).viewerId).not.toBe(helloOf(b).viewerId);
  });

  it('ignores client TEXT frames', async () => {
    await boot();
    const c = connect();
    await until(() => c.texts.length > 0);
    c.ws.send(RFB_VERSION.toString());
    c.ws.send(RFB_VERSION);
    await until(() => (registry.upstreams[0]?.received.length ?? 0) === 1);
    expect(registry.upstreams[0]?.received).toHaveLength(1);
  });

  it('refuses a client frame over 1 MB: the socket closes with 1009 and nothing reaches the upstream', async () => {
    await boot();
    const c = connect();
    await until(() => c.texts.length > 0);
    c.ws.send(RFB_VERSION);
    await until(() => (registry.upstreams[0]?.received.length ?? 0) === 1);
    c.ws.send(Buffer.alloc(MAX_DESKTOP_CLIENT_FRAME_BYTES + 1, 7));
    expect((await c.closed).code).toBe(1009);
    expect(registry.upstreams[0]?.received).toHaveLength(1);
    await until(() => registry.upstreams[0]?.destroyedByLane === true);
  });

  it('closes the browser socket when the upstream ends', async () => {
    await boot();
    const c = connect();
    await until(() => c.texts.length > 0);
    registry.upstreams[0]?.push(null);
    expect((await c.closed).code).toBe(1011);
  });
});

describe('desktop VNC lane: lock transitions', () => {
  it('swaps view -> control -> view without closing the socket, re-sending the same hello', async () => {
    await boot();
    const c = connect();
    const other = connect();
    await until(() => c.texts.length === 1 && other.texts.length === 1);
    const { viewerId } = helloOf(c);
    expect(registry.upstreams.map((u) => u.mode)).toEqual(['view', 'view']);

    await registry.takeover('s1', viewerId);
    await until(() => c.texts.length === 2);
    expect(registry.upstreams.filter((u) => u.mode === 'control')).toHaveLength(1);
    expect(registry.upstreams[0]?.destroyedByLane).toBe(true);
    expect(c.texts[1]).toBe(c.texts[0]);
    // Only the holder moved: the other viewer's hello and upstream are untouched.
    expect(other.texts).toHaveLength(1);
    expect(registry.upstreams[1]?.destroyedByLane).toBe(false);

    // The new upstream is the control server: bytes flow through it, after the new handshake.
    const control = registry.upstreams.find((u) => u.mode === 'control');
    control?.push(RFB_VERSION);
    await until(() => c.binary.some((b) => b.equals(RFB_VERSION)));
    c.ws.send(RFB_VERSION);
    await until(() => (control?.received.length ?? 0) === 1);

    registry.handback('s1', viewerId);
    await until(() => c.texts.length === 3);
    expect(c.texts[2]).toBe(c.texts[0]);
    expect(registry.upstreams.map((u) => u.mode)).toEqual(['view', 'view', 'control', 'view']);
    expect(control?.destroyedByLane).toBe(true);
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('drops client frames that are not a new handshake after a swap (leftovers of the old RFB session)', async () => {
    await boot();
    const c = connect();
    await until(() => c.texts.length === 1);
    const { viewerId } = helloOf(c);
    await registry.takeover('s1', viewerId);
    await until(() => c.texts.length === 2);
    const control = registry.upstreams.find((u) => u.mode === 'control');
    c.ws.send(Buffer.from([5, 1, 0, 10, 0, 20])); // a stray pointer event of the old session
    c.ws.send(RFB_VERSION);
    c.ws.send(Buffer.from([1, 2, 3]));
    await until(() => (control?.received.length ?? 0) === 2);
    expect(control?.received[0]).toEqual(RFB_VERSION);
    expect(control?.received[1]).toEqual(Buffer.from([1, 2, 3]));
  });

  it('ignores a transition on another session and a transition that does not name this viewer', async () => {
    await boot();
    registry.addSession('s2');
    const c = connect();
    await until(() => c.texts.length === 1);
    await registry.takeover('s2', 'whoever');
    await registry.takeover('s1', 'a-viewer-that-is-not-me');
    await new Promise((r) => setTimeout(r, 30));
    expect(c.texts).toHaveLength(1);
    expect(registry.upstreams).toHaveLength(1);
  });

  it('a socket closing while it holds the lock triggers hand-back with its own viewer id', async () => {
    await boot();
    const c = connect();
    await until(() => c.texts.length === 1);
    const { viewerId } = helloOf(c);
    await registry.takeover('s1', viewerId);
    await until(() => c.texts.length === 2);
    c.ws.close();
    await until(() => registry.handbacks.length === 1);
    expect(registry.handbacks).toEqual([['s1', viewerId]]);
    await until(() => lane.viewers.count('s1') === 0);
  });

  it('a socket closing without the lock does not hand back', async () => {
    await boot();
    const c = connect();
    const b = connect();
    await until(() => c.texts.length === 1 && b.texts.length === 1);
    await registry.takeover('s1', helloOf(b).viewerId);
    c.ws.close();
    await until(() => lane.viewers.count('s1') === 1);
    expect(registry.handbacks).toEqual([]);
  });

  it('a viewer that closes while its upstream is still opening leaves no upstream behind', async () => {
    registry = new FakeRegistry();
    registry.openDelayMs = 40;
    await boot({ registry });
    const c = connect();
    await c.opened;
    c.ws.close();
    await c.closed;
    await new Promise((r) => setTimeout(r, 120));
    expect(registry.upstreams.every((u) => u.destroyedByLane)).toBe(true);
  });
});
