import { z } from 'zod';
import { containerCommandLine, runInCheckerSandbox } from './sandbox-run';
import {
  type CheckerContext,
  type CheckerResult,
  type CheckerSpec,
  failResult,
  passResult,
} from './types';

const ScoreStdoutSchema = z.object({ score: z.number().min(0).max(1) }).strict();

function defaultTimeoutMs(spec: CheckerSpec): number {
  return (spec.timeoutSec ?? 120) * 1000;
}

function parseStdoutScore(stdout: string): number | null {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return null;
  const lines = trimmed.split('\n');
  const last = lines[lines.length - 1] ?? '';
  let candidate: unknown;
  try {
    candidate = JSON.parse(last);
  } catch {
    return null;
  }
  const parsed = ScoreStdoutSchema.safeParse(candidate);
  if (!parsed.success) return null;
  return parsed.data.score;
}

export async function runCommandChecker(
  spec: CheckerSpec,
  ctx: CheckerContext,
): Promise<CheckerResult> {
  const run = spec.run?.trim() ?? '';
  if (run.length === 0) {
    return failResult('command checker requires run');
  }

  const cmdLine = containerCommandLine(run);
  const timeoutMs = defaultTimeoutMs(spec);
  const result = await runInCheckerSandbox(ctx, ['sh', '-c', cmdLine], timeoutMs);

  if (result.infra) {
    return failResult(result.stderr || 'checker sandbox unavailable', { infra: true });
  }

  if (result.timedOut) {
    return failResult('checker command timed out');
  }

  if (result.exitCode !== 0) {
    const detail = result.stderr.trim() || `exit ${result.exitCode}`;
    return failResult(detail);
  }

  const parsedScore = parseStdoutScore(result.stdout);
  const score = parsedScore ?? 1;
  return passResult(score, 'command exited 0');
}
