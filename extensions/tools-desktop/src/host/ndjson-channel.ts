import type { Readable, Writable } from 'node:stream';
import { DesktopError, type DesktopErrorCode } from '../errors';
import type { DesktopChannel, DesktopOp, ProxyOpenRequest } from './types';

export const PROTOCOL_VERSION = 1;
export const MAX_LINE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_OP_TIMEOUT_MS = 10_000;

export interface NdjsonChannelOptions {
  /** The child's stdout (desktopd replies). */
  input: Readable;
  /** The child's stdin (desktopd requests). */
  output: Writable;
  defaultTimeoutMs?: number;
  maxLineBytes?: number;
  /** Called once when the channel closes for any reason (kill the child here). */
  onClose?: () => void;
  /** Receives lines that carry no matching id (stray or malformed replies). */
  onStray?: (line: string) => void;
}

interface Pending {
  resolve(value: unknown): void;
  reject(err: DesktopError): void;
  timer: NodeJS.Timeout;
  detach(): void;
}

const DAEMON_CODES = new Set<string>([
  'input_invalid',
  'unknown_op',
  'forbidden',
  'not_found',
  'too_large',
  'timeout',
  'exec_failed',
  'eval_disabled',
]);

function toDesktopCode(code: unknown): DesktopErrorCode {
  return typeof code === 'string' && DAEMON_CODES.has(code)
    ? (code as DesktopErrorCode)
    : 'exec_failed';
}

/**
 * Request/response matching over a child's stdio. Replies are matched by `id`
 * (so they may arrive out of order), each request has a timeout and an
 * optional AbortSignal, and a closed or over-long stream rejects everything in
 * flight. Pinned by src/__tests__/ndjson-channel.test.ts. Serializing ops per
 * session is the session manager's job, not the channel's.
 */
export function createNdjsonChannel(opts: NdjsonChannelOptions): DesktopChannel {
  const defaultTimeoutMs = opts.defaultTimeoutMs ?? DEFAULT_OP_TIMEOUT_MS;
  const maxLineBytes = opts.maxLineBytes ?? MAX_LINE_BYTES;
  const pending = new Map<number, Pending>();
  let nextId = 1;
  let closed = false;
  let chunks: Buffer[] = [];
  let buffered = 0;

  const failAll = (code: DesktopErrorCode, message: string): void => {
    for (const [id, p] of pending) {
      pending.delete(id);
      clearTimeout(p.timer);
      p.detach();
      p.reject(new DesktopError(code, message));
    }
  };

  const shutdown = (code: DesktopErrorCode, message: string): void => {
    if (closed) return;
    closed = true;
    failAll(code, message);
    opts.output.end();
    opts.input.destroy();
    opts.onClose?.();
  };

  let onOpen: ((req: ProxyOpenRequest) => void) | undefined;
  let onData: ((streamId: number, data: Buffer) => void) | undefined;
  let onStreamClose: ((streamId: number) => void) | undefined;

  /** Unsolicited desktopd lines carry `evt` instead of `id`. Returns false for a malformed one. */
  const handleEvent = (rec: Record<string, unknown>): boolean => {
    const { stream, host, port, data } = rec;
    if (typeof stream !== 'number' || !Number.isInteger(stream)) return false;
    switch (rec.evt) {
      case 'proxy_open':
        if (typeof host !== 'string' || typeof port !== 'number' || !Number.isInteger(port)) {
          return false;
        }
        onOpen?.({ host, port, streamId: stream });
        return true;
      case 'proxy_data':
        if (typeof data !== 'string') return false;
        onData?.(stream, Buffer.from(data, 'base64'));
        return true;
      case 'proxy_close':
        onStreamClose?.(stream);
        return true;
      default:
        return false;
    }
  };

  const handleLine = (line: string): void => {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      opts.onStray?.(line.slice(0, 200));
      return;
    }
    const rec = typeof msg === 'object' && msg !== null ? (msg as Record<string, unknown>) : {};
    if (typeof rec.evt === 'string') {
      if (!handleEvent(rec)) opts.onStray?.(line.slice(0, 200));
      return;
    }
    const id = typeof rec.id === 'number' ? rec.id : undefined;
    const p = id === undefined ? undefined : pending.get(id);
    if (!p || id === undefined) {
      opts.onStray?.(line.slice(0, 200));
      return;
    }
    pending.delete(id);
    clearTimeout(p.timer);
    p.detach();
    if (rec.ok === true) p.resolve(rec);
    else {
      p.reject(
        new DesktopError(
          toDesktopCode(rec.code),
          `desktopd: ${typeof rec.error === 'string' ? rec.error : 'request failed'}`,
        ),
      );
    }
  };

  opts.input.on('data', (chunk: Buffer | string) => {
    if (closed) return;
    let rest = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    while (rest.length > 0) {
      const nl = rest.indexOf(0x0a);
      const segment = nl === -1 ? rest : rest.subarray(0, nl);
      rest = nl === -1 ? Buffer.alloc(0) : rest.subarray(nl + 1);
      if (buffered + segment.length > maxLineBytes) {
        shutdown('too_large', `desktopd line exceeded ${maxLineBytes} bytes`);
        return;
      }
      chunks.push(segment);
      buffered += segment.length;
      if (nl === -1) return;
      const line = Buffer.concat(chunks).toString('utf8');
      chunks = [];
      buffered = 0;
      if (line.length > 0) handleLine(line);
    }
  });
  const onEnd = (): void => shutdown('channel_closed', 'desktopd stream closed');
  opts.input.on('end', onEnd);
  opts.input.on('close', onEnd);
  opts.input.on('error', onEnd);
  opts.output.on('error', onEnd);

  return {
    request<T>(op: DesktopOp, signal?: AbortSignal): Promise<T> {
      if (closed) {
        return Promise.reject(new DesktopError('channel_closed', 'desktop channel is closed'));
      }
      if (signal?.aborted) {
        return Promise.reject(new DesktopError('aborted', `${op.op} aborted before it was sent`));
      }
      const { timeoutMs, ...wire } = op;
      const id = nextId++;
      return new Promise<T>((resolve, reject) => {
        const onAbort = (): void => {
          const p = pending.get(id);
          if (!p) return;
          pending.delete(id);
          clearTimeout(p.timer);
          p.reject(new DesktopError('aborted', `${op.op} aborted`));
        };
        const timer = setTimeout(() => {
          const p = pending.get(id);
          if (!p) return;
          pending.delete(id);
          p.detach();
          p.reject(
            new DesktopError(
              'timeout',
              `${op.op} timed out after ${timeoutMs ?? defaultTimeoutMs} ms`,
            ),
          );
        }, timeoutMs ?? defaultTimeoutMs);
        signal?.addEventListener('abort', onAbort, { once: true });
        pending.set(id, {
          resolve: (v) => resolve(v as T),
          reject,
          timer,
          detach: () => signal?.removeEventListener('abort', onAbort),
        });
        opts.output.write(`${JSON.stringify({ v: PROTOCOL_VERSION, id, ...wire })}\n`);
      });
    },
    onProxyOpen(cb) {
      onOpen = cb;
    },
    onProxyData(cb) {
      onData = cb;
    },
    onProxyClose(cb) {
      onStreamClose = cb;
    },
    async close(): Promise<void> {
      shutdown('channel_closed', 'desktop channel closed');
    },
  };
}
