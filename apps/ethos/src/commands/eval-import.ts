// `ethos eval import <suite> [--limit N] [--json]` (plan 02b D2): fetch, verify
// and cache a pinned public dataset. The work is wiring's `importPublicSuite`;
// this file parses args and prints. Pinned by `__tests__/eval-import.test.ts`.
// Exit codes: 0 ok, 2 config or network error (`exitConfigError`).

import type { EthosConfig } from '@ethosagent/config';
import { EthosError } from '@ethosagent/types';
import {
  type ImportProgress,
  type ImportPublicSuiteOptions,
  type ImportSummary,
  importPublicSuite,
} from '@ethosagent/wiring';
import { sayFor, writeJson } from '../json-output';
import { exitConfigError } from '../lib/eval-output';

const USAGE = 'Usage: ethos eval import <suite-id> [--limit N] [--json]   (e.g. swebench-verified)';

export interface ImportDeps {
  importSuite(
    config: Pick<EthosConfig, 'evalSuite'>,
    suiteId: string,
    opts: ImportPublicSuiteOptions,
  ): Promise<ImportSummary>;
  /** Progress lines: stdout in text mode, stderr under `--json`. */
  say(line: string): void;
}

function invalid(cause: string): EthosError {
  return new EthosError({ code: 'INVALID_INPUT', cause, action: USAGE });
}

export function parseEvalImportArgs(args: string[]): { suiteId: string; limit?: number } {
  let suiteId: string | undefined;
  let limit: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (arg === '--json') continue;
    if (arg === '--limit') {
      const value = args[i + 1];
      if (value === undefined) throw invalid('--limit requires a number');
      if (!/^[1-9]\d*$/.test(value)) throw invalid('--limit must be a positive integer');
      limit = Number(value);
      i += 1;
    } else if (arg.startsWith('-')) {
      throw invalid(`Unknown option: ${arg}`);
    } else if (suiteId === undefined) {
      suiteId = arg;
    } else {
      throw invalid('ethos eval import takes one suite id');
    }
  }
  if (suiteId === undefined) throw invalid('ethos eval import requires a suite id');
  return { suiteId, ...(limit !== undefined ? { limit } : {}) };
}

function progressLine(p: ImportProgress): string {
  return p.total === undefined ? `import: ${p.phase}` : `import: ${p.phase} ${p.done}/${p.total}`;
}

/** The `--json` document; throws an `EthosError` on any refusal. */
export async function executeEvalImport(
  args: string[],
  config: Pick<EthosConfig, 'evalSuite'>,
  deps: ImportDeps,
): Promise<{ ok: true; mode: 'import' } & ImportSummary> {
  const { suiteId, limit } = parseEvalImportArgs(args);
  const summary = await deps.importSuite(config, suiteId, {
    ...(limit !== undefined ? { limit } : {}),
    onProgress: (p) => deps.say(progressLine(p)),
  });
  return { ok: true, mode: 'import', ...summary };
}

export async function runEvalImport(
  args: string[],
  config: EthosConfig,
  opts: { json: boolean },
): Promise<void> {
  try {
    const doc = await executeEvalImport(args, config, {
      importSuite: importPublicSuite,
      say: sayFor(opts.json),
    });
    if (opts.json) {
      writeJson(doc);
      return;
    }
    console.log(
      `Imported ${doc.imported} of ${doc.rows} ${doc.suiteId} rows (revision ${doc.revision.slice(0, 12)}).`,
    );
    if (doc.unknownDifficulty > 0) {
      console.log(
        `${doc.unknownDifficulty} rows have an unknown difficulty label (counted as hard).`,
      );
    }
  } catch (err) {
    exitConfigError(err, opts.json);
  }
}
