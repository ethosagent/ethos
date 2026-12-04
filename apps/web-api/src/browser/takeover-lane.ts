import type { IncomingMessage } from 'node:http';
import { type AgentLoop, clarifyUnresolvedMessage } from '@ethosagent/wiring';
import {
  createTakeoverSocket,
  type TakeoverSessionRegistry,
  type TakeoverSocket,
} from './takeover-socket';

// The screencast takeover lane (B3). Same cookie, same Origin policy and the
// same upgrade router as the voice lane. Mounted unconditionally: a lane the
// registry cannot resolve refuses with a sentence naming the reason, and a
// path that simply 404s tells a viewer nothing about WHY it cannot drive the
// browser. Hand-back is `ClarifyBridge.respond` — the same call the chat
// card's button makes through `clarify.respond`, so the two ways out of a
// takeover converge on one resolution path rather than two teardowns.

export interface TakeoverLaneOptions {
  sessions?: TakeoverSessionRegistry;
  /** Read per call: during onboarding the bridge arrives with `bindAgentLoop`. */
  clarifyBridge: () => AgentLoop['clarifyBridge'];
  authenticate(req: IncomingMessage): Promise<boolean>;
  allowedOrigins?: string[];
}

export function createTakeoverLane(opts: TakeoverLaneOptions): TakeoverSocket {
  return createTakeoverSocket({
    ...(opts.sessions ? { sessions: opts.sessions } : {}),
    // Not conditional on the bridge, because the lane's `handback` is not
    // optional: `closed: handed_back` is only ever sent after this reports
    // `resolved: true`, and a process that cannot resolve says so with
    // `handback_failed` rather than reporting a hand-back nothing performed. A
    // deployment with no `ClarifyBridge` has no clarify to park on either, so
    // that branch is unreachable in practice — it exists so the impossible
    // case is loud.
    //
    // The evidence is `ClarifyBridge.respond`'s own return value
    // (`ClarifyRespondOutcome`), not an inference drawn around the call. This
    // used to route through a `respondAndConfirm` helper that registered an
    // `onResolved` listener and tested object identity against the response it
    // had just passed in — which read a FIRST-WRITER-WINS discard as success,
    // because the bridge notifies listeners with the caller's own object even
    // when it throws that answer away. `resolved` now comes from the branch
    // that made the decision.
    handback: async (requestId: string) => {
      const clarifyBridge = opts.clarifyBridge();
      if (!clarifyBridge) {
        return {
          resolved: false as const,
          reason: 'this Ethos process has no clarify bridge to resolve the takeover',
        };
      }
      clarifyBridge.recordPresence('web');
      const outcome = await clarifyBridge.respond({
        requestId,
        answer: 'handed back',
        source: 'user',
      });
      return outcome.resolved
        ? { resolved: true as const }
        : { resolved: false as const, reason: clarifyUnresolvedMessage(outcome.reason) };
    },
    authenticate: opts.authenticate,
    ...(opts.allowedOrigins ? { allowedOrigins: opts.allowedOrigins } : {}),
  });
}
