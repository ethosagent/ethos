// A WebSocket-shaped channel handed to noVNC in place of a URL.
//
// noVNC's `RFB` accepts "a WebSocket-like object" (`Websock.attach` in
// @novnc/novnc core/websock.js checks for `send`, `close`, `binaryType`,
// `onerror`, `onmessage`, `onopen`, `protocol` and `readyState`). The lane's
// first frame is a TEXT `hello`, which must be consumed before RFB sees a byte,
// so the real socket stays ours and RFB gets this view of it:
//
//   - only binary frames are delivered to it (`deliver`);
//   - `close()` ends the channel, NOT the socket. noVNC calls it from
//     `disconnect()`, and the lane re-sends `hello` when it swaps the upstream
//     VNC server (view -> control -> view), after which a NEW channel on the
//     same socket starts a fresh RFB handshake.
//
// Pinned by `__tests__/rfb-channel.test.ts`.

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 3;

/** The part of a real WebSocket this channel forwards to. */
export interface ChannelTransport {
  readonly readyState: number;
  send(data: ArrayBuffer | ArrayBufferView<ArrayBuffer>): void;
}

export class RfbChannel {
  binaryType = 'arraybuffer';
  protocol = '';
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  private ended = false;

  constructor(private readonly transport: ChannelTransport) {}

  get readyState(): number {
    if (this.ended) return CLOSED;
    return this.transport.readyState === OPEN ? OPEN : CONNECTING;
  }

  send(data: ArrayBuffer | ArrayBufferView<ArrayBuffer>): void {
    if (this.ended || this.transport.readyState !== OPEN) return;
    this.transport.send(data);
  }

  /** Ends this channel. Never closes the underlying socket. */
  close(): void {
    this.ended = true;
  }

  /** One binary frame from the lane. Dropped once the channel has ended. */
  deliver(data: ArrayBuffer): void {
    if (this.ended) return;
    this.onmessage?.({ data });
  }

  /** The socket ended under this channel: tell noVNC so it reports a disconnect. */
  fail(): void {
    if (this.ended) return;
    this.ended = true;
    this.onclose?.({});
  }
}
