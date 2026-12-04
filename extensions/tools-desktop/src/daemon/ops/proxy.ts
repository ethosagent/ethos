import { createServer, type Server, type Socket } from 'node:net';
import { OpError } from '../types';
import { type Args, decodeBase64 } from './context';

// desktopd's half of proxy mode (plan 08 D15): an HTTP proxy on container loopback whose
// "network" is the desktopd stdio channel. Each client connection becomes a numbered stream:
// desktopd emits `proxy_open`, `proxy_data` and `proxy_close` events and the host answers with
// the `proxy_accept`, `proxy_refuse`, `proxy_data` and `proxy_close` ops (PROTOCOL.md). The
// allow/deny decision is the host's (src/egress.ts); nothing here dials out. Pinned by
// src/daemon/__tests__/proxy.test.ts.

export const PROXY_HOST = '127.0.0.1';
export const PROXY_PORT = 3128;
const MAX_HEAD_BYTES = 16 * 1024;
const HEAD_TIMEOUT_MS = 30_000;
const MAX_CHUNK_BYTES = 1024 * 1024;
/** Bytes per `proxy_data` event, so a base64 line stays far below the 8 MiB line cap. */
const CHUNK_BYTES = 48 * 1024;

export interface ProxyOptions {
  /** Writes one NDJSON line to the host (an event: `evt`, no `id`). */
  emit(event: Record<string, unknown>): void;
  host?: string;
  /** 0 picks a free port (tests). */
  port?: number;
}

export type ProxyOp = (args: Args) => Promise<Record<string, unknown>>;

export interface Proxy {
  /** Starts listening; resolves to the bound port. */
  listen(): Promise<number>;
  ops: Record<string, ProxyOp>;
  close(): Promise<void>;
}

interface Stream {
  socket: Socket;
  /** Absolute-form http: no `200 Connection Established`, the request head is replayed upstream. */
  plain: boolean;
  /** Bytes to send to the host as soon as it accepts: the plain-http head, or a pipelined tail. */
  replay: Buffer;
  /** The host already knows this stream is over (it refused or closed it); do not echo a close. */
  hostClosed: boolean;
}

interface Target {
  host: string;
  port: number;
  /** True when the request must be replayed to the origin after accept (absolute-form http). */
  plain: boolean;
}

function parseHostPort(authority: string): { host: string; port: number } | null {
  const m = /^(?:\[([0-9A-Fa-f:.]+)\]|([^:\s[\]]+)):(\d{1,5})$/.exec(authority);
  if (!m) return null;
  const port = Number(m[3]);
  if (port < 1 || port > 65535) return null;
  return { host: (m[1] ?? m[2]) as string, port };
}

function parseTarget(requestLine: string): Target | 'bad' | 'method' {
  const parts = requestLine.split(' ');
  if (parts.length !== 3 || !parts[2]?.startsWith('HTTP/')) return 'bad';
  const [method, target] = parts as [string, string, string];
  if (method === 'CONNECT') {
    const hp = parseHostPort(target);
    return hp ? { ...hp, plain: false } : 'bad';
  }
  if (!/^http:\/\//i.test(target)) return 'method';
  try {
    const url = new URL(target);
    return {
      host: url.hostname.replace(/^\[|\]$/g, ''),
      port: url.port === '' ? 80 : Number(url.port),
      plain: true,
    };
  } catch {
    return 'bad';
  }
}

function respond(socket: Socket, status: string, text: string): void {
  const body = `${text}\n`;
  socket.end(
    `HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
  );
}

function streamId(args: Args): number {
  const v = args.stream;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) {
    throw new OpError('input_invalid', 'stream must be a positive integer');
  }
  return v;
}

export function createProxy(opts: ProxyOptions): Proxy {
  const streams = new Map<number, Stream>();
  let nextStream = 1;

  const server: Server = createServer((socket) => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(HEAD_TIMEOUT_MS, () => socket.destroy());
    let buf = Buffer.alloc(0);
    const onHead = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end === -1) {
        if (buf.length > MAX_HEAD_BYTES) {
          socket.off('data', onHead);
          respond(socket, '431 Request Header Fields Too Large', 'request head too large');
        }
        return;
      }
      socket.off('data', onHead);
      socket.pause();
      const head = buf.subarray(0, end + 4);
      const rest = buf.subarray(end + 4);
      const target = parseTarget(head.toString('latin1').split('\r\n')[0] ?? '');
      if (target === 'bad') {
        respond(socket, '400 Bad Request', 'malformed proxy request');
        return;
      }
      if (target === 'method') {
        respond(
          socket,
          '405 Method Not Allowed',
          'this proxy accepts CONNECT and absolute http:// requests',
        );
        return;
      }
      const id = nextStream++;
      const stream: Stream = {
        socket,
        plain: target.plain,
        replay: target.plain ? Buffer.concat([head, rest]) : rest,
        hostClosed: false,
      };
      streams.set(id, stream);
      socket.once('close', () => {
        if (streams.delete(id) && !stream.hostClosed) opts.emit({ evt: 'proxy_close', stream: id });
      });
      opts.emit({ evt: 'proxy_open', stream: id, host: target.host, port: target.port });
    };
    socket.on('data', onHead);
  });

  const lookup = (args: Args): { id: number; stream: Stream } | undefined => {
    const id = streamId(args);
    const stream = streams.get(id);
    return stream ? { id, stream } : undefined;
  };

  const emitData = (id: number, data: Buffer): void => {
    for (let i = 0; i < data.length; i += CHUNK_BYTES) {
      opts.emit({
        evt: 'proxy_data',
        stream: id,
        data: data.subarray(i, i + CHUNK_BYTES).toString('base64'),
      });
    }
  };

  const ops: Record<string, ProxyOp> = {
    async proxy_accept(args) {
      const found = lookup(args);
      if (!found) return {};
      const { id, stream: s } = found;
      s.socket.setTimeout(0);
      if (!s.plain) s.socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      emitData(id, s.replay);
      s.socket.on('data', (chunk: Buffer) => emitData(id, chunk));
      s.socket.resume();
      return {};
    },
    async proxy_refuse(args) {
      const s = lookup(args)?.stream;
      if (!s) return {};
      s.hostClosed = true;
      const reason = typeof args.reason === 'string' ? args.reason.slice(0, 500) : 'refused';
      respond(s.socket, '403 Forbidden', `Ethos desktop proxy: ${reason}`);
      return {};
    },
    async proxy_data(args) {
      const s = lookup(args)?.stream;
      const data = decodeBase64(args.data, MAX_CHUNK_BYTES);
      s?.socket.write(data);
      return {};
    },
    async proxy_close(args) {
      const s = lookup(args)?.stream;
      if (!s) return {};
      s.hostClosed = true;
      s.socket.end();
      return {};
    },
  };

  return {
    ops,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(opts.port ?? PROXY_PORT, opts.host ?? PROXY_HOST, () => {
          server.off('error', reject);
          const addr = server.address();
          resolve(typeof addr === 'object' && addr !== null ? addr.port : PROXY_PORT);
        });
      }),
    close: () =>
      new Promise((resolve) => {
        for (const s of streams.values()) s.socket.destroy();
        server.close(() => resolve());
      }),
  };
}
