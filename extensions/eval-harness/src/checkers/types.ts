import type { DockerSandbox } from '@ethosagent/sandbox-docker';
import type { LLMProvider } from '@ethosagent/types';
import type { EvalTask } from '../suite/schema';

export type CheckerSpec = EvalTask['checker'];

export interface CheckerContext {
  workspaceDir: string;
  checkerDir: string;
  finalText: string;
  toolCalls: Array<{ name: string; ok: boolean }>;
  sandbox: Pick<DockerSandbox, 'run' | 'isAvailable'>;
  judge?: LLMProvider;
  agentModel: string;
  image: string;
  signal: AbortSignal;
  /** The task's declared `env.memoryMb`; the checker sandbox applies the D10 ceiling. */
  memoryMb?: number;
  /** The task's declared `env.cpu`; the checker sandbox applies the D10 ceiling. */
  cpu?: number;
}

export interface CheckerResult {
  pass: boolean;
  score: number;
  detail: string;
  graderCostUsd: number;
  infra: boolean;
}

export function failResult(
  detail: string,
  opts: { score?: number; infra?: boolean; graderCostUsd?: number } = {},
): CheckerResult {
  return {
    pass: false,
    score: opts.score ?? 0,
    detail,
    graderCostUsd: opts.graderCostUsd ?? 0,
    infra: opts.infra ?? false,
  };
}

export function passResult(score: number, detail: string, graderCostUsd = 0): CheckerResult {
  return { pass: true, score, detail, graderCostUsd, infra: false };
}
