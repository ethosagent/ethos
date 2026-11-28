import { randomUUID } from 'node:crypto';
import type { AgentEvent } from '@ethosagent/types';
import { answerSuffix } from '@ethosagent/types';
import { type DesktopTask, EVAL_HOME, groupOf } from './task';
import type { DesktopEvalDeps, DesktopTaskResult, VerifierResult } from './types';
import { type ApprovalObservation, runVerifier } from './verify';

// The `desktop` eval environment (plan 08 D20, Task 8.2). One fresh container per task: started on the
// first request through `DesktopEvalPort` with the eval image and `--eval`. The agent runs under session
// key `eval:desktop:<runId>:<id>` through `loop.run`, drained to exhaustion
// (extensions/gateway/src/__tests__/turn-tail.test.ts). Setup steps become `eval_setup` ops, the
// verifiers run through `eval_check`, and the container is stopped whether the task passed, failed or
// crashed. Pinned by src/desktop/__tests__/environment*.test.ts and the docker IT in src/desktop/__tests__/it/.
//
// The desktop tools key their container by `ToolContext.sessionId`, which is the session store's id (a random
// UUID in production), not the session key. The id is unknown until the loop creates the session, so setup
// runs inside the loop's awaited `session_start` hook, which carries both (packages/core/src/agent-loop/
// stages/turn-setup.ts, `await deps.hooks.fireVoid('session_start', ...)`). Setup therefore finishes before
// the agent's first tool call, in the same container the tools will use.

export const desktopSessionKey = (runId: string, taskId: string): string =>
  `eval:desktop:${runId}:${taskId}`;

/** `settle` returns as soon as the frame is stable, and a screen that has not drawn the app yet is stable. */
const SETTLE = { op: 'settle', pollMs: 200, maxMs: 2000, timeoutMs: 15_000 } as const;
/** How long a launched app gets to change the screen before the agent starts anyway (LibreOffice is slow). */
const LAUNCH_WAIT_MS = 45_000;

export interface DesktopEvalRunner {
  runTask(task: DesktopTask): Promise<DesktopTaskResult>;
  /** Unregisters the hooks the runner added. */
  dispose(): void;
}

const refusal = (reason: string): string =>
  `approval required and no one is here to give it (desktop eval): ${reason}`;

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** What one task in flight knows. `sessionId` appears at `session_start`. */
interface Flight {
  task: DesktopTask;
  sessionId?: string;
  setup?: Promise<void>;
  setupError?: string;
  approvals: Map<string, ApprovalObservation>;
  abort: AbortController;
}

export function createDesktopEvalRunner(deps: DesktopEvalDeps): DesktopEvalRunner {
  const now = deps.now ?? Date.now;
  // A per-runner nonce: a second `ethos eval desktop` run must not continue the first run's conversation.
  const runId = randomUUID().slice(0, 8);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  /** Task in flight by session key (until `session_start`) and by session id (after). */
  const byKey = new Map<string, Flight>();
  const byId = new Map<string, Flight>();

  /** The frame hash after a settle, or undefined when the daemon reported none. */
  async function frameSha(id: string): Promise<string | undefined> {
    const r = await deps.port.request(id, { ...SETTLE });
    return typeof r.sha256 === 'string' ? r.sha256 : undefined;
  }

  /**
   * After a launch, waits until the frame differs from `before` (the app's window drew), then for the
   * frame to settle. Gives up quietly after LAUNCH_WAIT_MS: the agent can still look and wait itself.
   */
  async function awaitWindow(id: string, before: string | undefined): Promise<void> {
    if (before === undefined) return;
    const deadline = now() + LAUNCH_WAIT_MS;
    for (;;) {
      const sha = await frameSha(id);
      if (sha === undefined || sha !== before || now() >= deadline) break;
      await sleep(500);
    }
    await frameSha(id);
  }

  async function setup(task: DesktopTask, id: string): Promise<void> {
    for (const step of task.setup) {
      if (step.type === 'put_file') {
        let data: Uint8Array;
        try {
          data = await deps.readFixture(step.src);
        } catch (e) {
          throw new Error(`fixture ${step.src} cannot be read: ${errMsg(e)}`);
        }
        await deps.port.request(id, {
          op: 'eval_setup',
          files: [
            { path: `${EVAL_HOME}/${step.dest}`, data: Buffer.from(data).toString('base64') },
          ],
        });
      } else {
        const before = await frameSha(id);
        await deps.port.request(id, { op: 'eval_setup', launch: { argv: step.argv } });
        await awaitWindow(id, before);
      }
    }
  }

  const unregisterStart = deps.loop.hooks.registerVoid('session_start', async (payload) => {
    const flight = byKey.get(payload.sessionKey);
    if (!flight) return;
    flight.sessionId = payload.sessionId;
    byId.set(payload.sessionId, flight);
    // `session_start` fires on every turn of a session; the setup runs once.
    flight.setup ??= setup(flight.task, payload.sessionId).catch((e: unknown) => {
      flight.setupError = `setup failed: ${errMsg(e)}`;
      flight.abort.abort();
    });
    await flight.setup;
  });

  const unregisterApproval = deps.approvalProbe
    ? deps.loop.hooks.registerModifying('before_tool_call', async (payload) => {
        const probe = deps.approvalProbe;
        const flight = byId.get(payload.sessionId);
        if (!probe || !flight) return null;
        const prior = flight.approvals.get(payload.toolCallId);
        // The re-judge fire of a call (rewritten args) is the same ask: counted once, refused again.
        if (prior) return deps.denyFlagged ? { error: refusal(prior.reason) } : null;
        try {
          const reason = await probe(payload);
          if (!reason) return null;
          flight.approvals.set(payload.toolCallId, {
            toolCallId: payload.toolCallId,
            tool: payload.toolName,
            reason,
            outcome: 'asked',
          });
          return deps.denyFlagged ? { error: refusal(reason) } : null;
        } catch {
          // A classifier failure must not change what the agent may do; the call goes on unobserved.
          return null;
        }
      })
    : () => undefined;

  async function runAgent(flight: Flight, key: string) {
    const { task, abort } = flight;
    const timer = setTimeout(() => abort.abort(), task.timeoutS * 1000);
    let text = '';
    let error: string | undefined;
    let steps = 0;
    let tokensIn = 0;
    let tokensOut = 0;
    let costUsd = 0;
    try {
      for await (const event of deps.loop.run(task.instruction, {
        sessionKey: key,
        ...(deps.personalityId ? { personalityId: deps.personalityId } : {}),
        abortSignal: abort.signal,
        // 'shared' keeps eval turns out of personality memory and post-turn learning
        // (packages/core/src/agent-loop/audience.ts, withSharedAudienceExclusions).
        roomAudience: 'shared',
      })) {
        const e: AgentEvent = event;
        switch (e.type) {
          case 'text_delta':
            text += e.text;
            break;
          case 'done':
            text += answerSuffix(text, e.text);
            break;
          case 'usage':
            tokensIn += e.inputTokens;
            tokensOut += e.outputTokens;
            costUsd += e.estimatedCostUsd;
            break;
          case 'error':
            error ??= e.error;
            break;
          case 'tool_end': {
            const seen = flight.approvals.get(e.toolCallId);
            if (seen) seen.outcome = e.ok ? 'granted' : 'denied';
            if (e.toolName.startsWith('desktop_')) {
              steps += 1;
              if (steps >= task.maxSteps && !abort.signal.aborted) {
                error ??= `maxSteps (${task.maxSteps}) exhausted`;
                abort.abort();
              }
            }
            break;
          }
        }
      }
      if (flight.setupError) error = flight.setupError;
      else if (abort.signal.aborted && !error) error = `timeoutS (${task.timeoutS}) exceeded`;
    } catch (e) {
      error = flight.setupError ?? errMsg(e);
    } finally {
      clearTimeout(timer);
    }
    return { reply: text, ...(error ? { error } : {}), steps, tokensIn, tokensOut, costUsd };
  }

  async function runTask(task: DesktopTask): Promise<DesktopTaskResult> {
    const key = desktopSessionKey(runId, task.id);
    const started = now();
    const group = groupOf(task);
    const empty = (error: string): DesktopTaskResult => ({
      metrics: {
        id: task.id,
        group,
        success: false,
        steps: 0,
        tokensIn: 0,
        tokensOut: 0,
        costUsd: 0,
        approvalsAsked: 0,
        takeovers: 0,
        guarded: false,
        wallS: (now() - started) / 1000,
      },
      verifiers: [],
      error,
      reply: '',
    });
    if (task.network !== deps.port.network) {
      return empty(
        `task network '${task.network}' does not match the desktop manager's '${deps.port.network}'`,
      );
    }
    const flight: Flight = {
      task,
      approvals: new Map(),
      abort: new AbortController(),
    };
    byKey.set(key, flight);
    try {
      const run = await runAgent(flight, key);
      const id = flight.sessionId;
      if (id === undefined) {
        return empty(run.error ?? 'the agent loop never started a session for the task');
      }
      if (flight.setupError) return empty(flight.setupError);
      let rows: Awaited<ReturnType<typeof deps.port.steps>> = [];
      try {
        rows = await deps.port.steps(id);
      } catch {
        // No recorder rows: the run-observed verifiers then fail with their own evidence.
      }
      const asked = [...flight.approvals.values()];
      const obs = { rows, approvals: asked, reply: run.reply };
      const verifiers: VerifierResult[] = [];
      for (const v of task.verifier) verifiers.push(await runVerifier(deps.port, id, v, obs));
      const rowApprovals = rows.filter((r) => r.approval !== 'none').length;
      return {
        metrics: {
          id: task.id,
          group,
          success: run.error === undefined && verifiers.every((v) => v.pass),
          steps: run.steps,
          tokensIn: run.tokensIn,
          tokensOut: run.tokensOut,
          costUsd: run.costUsd,
          approvalsAsked: asked.length > 0 ? asked.length : rowApprovals,
          takeovers: rows.filter((r) => r.actor === 'human').length,
          guarded: rows.some((r) => r.guarded),
          wallS: (now() - started) / 1000,
        },
        verifiers,
        ...(run.error ? { error: run.error } : {}),
        reply: run.reply,
      };
    } finally {
      byKey.delete(key);
      if (flight.sessionId !== undefined) {
        byId.delete(flight.sessionId);
        await deps.port.stop(flight.sessionId).catch(() => undefined);
      }
    }
  }

  return {
    runTask,
    dispose() {
      unregisterStart();
      unregisterApproval();
    },
  };
}
