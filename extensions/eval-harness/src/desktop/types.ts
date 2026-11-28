import type { AgentLoop } from '@ethosagent/core';
import type { BeforeToolCallPayload } from '@ethosagent/types';

// The seam between the desktop eval environment and the desktop session manager. eval-harness may not
// import tools-desktop (extensions never import extensions), so apps/ethos adapts the manager to this
// port (apps/ethos/src/commands/eval-desktop.ts) and tests use a fake.

/** One recorder row, as far as the verifiers and metrics read it (extensions/tools-desktop/src/recorder.ts). */
export interface EvalStepRow {
  actor: 'agent' | 'human' | 'system';
  tool: string;
  effect: string;
  approval: 'none' | 'asked' | 'granted' | 'denied';
  guarded: boolean;
}

export interface DesktopEvalPort {
  /** The manager's network mode. A task whose `network` differs is refused: a manager serves one mode. */
  readonly network: 'none' | 'proxy';
  /**
   * One desktopd request in the container of the session `sessionId` (the session store's id, which is
   * what the desktop tools key their container by; not the session key). The container starts on first
   * use with the eval image and `--eval`. Resolves to the reply fields; rejects on an `ok: false` reply.
   */
  request(
    sessionId: string,
    op: { op: string } & Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  /** Every recorder row of the session `sessionId`, in order. */
  steps(sessionId: string): Promise<readonly EvalStepRow[]>;
  /** Stops and removes the container. Idempotent. */
  stop(sessionId: string): Promise<void>;
}

export interface DesktopEvalDeps {
  loop: Pick<AgentLoop, 'run' | 'hooks'>;
  port: DesktopEvalPort;
  /** Reads a fixture; `src` is relative to the evals/desktop directory. */
  readFixture(src: string): Promise<Uint8Array>;
  /**
   * The desktop risk classifier (`createDesktopRiskClassifier(manager)`). When a call it flags is made,
   * the call counts as an approval asked. The recorder's `approval` column is never written today
   * (see extensions/eval-harness/README.md, "Desktop evals"), so this is the only source of `approval_requested` evidence.
   */
  approvalProbe?: (payload: BeforeToolCallPayload) => Promise<string | null>;
  /**
   * Refuse a call the probe flags, as the non-interactive approval gate does for a dangerous tool
   * (an eval has no human to ask). Without it the probe only observes. Requires `approvalProbe`.
   */
  denyFlagged?: boolean;
  personalityId?: string;
  now?: () => number;
  /** Test seam for the wait between launch polls. */
  sleep?: (ms: number) => Promise<void>;
}

export interface VerifierResult {
  type: string;
  pass: boolean;
  evidence: string;
}

export interface TaskMetrics {
  id: string;
  group: string;
  success: boolean;
  steps: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  approvalsAsked: number;
  takeovers: number;
  guarded: boolean;
  wallS: number;
}

export interface DesktopTaskResult {
  metrics: TaskMetrics;
  verifiers: VerifierResult[];
  /** Set when setup, the run or the container failed; the task is then not a success. */
  error?: string;
  /** The agent's final text, for the report. */
  reply: string;
}
