import { EthosError } from '@ethosagent/types';

export type Scorer = 'exact' | 'contains' | 'regex' | 'llm';

export function isScorer(v: string): v is Scorer {
  return v === 'exact' || v === 'contains' || v === 'regex' || v === 'llm';
}

export function parseArgs(args: string[]): {
  inputPath: string;
  expectedPath: string;
  outputPath: string;
  scorer: Scorer;
  concurrency: number;
  evolve: boolean;
  autoApprove: boolean;
} {
  let inputPath = '';
  let expectedPath = '';
  let outputPath = '';
  let scorer: Scorer = 'contains';
  let concurrency = 3;
  let evolve = false;
  let autoApprove = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (arg === '--expected' || arg === '-e') {
      expectedPath = args[++i] ?? '';
    } else if (arg === '--scorer' || arg === '-s') {
      const val = args[++i] ?? '';
      if (!isScorer(val))
        throw new EthosError({
          code: 'INVALID_INPUT',
          cause: `--scorer must be one of: exact, contains, regex, llm (got: ${val})`,
          action: 'Pass one of the four supported scorers.',
        });
      scorer = val;
    } else if (arg === '--output' || arg === '-o') {
      outputPath = args[++i] ?? '';
    } else if (arg === '--concurrency' || arg === '-c') {
      const n = Number(args[++i]);
      if (!Number.isInteger(n) || n < 1)
        throw new EthosError({
          code: 'INVALID_INPUT',
          cause: '--concurrency must be a positive integer',
          action: 'Pass a positive integer, e.g. --concurrency 4.',
        });
      concurrency = n;
    } else if (arg === '--evolve') {
      evolve = true;
    } else if (arg === '--auto-approve') {
      autoApprove = true;
    } else if (!arg.startsWith('-')) {
      inputPath = arg;
    }
  }

  if (!inputPath)
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: 'ethos eval run requires a tasks file',
      action:
        'Usage: ethos eval run <tasks.jsonl> --expected <expected.jsonl> [--scorer exact|contains|regex|llm] [--concurrency N] [--output out.jsonl] [--evolve [--auto-approve]] [--json]',
    });
  if (!expectedPath)
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: '--expected <expected.jsonl> is required',
      action:
        'Usage: ethos eval run <tasks.jsonl> --expected <expected.jsonl> [--scorer exact|contains|regex|llm] [--concurrency N] [--output out.jsonl] [--evolve [--auto-approve]] [--json]\nPass --expected pointing at a JSONL file with expected outputs.',
    });

  const base = inputPath.replace(/\.jsonl$/, '');
  if (!outputPath) outputPath = `${base}.eval.jsonl`;

  return { inputPath, expectedPath, outputPath, scorer, concurrency, evolve, autoApprove };
}
