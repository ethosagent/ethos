import type { ClarifyBridge } from '@ethosagent/core';
import { ClarifyNoSurfaceError, ClarifyTimedOutNoDefaultError } from '@ethosagent/core';
import type { ClarifySurfaceType, Tool, ToolResult } from '@ethosagent/types';
import { DESKTOP_DESCRIPTIONS } from '../descriptions';
import {
  asArgs,
  DESKTOP_CAPABILITIES,
  type DesktopToolDeps,
  guarded,
  intArg,
  runAction,
  strArg,
  toolFailure,
} from './common';

// ---------------------------------------------------------------------------
// desktop_request_takeover (plan 08 Task 6.4, D12)
//
// The agent asks the person to do one step on the desktop. The request IS a clarify of kind
// `desktop_takeover`, so surfaces draw a panel with an "Open desktop" action. Unlike the browser
// takeover, nothing is locked on request: the lock becomes human only when the person presses
// Take over in the desktop view (the `desktop.takeover` RPC, through the manager), and returns to
// the agent on a hand-back there, a clarify answer, a timeout, an abort or the session stopping.
//
// The one invariant: a human-held lock never outlives this call. It is released in the `finally`
// on every exit, not at four call sites a fifth exit could slip past. Pinned by
// src/__tests__/request-takeover.test.ts (answer, timeout, abort and session stop).
// ---------------------------------------------------------------------------

const DEFAULT_TIMEOUT_S = 900;
const MAX_TIMEOUT_S = 900;

export function createRequestTakeoverTool(deps: DesktopToolDeps, bridge: ClarifyBridge): Tool {
  const { manager } = deps;
  return {
    name: 'desktop_request_takeover',
    description: DESKTOP_DESCRIPTIONS.desktop_request_takeover,
    toolset: 'desktop',
    maxResultChars: 8_000,
    outputIsUntrusted: true,
    capabilities: DESKTOP_CAPABILITIES,
    isAvailable: () => deps.availability?.().ok ?? true,
    schema: {
      type: 'object',
      required: ['reason'],
      properties: {
        reason: {
          type: 'string',
          description:
            'What the person needs to do, in one sentence. It is shown to them verbatim ("sign in to the bank portal").',
        },
        timeoutS: {
          type: 'number',
          description: `Seconds to wait for the hand-back, 1 to ${MAX_TIMEOUT_S}. Default ${DEFAULT_TIMEOUT_S}.`,
        },
      },
    },
    execute: guarded(deps, async (raw, ctx): Promise<ToolResult> => {
      const args = asArgs(raw);
      const reason = strArg(args, 'reason', 1, 500).trim();
      const timeoutS = intArg(args, 'timeoutS', 1, MAX_TIMEOUT_S, DEFAULT_TIMEOUT_S);
      const sessionId = ctx.sessionId;
      if (reason === '') {
        return { ok: false, code: 'input_invalid', error: 'reason must not be blank' };
      }
      if (!manager.has(sessionId)) {
        return {
          ok: false,
          code: 'not_available',
          error: 'No desktop is running for this session. Call desktop_screenshot first.',
        };
      }

      let requestId: string | undefined;
      let handedBack = false;
      // The person's hand-back in the desktop view settles the clarify. The row may sit on a
      // surface that cannot answer a takeover (`isClarifyAnswerableOn`), so a refused answer falls
      // back to `cancel`, which every surface may send; `handedBack` carries the real outcome.
      const off = manager.onLockTransition((id, from, to) => {
        if (id !== sessionId || !from.startsWith('human:') || to.startsWith('human:')) return;
        handedBack = true;
        const rid = requestId;
        if (rid === undefined) return;
        void bridge
          .respond({ requestId: rid, answer: 'handed back', source: 'user' })
          .then((outcome) =>
            outcome.resolved || outcome.reason !== 'not_answerable'
              ? outcome
              : bridge.respond({ requestId: rid, answer: '', source: 'cancel' }),
          )
          .catch((err: unknown) =>
            deps.logger?.warn('desktop takeover hand-back did not settle the clarify', {
              sessionId,
              err,
            }),
          );
      });

      let source: string;
      try {
        const response = await bridge.request({
          question: `Take over the desktop — ${reason}`,
          timeoutMs: timeoutS * 1000,
          // Same reasoning as browser_request_takeover: a channel cannot answer a takeover at all
          // (`isClarifyAnswerableOn`), so this only gates `cancel`, which stays open to anyone.
          answerableBy: 'anyone',
          sessionId,
          ...(ctx.jobId !== undefined ? { jobId: ctx.jobId } : {}),
          surfaceType: ctx.platform as ClarifySurfaceType,
          kind: 'desktop_takeover',
          // `handbackUrl` is filled in by the bridge from the deployment's web address.
          meta: { sessionId },
          abortSignal: ctx.abortSignal,
          onRequestId: (id) => {
            requestId = id;
          },
        });
        source = response.source;
      } catch (err) {
        if (err instanceof ClarifyTimedOutNoDefaultError) {
          return {
            ok: false,
            code: 'execution_failed',
            error: `No one took over the desktop within ${timeoutS}s. The screen is unchanged; report the blockage.`,
          };
        }
        if (err instanceof ClarifyNoSurfaceError) {
          return {
            ok: false,
            code: 'not_available',
            error: `CLARIFY_NO_SURFACE: ${err.message}. Nobody can be asked to take over this desktop; report the blockage instead.`,
          };
        }
        return toolFailure(err);
      } finally {
        // Every exit above and any later one: a person who pressed Take over and then walked away
        // must not leave every desktop tool waiting out `takeover.waitMs`.
        off();
        manager.releaseHuman(sessionId);
      }

      if (!manager.has(sessionId)) {
        return {
          ok: false,
          code: 'not_available',
          error: 'The desktop session ended during the takeover. Nothing was handed back.',
        };
      }
      if (ctx.abortSignal.aborted) {
        return {
          ok: false,
          code: 'execution_failed',
          error: 'The turn was aborted during the takeover.',
        };
      }
      const done = handedBack || source === 'user';
      return runAction(deps, ctx, {
        tool: 'desktop_request_takeover',
        headline: done
          ? 'desktop_request_takeover: the person handed the desktop back'
          : 'desktop_request_takeover: the person declined or did not take over',
        effect: 'none',
        screenshot: true,
        readOnly: true,
        settle: false,
        prepare: () => ({
          recordArgs: { reason, timeoutS, outcome: done ? 'handed_back' : source },
          act: async () => {},
        }),
      });
    }),
  };
}
