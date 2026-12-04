import { z } from 'zod';

// ---------------------------------------------------------------------------
// Desktop live view and take-over — wire shapes for the `desktop` namespace
// (plan/phases/08-desktop-computer-use.md Task 6.1, D12, D18). Every object is
// strict, so a new server field never reaches the wire by accident.
//
// Errors use the existing envelope (an ORPCError code plus a status), not data:
//   NOT_FOUND 404            unknown session
//   UNAUTHORIZED 401         no valid cookie or bearer
//   CONFLICT 409             `session_unavailable` (D18: another process owns the
//                            desktop) on status; `lock_held` on takeover
//   PRECONDITION_FAILED 412  `not_running` on takeover: no desktop is up
//   FORBIDDEN 403            handback by a viewer that is not the holder
// `DESKTOP_RPC_ERRORS` is that table; the handler (apps/web-api, Task 6.3) and
// `__tests__/desktop-contract.test.ts` both read it.
// ---------------------------------------------------------------------------

/** The refusals a `desktop.*` procedure answers with: code, HTTP status, machine reason. */
export const DESKTOP_RPC_ERRORS = {
  unknownSession: { code: 'NOT_FOUND', status: 404 },
  unauthenticated: { code: 'UNAUTHORIZED', status: 401 },
  sessionUnavailable: { code: 'CONFLICT', status: 409, reason: 'session_unavailable' },
  lockHeld: { code: 'CONFLICT', status: 409, reason: 'lock_held' },
  notRunning: { code: 'PRECONDITION_FAILED', status: 412, reason: 'not_running' },
  notHolder: { code: 'FORBIDDEN', status: 403 },
} as const;

export const DesktopStateSchema = z.enum(['starting', 'running', 'stopped']);
export const DesktopNetworkSchema = z.enum(['none', 'proxy']);
export const DesktopStepActorSchema = z.enum(['agent', 'human', 'system']);
export const DesktopStepApprovalSchema = z.enum(['none', 'asked', 'granted', 'denied']);
/** The model-declared effect of an action (D13) plus `none`. */
export const DesktopStepEffectSchema = z.enum([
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
]);

/**
 * Who holds the input lock (D12): the agent, nobody, or a human viewer. The
 * human variant omits `viewerId` on purpose: status is readable by every viewer
 * and the id is the capability token for take-over and hand-back, issued to one
 * socket by the `hello` frame (`DesktopVncHelloSchema`). `desktop.takeover`'s
 * own output still echoes it to the caller that already holds it.
 */
export const DesktopLockSchema = z.discriminatedUnion('holder', [
  z.strictObject({ holder: z.literal('agent') }),
  z.strictObject({ holder: z.literal('idle') }),
  z.strictObject({
    holder: z.literal('human'),
    /** ISO-8601 instant the human took the lock. */
    since: z.string().min(1),
  }),
]);
export type DesktopLockWire = z.infer<typeof DesktopLockSchema>;

const SessionRef = z.strictObject({ sessionId: z.string().min(1) });
const ViewerRef = z.strictObject({ sessionId: z.string().min(1), viewerId: z.string().min(1) });

// ----- status -------------------------------------------------------------

export const DesktopStatusInputSchema = SessionRef;
export const DesktopStatusOutputSchema = z.strictObject({
  state: DesktopStateSchema,
  lock: DesktopLockSchema,
  screen: z.strictObject({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  }),
  /** The current run, or null between runs. */
  run: z
    .strictObject({
      runSeq: z.number().int().nonnegative(),
      step: z.number().int().nonnegative(),
      maxSteps: z.number().int().positive(),
    })
    .nullable(),
  network: DesktopNetworkSchema,
  /** True when untrusted screen content armed the guarded posture (D14). */
  guarded: z.boolean(),
  viewers: z.number().int().nonnegative(),
  /**
   * `/desktop/frames/<sessionId>/<runSeq>/<step>.png` of the newest recorded step that has a frame,
   * or null when none does (`desktop.recording.frames: false`, or nothing recorded yet). It is not
   * `run.step`: that is the step counter, and the current step may be a system row with no frame.
   */
  frame: z.string().nullable(),
});
export type DesktopStatusWire = z.infer<typeof DesktopStatusOutputSchema>;

// ----- takeover / handback ------------------------------------------------

export const DesktopTakeoverInputSchema = ViewerRef;
export const DesktopTakeoverOutputSchema = z.strictObject({
  lock: z.strictObject({
    holder: z.literal('human'),
    viewerId: z.string().min(1),
    since: z.string().min(1),
  }),
});

export const DesktopHandbackInputSchema = ViewerRef;
export const DesktopHandbackOutputSchema = z.strictObject({
  lock: z.strictObject({ holder: z.literal('agent') }),
});

// ----- stop ---------------------------------------------------------------

export const DesktopStopInputSchema = SessionRef;
export const DesktopStopOutputSchema = z.strictObject({ stopped: z.boolean() });

// ----- steps --------------------------------------------------------------

export const DESKTOP_STEPS_MAX_LIMIT = 200;

export const DesktopStepsInputSchema = z.strictObject({
  sessionId: z.string().min(1),
  runSeq: z.number().int().nonnegative().optional(),
  cursor: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(DESKTOP_STEPS_MAX_LIMIT).optional(),
});
export const DesktopStepWireSchema = z.strictObject({
  runSeq: z.number().int().nonnegative(),
  step: z.number().int().nonnegative(),
  /** ISO-8601. */
  ts: z.string().min(1),
  actor: DesktopStepActorSchema,
  tool: z.string(),
  effect: DesktopStepEffectSchema,
  approval: DesktopStepApprovalSchema,
  /** `/desktop/frames/<sessionId>/<runSeq>/<step>.png`, or null when frames are not recorded. */
  frame: z.string().nullable(),
});
export type DesktopStepWire = z.infer<typeof DesktopStepWireSchema>;
export const DesktopStepsOutputSchema = z.strictObject({
  steps: z.array(DesktopStepWireSchema),
  /** Cursor for the next page, or null at the end. */
  next: z.string().nullable(),
});
