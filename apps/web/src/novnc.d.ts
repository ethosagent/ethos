// @novnc/novnc 1.7.0 ships plain ES modules and no types (package.json
// `exports: ./core/rfb.js`). This declares only what the desktop view uses.
declare module '@novnc/novnc' {
  /** The WebSocket-like object `RFB` accepts instead of a URL (`RfbChannel`). */
  export interface RfbRawChannel {
    binaryType: string;
    protocol: string;
    readonly readyState: number;
    send(data: ArrayBuffer | ArrayBufferView<ArrayBuffer>): void;
    close(): void;
    onopen: ((event: unknown) => void) | null;
    onmessage: ((event: { data: ArrayBuffer }) => void) | null;
    onerror: ((event: unknown) => void) | null;
    onclose: ((event: unknown) => void) | null;
  }

  export interface RfbOptions {
    shared?: boolean;
    credentials?: { username?: string; password?: string; target?: string };
    wsProtocols?: string[];
  }

  export default class RFB extends EventTarget {
    constructor(target: HTMLElement, urlOrChannel: string | RfbRawChannel, options?: RfbOptions);
    scaleViewport: boolean;
    clipViewport: boolean;
    viewOnly: boolean;
    focusOnClick: boolean;
    background: string;
    focus(): void;
    disconnect(): void;
  }
}
