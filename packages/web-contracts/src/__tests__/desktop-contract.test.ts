import { describe, expect, it } from 'vitest';
import {
  DESKTOP_MAX_VIEWERS_PER_SESSION,
  DESKTOP_VNC_CLOSE_CODES,
  DESKTOP_VNC_SOCKET_PATH,
  DesktopVncHelloSchema,
  desktopVncCloseReason,
} from '../desktop-socket';
import { contract } from '../router';
import {
  DESKTOP_RPC_ERRORS,
  DesktopHandbackInputSchema,
  DesktopHandbackOutputSchema,
  DesktopLockSchema,
  DesktopStatusInputSchema,
  DesktopStatusOutputSchema,
  DesktopStepEffectSchema,
  DesktopStepsInputSchema,
  DesktopStepsOutputSchema,
  DesktopStopInputSchema,
  DesktopStopOutputSchema,
  DesktopTakeoverInputSchema,
  DesktopTakeoverOutputSchema,
} from '../schemas';

// plan 08 Task 6.1. Every example is the plan's own JSON.

function roundTrips(schema: { parse(v: unknown): unknown }, value: unknown) {
  const once = schema.parse(value);
  expect(once).toEqual(value);
  expect(schema.parse(JSON.parse(JSON.stringify(once)))).toEqual(value);
}

describe('DesktopStepEffectSchema', () => {
  it("round-trips every effect including the native adapter's unknown", () => {
    for (const effect of [
      'none',
      'navigate',
      'edit',
      'submit',
      'send',
      'pay',
      'delete',
      'install',
      'irreversible',
      'unknown',
    ]) {
      roundTrips(DesktopStepEffectSchema, effect);
    }
    expect(DesktopStepEffectSchema.safeParse('bogus').success).toBe(false);
  });
});

describe('desktop socket constants', () => {
  it('pins the path and the six close codes', () => {
    expect(DESKTOP_VNC_SOCKET_PATH).toBe('/desktop/vnc/ws');
    expect(DESKTOP_VNC_CLOSE_CODES).toEqual({
      unauthenticated: 4401,
      forbidden: 4403,
      session_unknown: 4404,
      lock_held: 4409,
      session_unavailable: 4410,
      too_many_viewers: 4429,
    });
    expect(DESKTOP_MAX_VIEWERS_PER_SESSION).toBe(4);
  });

  it('maps a code back to its name', () => {
    expect(desktopVncCloseReason(4409)).toBe('lock_held');
    expect(desktopVncCloseReason(1000)).toBeUndefined();
  });

  it('round-trips the hello text frame and refuses anything else', () => {
    roundTrips(DesktopVncHelloSchema, { type: 'hello', viewerId: 'v_7f3a' });
    expect(DesktopVncHelloSchema.safeParse({ type: 'hello' }).success).toBe(false);
    expect(DesktopVncHelloSchema.safeParse({ type: 'hello', viewerId: '' }).success).toBe(false);
    expect(DesktopVncHelloSchema.safeParse({ type: 'bye', viewerId: 'v' }).success).toBe(false);
    expect(
      DesktopVncHelloSchema.safeParse({ type: 'hello', viewerId: 'v', extra: 1 }).success,
    ).toBe(false);
  });
});

describe('desktop contract', () => {
  it('exposes status, takeover, handback, stop and steps', () => {
    expect(Object.keys(contract.desktop).sort()).toEqual([
      'handback',
      'status',
      'steps',
      'stop',
      'takeover',
    ]);
  });

  it('pins the error table to the plan', () => {
    expect(DESKTOP_RPC_ERRORS.unknownSession).toMatchObject({ code: 'NOT_FOUND', status: 404 });
    expect(DESKTOP_RPC_ERRORS.unauthenticated).toMatchObject({ code: 'UNAUTHORIZED', status: 401 });
    expect(DESKTOP_RPC_ERRORS.sessionUnavailable).toMatchObject({
      code: 'CONFLICT',
      status: 409,
      reason: 'session_unavailable',
    });
    expect(DESKTOP_RPC_ERRORS.lockHeld).toMatchObject({
      code: 'CONFLICT',
      status: 409,
      reason: 'lock_held',
    });
    expect(DESKTOP_RPC_ERRORS.notRunning).toMatchObject({
      code: 'PRECONDITION_FAILED',
      status: 412,
      reason: 'not_running',
    });
    expect(DESKTOP_RPC_ERRORS.notHolder).toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });

  it('status round-trips the plan example, with and without a run', () => {
    roundTrips(DesktopStatusInputSchema, { sessionId: 's_1' });
    const example = {
      state: 'running',
      lock: { holder: 'agent' },
      screen: { width: 1280, height: 800 },
      run: { runSeq: 3, step: 14, maxSteps: 80 },
      network: 'none',
      guarded: false,
      viewers: 1,
      frame: '/desktop/frames/s_1/3/12.png',
    };
    roundTrips(DesktopStatusOutputSchema, example);
    roundTrips(DesktopStatusOutputSchema, { ...example, frame: null });
    // `frame` is required: a server that forgets it must not pass the wire.
    const { frame: _frame, ...withoutFrame } = example;
    expect(DesktopStatusOutputSchema.safeParse(withoutFrame).success).toBe(false);
    roundTrips(DesktopStatusOutputSchema, { ...example, run: null, lock: { holder: 'idle' } });
    // The viewerId is the server-issued capability token (hello frame); status
    // is readable by every viewer, so the human variant must not carry it.
    roundTrips(DesktopStatusOutputSchema, {
      ...example,
      lock: { holder: 'human', since: '2026-11-27T10:04:11Z' },
    });
    expect(
      DesktopStatusOutputSchema.safeParse({
        ...example,
        lock: { holder: 'human', viewerId: 'v_7f3a', since: 'x' },
      }).success,
    ).toBe(false);
    expect(DesktopStatusOutputSchema.safeParse({ ...example, network: 'host' }).success).toBe(
      false,
    );
    expect(DesktopStatusOutputSchema.safeParse({ ...example, extra: 1 }).success).toBe(false);
  });

  it('lock is a discriminated union and a human lock needs since, never a viewerId', () => {
    roundTrips(DesktopLockSchema, { holder: 'agent' });
    roundTrips(DesktopLockSchema, { holder: 'human', since: 'x' });
    expect(
      DesktopLockSchema.safeParse({ holder: 'human', viewerId: 'v', since: 'x' }).success,
    ).toBe(false);
    expect(DesktopLockSchema.safeParse({ holder: 'human' }).success).toBe(false);
    expect(DesktopLockSchema.safeParse({ holder: 'robot' }).success).toBe(false);
  });

  it('takeover round-trips the plan example', () => {
    roundTrips(DesktopTakeoverInputSchema, { sessionId: 's_1', viewerId: 'v_7f3a' });
    roundTrips(DesktopTakeoverOutputSchema, {
      lock: { holder: 'human', viewerId: 'v_7f3a', since: '2026-11-27T10:04:11Z' },
    });
    expect(DesktopTakeoverOutputSchema.safeParse({ lock: { holder: 'agent' } }).success).toBe(
      false,
    );
    expect(DesktopTakeoverInputSchema.safeParse({ sessionId: 's_1' }).success).toBe(false);
  });

  it('handback round-trips the plan example', () => {
    roundTrips(DesktopHandbackInputSchema, { sessionId: 's_1', viewerId: 'v_7f3a' });
    roundTrips(DesktopHandbackOutputSchema, { lock: { holder: 'agent' } });
  });

  it('stop round-trips', () => {
    roundTrips(DesktopStopInputSchema, { sessionId: 's_1' });
    roundTrips(DesktopStopOutputSchema, { stopped: true });
  });

  it('steps round-trips the plan example and bounds limit at 200', () => {
    roundTrips(DesktopStepsInputSchema, { sessionId: 's_1' });
    roundTrips(DesktopStepsInputSchema, { sessionId: 's_1', runSeq: 3, cursor: 'c', limit: 200 });
    expect(DesktopStepsInputSchema.safeParse({ sessionId: 's_1', limit: 201 }).success).toBe(false);
    expect(DesktopStepsInputSchema.safeParse({ sessionId: 's_1', limit: 0 }).success).toBe(false);
    const step = {
      runSeq: 3,
      step: 14,
      ts: '2026-11-27T10:04:11Z',
      actor: 'agent',
      tool: 'desktop_click',
      effect: 'edit',
      approval: 'none',
      frame: '/desktop/frames/s_1/3/14.png',
    };
    roundTrips(DesktopStepsOutputSchema, { steps: [step], next: null });
    roundTrips(DesktopStepsOutputSchema, { steps: [{ ...step, frame: null }], next: 'c2' });
    expect(
      DesktopStepsOutputSchema.safeParse({ steps: [{ ...step, effect: 'explode' }], next: null })
        .success,
    ).toBe(false);
  });
});
