import { describe, expect, it, vi } from 'vitest';
import {
  type ControlAction,
  controlReducer,
  type DesktopControlRpc,
  INITIAL_CONTROL_STATE,
  runControl,
} from '../desktop-actions';

function fakeRpc(over: Partial<DesktopControlRpc> = {}): DesktopControlRpc {
  return {
    takeover: vi.fn(async () => ({})),
    handback: vi.fn(async () => ({})),
    stop: vi.fn(async () => ({})),
    ...over,
  };
}

async function run(
  rpc: DesktopControlRpc,
  op: 'takeover' | 'handback' | 'stop',
  viewerId: string | null = 'v_1',
) {
  const actions: ControlAction[] = [];
  await runControl(rpc, op, { sessionId: 's_1', viewerId }, (a) => actions.push(a));
  return actions;
}

describe('"Take over"', () => {
  it('calls desktop.takeover with the server-issued viewer id and is pending first', async () => {
    const rpc = fakeRpc();
    const actions = await run(rpc, 'takeover');
    expect(rpc.takeover).toHaveBeenCalledWith({ sessionId: 's_1', viewerId: 'v_1' });
    expect(actions).toEqual([
      { type: 'start', op: 'takeover' },
      { type: 'done', op: 'takeover' },
    ]);
  });

  it('is disabled (pending) for the whole call and enabled again after', async () => {
    let release: () => void = () => undefined;
    const rpc = fakeRpc({
      takeover: () => new Promise((resolve) => (release = () => resolve({}))),
    });
    let state = INITIAL_CONTROL_STATE;
    const pending = runControl(rpc, 'takeover', { sessionId: 's_1', viewerId: 'v_1' }, (a) => {
      state = controlReducer(state, a);
    });
    expect(state.pending).toBe('takeover');
    release();
    await pending;
    expect(state).toMatchObject({ pending: null, holding: true });
  });

  it('409 shows "Another viewer has control" and does not hold the lock', async () => {
    const rpc = fakeRpc({
      takeover: vi.fn(async () => Promise.reject({ status: 409, code: 'CONFLICT' })),
    });
    let state = INITIAL_CONTROL_STATE;
    await runControl(rpc, 'takeover', { sessionId: 's_1', viewerId: 'v_1' }, (a) => {
      state = controlReducer(state, a);
    });
    expect(state).toMatchObject({
      pending: null,
      holding: false,
      notice: 'Another viewer has control',
    });
  });

  it('does not call the server before the hello frame has issued an id', async () => {
    const rpc = fakeRpc();
    const actions = await run(rpc, 'takeover', null);
    expect(rpc.takeover).not.toHaveBeenCalled();
    expect(actions).toEqual([
      { type: 'fail', op: 'takeover', notice: 'The live view is not connected yet' },
    ]);
  });
});

describe('"Hand back" and "Stop desktop"', () => {
  it('hand-back releases the lock', async () => {
    const rpc = fakeRpc();
    let state = { ...INITIAL_CONTROL_STATE, holding: true };
    await runControl(rpc, 'handback', { sessionId: 's_1', viewerId: 'v_1' }, (a) => {
      state = controlReducer(state, a);
    });
    expect(rpc.handback).toHaveBeenCalledWith({ sessionId: 's_1', viewerId: 'v_1' });
    expect(state.holding).toBe(false);
  });

  it('stop needs no viewer id and marks the desktop stopped', async () => {
    const rpc = fakeRpc();
    let state = INITIAL_CONTROL_STATE;
    await runControl(rpc, 'stop', { sessionId: 's_1', viewerId: null }, (a) => {
      state = controlReducer(state, a);
    });
    expect(rpc.stop).toHaveBeenCalledWith({ sessionId: 's_1' });
    expect(state.stopped).toBe(true);
  });

  it('a lock taken away from this viewer clears holding', () => {
    const held = { ...INITIAL_CONTROL_STATE, holding: true };
    expect(controlReducer(held, { type: 'released' }).holding).toBe(false);
    expect(controlReducer(INITIAL_CONTROL_STATE, { type: 'released' })).toBe(INITIAL_CONTROL_STATE);
  });
});
