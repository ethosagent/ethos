import { formatError, toEthosError } from '@ethosagent/types';
import { writeJsonError } from '../json-output';

/**
 * The `\r` progress bar for `EvalRunner.run`, or none under `--json` (it would corrupt the one
 * document on stdout). `finish()` ends the bar's line once the run is over.
 */
export function progressBar(json: boolean): {
  onProgress: ((done: number, total: number) => void) | undefined;
  finish(): void;
} {
  if (json) return { onProgress: undefined, finish() {} };
  let lastLine = '';
  return {
    onProgress(done, total) {
      const line = `  ${done}/${total} (${Math.round((done / total) * 100)}%)`;
      process.stdout.write(`\r${line.padEnd(lastLine.length + 2)}`);
      lastLine = line;
    },
    finish() {
      if (lastLine) process.stdout.write('\n');
    },
  };
}

export const c = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  bold: '\x1b[1m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
};

/**
 * D20 exit code 2: a config error (bad args, unreadable lock, no Docker, a
 * refused suite run) is not a bank failure or a regression.
 */
export function exitConfigError(err: unknown, json: boolean): never {
  const e = toEthosError(err);
  if (json) writeJsonError(e.code, e.cause, 2);
  process.stderr.write(`\n${formatError(e, { color: process.stderr.isTTY })}\n`);
  process.exit(2);
}
