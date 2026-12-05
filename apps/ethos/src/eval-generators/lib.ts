// Pin seed 20261202 in tests and when regenerating committed banks.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const DEFAULT_GEN_SEED = '20261202';
export const CANARY = '# ethos-eval-canary: 8c1f4e2a9b07d6c3';
export const NODE_IMG =
  'ethosagent/eval-node24@sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';
export const PY_IMG =
  'ethosagent/eval-python312@sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';

export function seededRng(seed: string): () => number {
  let counter = 0;
  return () => {
    const hash = createHash('sha256').update(seed).update('\0').update(String(counter++)).digest();
    return hash.readUInt32BE(0) / 0x1_0000_0000;
  };
}

export function taskYaml(opts: {
  id: string;
  personality: string;
  category: string;
  difficulty: 'easy' | 'medium' | 'hard';
  prompt: string;
  image: string;
  checkerRun: string;
  checkerTimeout?: number;
  checkerKind?: 'command' | 'files' | 'state' | 'answer' | 'rubric';
  budget?: { maxCostUsd: number; maxToolCalls: number };
  rubricReason?: string;
}): string {
  const budget = opts.budget ?? { maxCostUsd: 0.6, maxToolCalls: 60 };
  const checkerTimeout = opts.checkerTimeout ?? 120;
  const checkerKind = opts.checkerKind ?? 'command';
  const promptBlock = opts.prompt
    .trimEnd()
    .split('\n')
    .map((l) => `    ${l}`)
    .join('\n');
  const checkerRunBlock =
    checkerKind === 'files' || checkerKind === 'state'
      ? opts.checkerRun
          .trimEnd()
          .split('\n')
          .map((l) => `    ${l}`)
          .join('\n')
      : checkerKind === 'answer'
        ? opts.checkerRun.trim()
        : opts.checkerRun;
  const rubricLine =
    opts.rubricReason !== undefined && opts.rubricReason.length > 0
      ? `rubricReason: ${opts.rubricReason}\n`
      : '';
  const checkerRunYaml =
    checkerKind === 'files' || checkerKind === 'state'
      ? `run: |\n${checkerRunBlock}`
      : checkerKind === 'answer'
        ? `run: ${JSON.stringify(opts.checkerRun.trim())}`
        : `run: ${checkerRunYamlScalar(checkerRunBlock, checkerKind)}`;
  return `${CANARY}
schemaVersion: 1
id: ${opts.id}
personality: ${opts.personality}
category: ${opts.category}
difficulty: ${opts.difficulty}
input:
  prompt: |
${promptBlock}
env:
  image: ${opts.image}
  network: none
  memoryMb: 1024
  cpu: 1
  timeoutSec: 600
checker:
  kind: ${checkerKind}
  ${checkerRunYaml}
  timeoutSec: ${checkerTimeout}
budget:
  maxCostUsd: ${budget.maxCostUsd}
  maxToolCalls: ${budget.maxToolCalls}
${rubricLine}source:
  kind: templated
`;
}

function checkerRunYamlScalar(run: string, kind: string): string {
  if (kind === 'answer') {
    return JSON.stringify(run);
  }
  if (run.includes('\n') || run.includes(':') || run.includes('#')) {
    return `|\n    ${run.replace(/\n/g, '\n    ')}`;
  }
  return run;
}

export function writeFile(baseDir: string, rel: string, content: string): void {
  const p = join(baseDir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content, 'utf8');
}

export function parseGeneratorArgs(argv: string[]): { seed: string; out: string } {
  let seed = DEFAULT_GEN_SEED;
  let out = '';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '';
    if (a === '--seed') {
      seed = argv[++i] ?? seed;
    } else if (a === '--out') {
      out = argv[++i] ?? out;
    }
  }
  return { seed, out };
}
