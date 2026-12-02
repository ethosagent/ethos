import { ethosDir } from '@ethosagent/config';
import type { EvalAttemptRow, EvalRunRow } from '@ethosagent/eval-store';
import { evalsDbPath, SQLiteEvalStore } from '@ethosagent/eval-store';
import {
  publishableReport,
  type PublishableAttempt,
  type PublishableRun,
} from '@ethosagent/eval-harness';
import { EthosError } from '@ethosagent/types';
import { writeJson } from '../json-output';

export interface EvalReportReader {
  run(runId: string): EvalRunRow | null;
  attempts(runId: string): EvalAttemptRow[];
}

export function sqliteEvalReportReader(dbPath = evalsDbPath(ethosDir())): EvalReportReader {
  const store = new SQLiteEvalStore(dbPath);
  return {
    run: (runId) => store.run(runId),
    attempts: (runId) => store.attempts(runId),
  };
}

function toPublishableRun(row: EvalRunRow): PublishableRun {
  return {
    status: row.status,
    plannedAttempts: row.plannedAttempts,
    specJson: row.specJson,
    fingerprintJson: row.fingerprintJson,
  };
}

function toPublishableAttempts(rows: readonly EvalAttemptRow[]): PublishableAttempt[] {
  return rows.map((row) => ({ taskId: row.taskId, outcome: row.outcome }));
}

export function parseEvalReportArgs(args: string[]): { runId: string; publishable: boolean } {
  let runId = '';
  let publishable = false;
  for (const arg of args) {
    if (arg === '--publishable') {
      publishable = true;
    } else if (arg === '--json') {
      continue;
    } else if (arg.startsWith('-')) {
      throw new EthosError({
        code: 'INVALID_INPUT',
        cause: `Unknown option: ${arg}`,
        action: 'Usage: ethos eval report <runId> --publishable [--json]',
      });
    } else if (runId.length === 0) {
      runId = arg;
    } else {
      throw new EthosError({
        code: 'INVALID_INPUT',
        cause: 'ethos eval report accepts only one run id',
        action: 'Usage: ethos eval report <runId> --publishable [--json]',
      });
    }
  }
  if (runId.length === 0) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: 'ethos eval report requires a run id',
      action: 'Usage: ethos eval report <runId> --publishable [--json]',
    });
  }
  if (!publishable) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: 'only --publishable is implemented for ethos eval report in this release',
      action: 'Pass --publishable to emit the D12 publish field set.',
    });
  }
  return { runId, publishable };
}

export async function runEvalReport(
  args: string[],
  opts: { json: boolean; reader?: EvalReportReader },
): Promise<void> {
  const { runId } = parseEvalReportArgs(args);
  const reader = opts.reader ?? sqliteEvalReportReader();
  const row = reader.run(runId);
  if (row === null) {
    throw new EthosError({
      code: 'FILE_NOT_FOUND',
      cause: `No eval run "${runId}" in the eval store`,
      action: 'Pass a run id from ethos eval suite run or check ~/.ethos/evals/evals.db.',
    });
  }

  const result = publishableReport(toPublishableRun(row), toPublishableAttempts(reader.attempts(runId)));
  if (!result.ok) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: result.cause,
      action: result.action,
    });
  }

  if (opts.json) {
    writeJson({ ok: true, mode: 'publishable', runId, ...result.report });
    return;
  }

  const r = result.report;
  process.stdout.write(
    [
      `adapterVersion: ${r.adapterVersion}`,
      `datasetRevision: ${r.datasetRevision}`,
      `model: ${r.model}`,
      `provider: ${r.provider}`,
      `ethosVersion: ${r.ethosVersion}`,
      `attempts: ${r.attempts}`,
      `pass1: ${r.pass1}`,
      `ci95: ${r.ci95[0].toFixed(4)}–${r.ci95[1].toFixed(4)}`,
      `infraErrorRate: ${r.infraErrorRate}`,
    ].join('\n'),
  );
  process.stdout.write('\n');
}