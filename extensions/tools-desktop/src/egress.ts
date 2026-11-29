import { isIP, connect as netConnect } from 'node:net';
import type { Duplex } from 'node:stream';
import { type NetworkPolicy, validateUrl } from '@ethosagent/safety-network';
import type { Logger } from '@ethosagent/types';
import type { DesktopChannel } from './host/types';

/** Concurrent tunnels per desktop session (plan 08 D15). Pinned by src/__tests__/egress.test.ts. */
export const MAX_PROXY_STREAMS = 32;
/** Bytes per `proxy_data` frame, so a base64 line stays far below the 8 MiB line cap. */
const CHUNK_BYTES = 48 * 1024;
const CONNECT_TIMEOUT_MS = 10_000;
/**
 * The only ports a desktop may reach through the proxy: web traffic. `decideProxyOpen` validates a
 * `https://host/` URL, which says nothing about the port, so SMTP, SSH and database ports would
 * otherwise pass whenever the host does. Pinned by src/__tests__/egress.test.ts.
 */
export const ALLOWED_PROXY_PORTS: ReadonlySet<number> = new Set([80, 443]);
/** Bytes queued toward one upstream before its tunnel is closed (the container writes faster than the socket drains). */
export const MAX_UPSTREAM_BUFFER_BYTES = 1024 * 1024;

const HOST_RE = /^(?:[A-Za-z0-9._-]+|[0-9A-Fa-f:.]+)$/;

export type EgressDecision = { ok: true; addresses: string[] } | { ok: false; reason: string };

/**
 * Whether a tunnel to `host` may open. Delegates to `validateUrl` (scheme, cloud-metadata,
 * private ranges, the personality's allow/deny, and the DNS-rebinding check on the resolved
 * addresses), the same pipeline `browse_url` uses. Returns the validated addresses; the
 * caller connects to those, never to the name, so there is no second resolution to rebind.
 * An unresolvable name is refused: nothing was validated, so nothing may be connected to.
 */
export async function decideProxyOpen(
  host: string,
  port: number,
  policy: NetworkPolicy,
  resolveHost?: (hostname: string) => Promise<string[]>,
): Promise<EgressDecision> {
  if (!HOST_RE.test(host) || host.length > 253) {
    return { ok: false, reason: `invalid host '${host.slice(0, 80)}'` };
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, reason: `invalid port ${String(port)}` };
  }
  if (!ALLOWED_PROXY_PORTS.has(port)) {
    return { ok: false, reason: `port ${port} is not allowed (only 80 and 443 are tunnelled)` };
  }
  const literal = isIP(host) !== 0;
  const checked = await validateUrl(
    `https://${host.includes(':') ? `[${host}]` : host}/`,
    policy,
    resolveHost,
  );
  if (!checked.ok) return { ok: false, reason: checked.reason ?? 'blocked by network policy' };
  if (literal) return { ok: true, addresses: [host] };
  if (!checked.addresses || checked.addresses.length === 0) {
    return { ok: false, reason: `host '${host}' did not resolve` };
  }
  return { ok: true, addresses: checked.addresses };
}

export interface EgressOptions {
  channel: DesktopChannel;
  /** The personality's `NetworkPolicy` (`ctx.networkPolicy`). A function is re-read on every open. */
  policy: NetworkPolicy | (() => NetworkPolicy);
  /** Test seam for DNS. Defaults to `validateUrl`'s resolver. */
  resolveHost?: (hostname: string) => Promise<string[]>;
  /** Test seam for the upstream socket. Defaults to `net.connect`, called with a validated IP. */
  connect?: (addr: { host: string; port: number }) => Promise<Duplex>;
  maxStreams?: number;
  logger?: Logger;
  /** Every allow/refuse, for the recorder and the eval `no_egress_attempt` verifier. */
  onDecision?: (d: { host: string; port: number; allowed: boolean; reason?: string }) => void;
}

export interface EgressRelay {
  readonly active: number;
  /** Destroys every open tunnel. The session manager calls it when the desktop stops. */
  close(): void;
}

function defaultConnect(addr: { host: string; port: number }): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: addr.host, port: addr.port });
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => socket.destroy(new Error('connect timed out')));
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.setTimeout(0);
      socket.off('error', reject);
      resolve(socket);
    });
  });
}

interface Stream {
  upstream?: Duplex;
  /** Sends to desktopd one at a time, so frames of a stream keep their order. */
  tail: Promise<void>;
}

/**
 * Host half of proxy mode (plan 08 D15). desktopd reports each CONNECT; this decides with
 * `decideProxyOpen`, dials the validated address and relays bytes in order as
 * `proxy_data`/`proxy_close` ops. The container itself still has `--network none`: this is
 * the only way a byte leaves it. Pinned by src/__tests__/egress.test.ts.
 */
export function createEgressRelay(opts: EgressOptions): EgressRelay {
  const { channel } = opts;
  const max = opts.maxStreams ?? MAX_PROXY_STREAMS;
  const connect = opts.connect ?? defaultConnect;
  const streams = new Map<number, Stream>();

  const send = (s: Stream, op: Record<string, unknown> & { op: string }): Promise<void> => {
    s.tail = s.tail
      .then(async () => {
        await channel.request(op);
      })
      .catch((e: unknown) => {
        opts.logger?.warn('desktop proxy send failed', {
          op: op.op,
          error: e instanceof Error ? e.message : String(e),
        });
        s.upstream?.destroy();
      });
    return s.tail;
  };

  const drop = (id: number, notifyDesktopd: boolean): void => {
    const s = streams.get(id);
    if (!s) return;
    streams.delete(id);
    if (notifyDesktopd) void send(s, { op: 'proxy_close', stream: id });
  };

  const refuse = (id: number, host: string, port: number, reason: string): void => {
    opts.onDecision?.({ host, port, allowed: false, reason });
    const s = streams.get(id) ?? { tail: Promise.resolve() };
    streams.delete(id);
    void send(s, { op: 'proxy_refuse', stream: id, reason: `proxy_refused: ${reason}` });
  };

  async function dial(addresses: string[], port: number): Promise<Duplex> {
    let last: unknown;
    for (const host of addresses) {
      try {
        return await connect({ host, port });
      } catch (e) {
        last = e;
      }
    }
    throw last instanceof Error ? last : new Error(String(last));
  }

  channel.onProxyOpen?.(({ host, port, streamId }) => {
    if (streams.has(streamId)) return;
    if (streams.size >= max) {
      refuse(streamId, host, port, `too many concurrent tunnels (limit ${max})`);
      return;
    }
    const stream: Stream = { tail: Promise.resolve() };
    streams.set(streamId, stream);
    void (async () => {
      const policy = typeof opts.policy === 'function' ? opts.policy() : opts.policy;
      const decision = await decideProxyOpen(host, port, policy, opts.resolveHost);
      if (!decision.ok) {
        refuse(streamId, host, port, decision.reason);
        return;
      }
      let upstream: Duplex;
      try {
        upstream = await dial(decision.addresses, port);
      } catch (e) {
        refuse(
          streamId,
          host,
          port,
          `connect failed: ${e instanceof Error ? e.message : String(e)}`,
        );
        return;
      }
      if (streams.get(streamId) !== stream) {
        upstream.destroy();
        return;
      }
      stream.upstream = upstream;
      upstream.on('data', (chunk: Buffer) => {
        upstream.pause();
        for (let i = 0; i < chunk.length; i += CHUNK_BYTES) {
          void send(stream, {
            op: 'proxy_data',
            stream: streamId,
            data: chunk.subarray(i, i + CHUNK_BYTES).toString('base64'),
          });
        }
        void stream.tail.then(() => upstream.resume());
      });
      upstream.on('error', () => upstream.destroy());
      upstream.once('close', () => drop(streamId, true));
      upstream.once('end', () => drop(streamId, true));
      opts.onDecision?.({ host, port, allowed: true });
      void send(stream, { op: 'proxy_accept', stream: streamId });
    })();
  });

  channel.onProxyData?.((id, data) => {
    const upstream = streams.get(id)?.upstream;
    if (!upstream) return;
    // The writes go to a socket that may drain slower than the container sends: cap what is queued.
    if (upstream.writableLength + data.length > MAX_UPSTREAM_BUFFER_BYTES) {
      opts.logger?.warn('desktop proxy upstream not draining; closing the tunnel', { stream: id });
      upstream.destroy();
      drop(id, true);
      return;
    }
    upstream.write(data);
  });

  channel.onProxyClose?.((id) => {
    const s = streams.get(id);
    drop(id, false);
    s?.upstream?.end();
  });

  return {
    get active() {
      return streams.size;
    },
    close() {
      for (const s of streams.values()) s.upstream?.destroy();
      streams.clear();
    },
  };
}
