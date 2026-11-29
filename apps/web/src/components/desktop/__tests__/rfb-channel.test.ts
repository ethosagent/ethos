import { describe, expect, it, vi } from 'vitest';
import { RfbChannel } from '../rfb-channel';

// The channel noVNC's `Websock.attach` checks for these props by name
// (@novnc/novnc core/websock.js `rawChannelProps`).
const NOVNC_PROPS = [
  'send',
  'close',
  'binaryType',
  'onerror',
  'onmessage',
  'onopen',
  'protocol',
  'readyState',
];

function transport(readyState = 1) {
  return { readyState, send: vi.fn() };
}

describe('RfbChannel', () => {
  it('has every property noVNC requires of a raw channel', () => {
    const ch = new RfbChannel(transport());
    const props = [...Object.keys(ch), ...Object.getOwnPropertyNames(Object.getPrototypeOf(ch))];
    for (const prop of NOVNC_PROPS) expect(props).toContain(prop);
  });

  it('is open exactly when the socket is, and forwards sends', () => {
    const t = transport(1);
    const ch = new RfbChannel(t);
    expect(ch.readyState).toBe(1);
    ch.send(new Uint8Array([1]));
    expect(t.send).toHaveBeenCalledOnce();
    expect(new RfbChannel(transport(0)).readyState).toBe(0);
  });

  it('delivers binary frames to onmessage', () => {
    const ch = new RfbChannel(transport());
    const seen: ArrayBuffer[] = [];
    ch.onmessage = (e) => seen.push(e.data);
    const bytes = new ArrayBuffer(3);
    ch.deliver(bytes);
    expect(seen).toEqual([bytes]);
  });

  it('close() ends the channel but never the socket, and drops later frames', () => {
    const t = { readyState: 1, send: vi.fn(), close: vi.fn() };
    const ch = new RfbChannel(t);
    const onmessage = vi.fn();
    ch.onmessage = onmessage;
    ch.close();
    expect(ch.readyState).toBe(3);
    ch.deliver(new ArrayBuffer(1));
    ch.send(new Uint8Array([1]));
    expect(onmessage).not.toHaveBeenCalled();
    expect(t.send).not.toHaveBeenCalled();
    expect(t.close).not.toHaveBeenCalled();
  });

  it('fail() tells noVNC the socket went away, once', () => {
    const ch = new RfbChannel(transport());
    const onclose = vi.fn();
    ch.onclose = onclose;
    ch.fail();
    ch.fail();
    expect(onclose).toHaveBeenCalledTimes(1);
    expect(ch.readyState).toBe(3);
  });
});
