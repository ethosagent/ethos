import { existsSync } from 'node:fs';
import { ethosDir } from '@ethosagent/config';
import type { PublishableAttempt, PublishableRun } from '@ethosagent/eval-harness';
import type { EvalAttemptRow, EvalRunRow } from '@ethosagent/eval-store';
import { EthosError } from '@ethosagent/types';
import { evalsDbPath, publishableReport, SQLiteEvalStore } from '@ethosagent/wiring';
import { writeJson } from '../json-output';

export interface EvalReportReader {
  run(runId: string): EvalRunRow | null;
  attempts(runId: string): EvalAttemptRow[];
  close?(): void;
}

export function sqliteEvalReportReader(dbPath = evalsDbPath(ethosDir())): EvalReportReader {
  const store = new SQLiteEvalStore(dbPath);
  return {
    run: (runId) => store.run(runId),
    attempts: (runId) => store.attempts(runId),
    close: () => store.close(),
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
  return rows.map((row) => ({ suiteId: row.suiteId, taskId: row.taskId, outcome: row.outcome }));
}

const REPORT_USAGE = 'Usage: ethos eval report <runId> --publishable [--suite <id>] [--json]';

export function parseEvalReportArgs(args: string[]): {
  runId: string;
  publishable: boolean;
  suiteId?: string;
} {
  let runId = '';
  let publishable = false;
  let suiteId: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (arg === '--publishable') {
      publishable = true;
    } else if (arg === '--suite') {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('-')) {
        throw new EthosError({
          code: 'INVALID_INPUT',
          cause: '--suite requires a suite id',
          action: REPORT_USAGE,
        });
      }
      suiteId = value;
      i += 1;
    } else if (arg === '--json') {
    } else if (arg.startsWith('-')) {
      throw new EthosError({
        code: 'INVALID_INPUT',
        cause: `Unknown option: ${arg}`,
        action: REPORT_USAGE,
      });
    } else if (runId.length === 0) {
      runId = arg;
    } else {
      throw new EthosError({
        code: 'INVALID_INPUT',
        cause: 'ethos eval report accepts only one run id',
        action: REPORT_USAGE,
      });
    }
  }
  if (runId.length === 0) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: 'ethos eval report requires a run id',
      action: REPORT_USAGE,
    });
  }
  if (!publishable) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: 'only --publishable is implemented for ethos eval report in this release',
      action: 'Pass --publishable to emit the D12 publish field set.',
    });
  }
  return { runId, publishable, ...(suiteId !== undefined ? { suiteId } : {}) };
}

function runNotFound(runId: string): EthosError {
  return new EthosError({
    code: 'FILE_NOT_FOUND',
    cause: `No eval run "${runId}" in the eval store`,
    action: 'Pass a run id from ethos eval suite run or check ~/.ethos/evals/evals.db.',
  });
}

export async function runEvalReport(
  args: string[],
  opts: { json: boolean; reader?: EvalReportReader; dbPath?: string },
): Promise<void> {
  const { runId, suiteId } = parseEvalReportArgs(args);
  const dbPath = opts.dbPath ?? evalsDbPath(ethosDir());
  // Opening SQLiteEvalStore creates the directory; a read must not.
  if (opts.reader === undefined && !existsSync(dbPath)) {
    throw runNotFound(runId);
  }
  const reader = opts.reader ?? sqliteEvalReportReader(dbPath);
  let result: ReturnType<typeof publishableReport>;
  try {
    const row = reader.run(runId);
    if (row === null) throw runNotFound(runId);
    result = publishableReport(
      toPublishableRun(row),
      toPublishableAttempts(reader.attempts(runId)),
      suiteId !== undefined ? { suiteId } : {},
    );
  } finally {
    if (opts.reader === undefined) reader.close?.();
  }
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
      `suite: ${r.suiteId}`,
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
