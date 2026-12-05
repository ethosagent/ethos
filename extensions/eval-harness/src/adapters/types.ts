import type { Storage } from '@ethosagent/types';
import type { CheckerResult } from '../checkers';
import type { LoadedBank } from '../suite/loader';

/** Minimal sandbox surface for adapter-side grading (no sandbox-docker import). */
export interface PublicGradeExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface PublicGradeSandbox {
  isAvailable(): boolean;
  run(
    image: string,
    cmd: string[],
    opts?: {
      stdin?: string;
      timeoutMs?: number;
      env?: string[];
      networkMode?: 'none' | 'bridge';
      memoryMb?: number;
      cpu?: number;
      signal?: AbortSignal;
      mounts?: Array<{ hostPath: string; containerPath: string; mode: 'ro' | 'rw' }>;
      workdir?: string;
      requireDigest?: boolean;
    },
  ): Promise<PublicGradeExecResult>;
}

export type AttemptArtefact = {
  taskId: string;
  split: 'train' | 'heldout';
  source: 'public' | 'bank';
  /** Run attempt id; lets a batch grader key its results per attempt. */
  attemptId?: string;
  /** The attempt's output to grade (for SWE-bench, the `git diff` patch text). */
  artefact?: string;
};

export interface PublicSuiteAdapter {
  id: string;
  revision: string;
  materialize(storage: Storage, cacheDir: string, opts: { limit?: number }): Promise<LoadedBank>;
  grade?(
    attempts: AttemptArtefact[],
    sandbox: PublicGradeSandbox,
  ): Promise<Map<string, CheckerResult>>;
}
