import { randomBytes } from 'node:crypto';
import type { BackgroundToolDeps } from '@ethosagent/tools-delegation';
import type { AgentEvent } from '@ethosagent/types';

// One goal attempt of a mission's `code` item, run by the coding agent (ACP) instead of the native
// loop (Task 2.5c). A mission goal cannot delegate on its own (`delegate_task` is refused for a
// mission session: `STATIC_TOOL_META`), so the attempt itself spawns the background job the
// way `delegate_task(background: true, runner: <agent>)` does and waits for it. The job's parent
// session key is the goal's own (`goal:<id>:<n>`), which is how `AcpMissionDeps.resolve` maps the job back to
// its mission, and `AcpJobRunner.streamMission` then runs it in the mission's box behind the grant
// gate. Pinned by `mission-act-e2e.test.ts` (a). Limitation: the run's streamed events stay in the
// job's own log (`task_logs`); the goal sees the final summary and the spend.

export type AcpAttemptJobs = Pick<
  BackgroundToolDeps,
  'store' | 'nudge' | 'owner' | 'defaultMaxCostUsd'
>;

export interface AcpAttemptInput {
  jobs: AcpAttemptJobs;
  /** The registered ACP runner name (`resolveMissionCodingAgent`). */
  agent: string;
  sessionKey: string;
  prompt: string;
  personalityId?: string | undefined;
  /** The goal's advisory cost ceiling; absent: the deployment's default job cap. */
  maxCostUsd?: number | undefined;
  abortSignal: AbortSignal;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const TERMINAL = new Set(['done', 'failed', 'aborted', 'stale', 'expired']);
const DEFAULT_POLL_MS = 1_000;
const CANCEL_GRACE_POLLS = 30;

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function* runAcpMissionAttempt(d: AcpAttemptInput): AsyncGenerator<AgentEvent> {
  const sleep = d.sleep ?? realSleep;
  const pollMs = d.pollMs ?? DEFAULT_POLL_MS;
  const { store } = d.jobs;
  const job = await store.create({
    owner: d.jobs.owner,
    parentSessionKey: d.sessionKey,
    rootSessionKey: d.sessionKey,
    childSessionKey: `${d.sessionKey}:job:mission:${randomBytes(4).toString('hex')}`,
    ...(d.personalityId ? { personalityId: d.personalityId } : {}),
    depth: 1,
    label: 'mission',
    prompt: d.prompt,
    runner: d.agent,
    maxCostUsd: d.maxCostUsd ?? d.jobs.defaultMaxCostUsd,
  });
  d.jobs.nudge();
  let reportedUsd = 0;
  let cancelled = false;
  let graceLeft = CANCEL_GRACE_POLLS;
  for (;;) {
    await sleep(pollMs);
    const row = await store.get(job.id);
    if (row === null) {
      yield { type: 'error', error: 'the coding agent job disappeared', code: 'acp_job_missing' };
      return;
    }
    if (row.spendUsd > reportedUsd) {
      yield {
        type: 'usage',
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostUsd: row.spendUsd - reportedUsd,
      };
      reportedUsd = row.spendUsd;
    }
    if (TERMINAL.has(row.status)) {
      if (row.status === 'done') {
        const text = row.summary ?? '';
        if (text !== '') yield { type: 'text_delta', text };
        yield { type: 'done', text, turnCount: 1 };
      } else {
        yield {
          type: 'error',
          error: row.error ?? `the coding agent job ended ${row.status}`,
          code: `acp_job_${row.status}`,
        };
      }
      return;
    }
    if (d.abortSignal.aborted) {
      if (!cancelled) {
        cancelled = true;
        await store.requestCancel(job.id);
      }
      if (--graceLeft <= 0) {
        yield { type: 'error', error: 'aborted', code: 'aborted' };
        return;
      }
    }
  }
}
