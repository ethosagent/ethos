import { EthosError } from '@ethosagent/types';
import {
  type DESKTOP_RPC_ERRORS,
  type DesktopLockWire,
  type DesktopStatusWire,
  DesktopStepEffectSchema,
  type DesktopStepWire,
} from '@ethosagent/web-contracts';
import type { DesktopViewerTable, DesktopViewRegistry } from '../desktop/registry';

// Business logic of the `desktop` namespace (plan 08 Task 6.3, D12, D18). Thin on purpose: every
// rule about the input lock lives in the session manager behind `DesktopViewRegistry`, and this
// file never changes the lock itself. It decides only who may ask (session visibility, a live
// viewer socket as the capability token) and which wire refusal an answer maps to
// (`DESKTOP_RPC_ERRORS`, the table the contract test also reads).

/** A refusal with its wire shape; `rpc/desktop.ts` turns it into an `ORPCError`. */
export class DesktopApiError extends Error {
  constructor(
    readonly kind: keyof typeof DESKTOP_RPC_ERRORS,
    message: string,
  ) {
    super(message);
    this.name = 'DesktopApiError';
  }
}

export interface DesktopServiceOptions {
  /** Desktops this process owns (D18). Absent: every call is `session_unavailable`. */
  registry?: DesktopViewRegistry;
  /** The lane's live viewers; a viewer id is only valid while its socket is. */
  viewers: DesktopViewerTable;
  /**
   * Whether the chat session exists and the caller may see it: the same question the chat RPCs ask
   * (`SessionsService.get`). A user sees the desktop of exactly the sessions they can see in chat.
   */
  sessionVisible(sessionId: string): Promise<boolean>;
}

const DEFAULT_STEPS_LIMIT = 50;

const UNAVAILABLE =
  'No desktop is running for this session in this process. (A desktop started by another process, such as the gateway, can only be viewed from that process.)';

function lockHeld(err: unknown): boolean {
  return err instanceof Error && Reflect.get(err, 'desktopCode') === 'lock_held';
}

/** Cursor of a step page: the (runSeq, step) of the last row returned. */
function parseCursor(cursor: string): { runSeq: number; step: number } {
  const m = /^(\d+):(\d+)$/.exec(cursor);
  if (!m) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: 'Malformed desktop.steps cursor',
      action: 'Pass the `next` value of the previous page unchanged.',
    });
  }
  return { runSeq: Number(m[1]), step: Number(m[2]) };
}

export function desktopFramePath(sessionId: string, runSeq: number, step: number): string {
  return `/desktop/frames/${encodeURIComponent(sessionId)}/${runSeq}/${step}.png`;
}

export class DesktopService {
  constructor(private readonly opts: DesktopServiceOptions) {}

  private async requireVisible(sessionId: string): Promise<void> {
    if (!(await this.opts.sessionVisible(sessionId))) {
      throw new DesktopApiError('unknownSession', `No session ${sessionId}.`);
    }
  }

  /** The registry and the live desktop, refusing with the right wire code when either is missing. */
  private async requireRunning(sessionId: string) {
    await this.requireVisible(sessionId);
    const registry = this.opts.registry;
    if (!registry) throw new DesktopApiError('sessionUnavailable', UNAVAILABLE);
    const snapshot = registry.snapshot(sessionId);
    if (!snapshot) {
      throw new DesktopApiError('notRunning', 'No desktop is running for this session.');
    }
    return { registry, snapshot };
  }

  async status(sessionId: string): Promise<DesktopStatusWire> {
    await this.requireVisible(sessionId);
    const snapshot = this.opts.registry?.snapshot(sessionId);
    if (!snapshot) throw new DesktopApiError('sessionUnavailable', UNAVAILABLE);
    // The human variant omits `viewerId`: status is readable by every viewer, and the id is the
    // capability token for take-over and hand-back (DesktopLockSchema).
    const lock: DesktopLockWire =
      snapshot.lock.holder === 'human'
        ? { holder: 'human', since: new Date(snapshot.lock.since).toISOString() }
        : snapshot.lock;
    // Same recorded rows `steps()` lists; `run.step` is a counter, so it cannot name a frame.
    const framed = await this.opts.registry?.latestFramedStep(sessionId);
    return {
      state: 'running',
      lock,
      screen: snapshot.screen,
      run: snapshot.run,
      network: snapshot.network,
      guarded: snapshot.guarded,
      viewers: this.opts.viewers.count(sessionId),
      frame: framed ? desktopFramePath(sessionId, framed.runSeq, framed.step) : null,
    };
  }

  async takeover(sessionId: string, viewerId: string) {
    const { registry } = await this.requireRunning(sessionId);
    // The id must be one this server issued to a live socket of THIS session: a client-chosen id
    // would let one tab take the lock for a viewer that does not exist and never hand it back.
    if (!this.opts.viewers.has(sessionId, viewerId)) {
      throw new DesktopApiError(
        'notHolder',
        'That viewer is not connected to this desktop. Reopen the desktop view.',
      );
    }
    try {
      const { since } = await registry.takeover(sessionId, viewerId);
      return {
        lock: { holder: 'human' as const, viewerId, since: new Date(since).toISOString() },
      };
    } catch (err) {
      if (lockHeld(err)) {
        throw new DesktopApiError('lockHeld', 'Another viewer already has control of the desktop.');
      }
      throw err;
    }
  }

  async handback(sessionId: string, viewerId: string) {
    const { registry, snapshot } = await this.requireRunning(sessionId);
    if (!this.opts.viewers.has(sessionId, viewerId)) {
      throw new DesktopApiError(
        'notHolder',
        'That viewer is not connected to this desktop. Reopen the desktop view.',
      );
    }
    // Nobody holds it any more (a timeout or a closed tab got there first): the caller's intent is
    // already true, so this is not an error.
    if (snapshot.lock.holder !== 'human') return { lock: { holder: 'agent' as const } };
    try {
      registry.handback(sessionId, viewerId);
    } catch (err) {
      if (lockHeld(err)) {
        throw new DesktopApiError(
          'notHolder',
          'Only the viewer who took control can hand it back.',
        );
      }
      throw err;
    }
    return { lock: { holder: 'agent' as const } };
  }

  async stop(sessionId: string): Promise<{ stopped: boolean }> {
    await this.requireVisible(sessionId);
    const registry = this.opts.registry;
    if (!registry) throw new DesktopApiError('sessionUnavailable', UNAVAILABLE);
    return { stopped: await registry.stop(sessionId) };
  }

  async steps(input: {
    sessionId: string;
    runSeq?: number | undefined;
    cursor?: string | undefined;
    limit?: number | undefined;
  }): Promise<{ steps: DesktopStepWire[]; next: string | null }> {
    await this.requireVisible(input.sessionId);
    const registry = this.opts.registry;
    if (!registry) return { steps: [], next: null };
    const after = input.cursor === undefined ? undefined : parseCursor(input.cursor);
    const limit = input.limit ?? DEFAULT_STEPS_LIMIT;
    const rows = (await registry.listSteps(input.sessionId, input.runSeq)).filter(
      (r) =>
        after === undefined ||
        r.runSeq > after.runSeq ||
        (r.runSeq === after.runSeq && r.step > after.step),
    );
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      steps: page.map((r) => {
        const effect = DesktopStepEffectSchema.safeParse(r.effect);
        return {
          runSeq: r.runSeq,
          step: r.step,
          ts: new Date(r.ts).toISOString(),
          actor: r.actor,
          tool: r.tool,
          effect: effect.success ? effect.data : 'unknown',
          approval: r.approval,
          frame: r.framePath ? desktopFramePath(input.sessionId, r.runSeq, r.step) : null,
        };
      }),
      next: rows.length > page.length && last ? `${last.runSeq}:${last.step}` : null,
    };
  }

  /** PNG bytes of a recorded frame, or null for an invisible session, no registry or no frame. */
  async frame(sessionId: string, runSeq: number, step: number): Promise<Uint8Array | null> {
    if (!(await this.opts.sessionVisible(sessionId))) return null;
    return (await this.opts.registry?.readFrame(sessionId, runSeq, step)) ?? null;
  }
}
