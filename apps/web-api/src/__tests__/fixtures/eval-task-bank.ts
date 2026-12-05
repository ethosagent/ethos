// A user eval suite (`<dataDir>/evals/suites/<suite>/`) with train and held-out tasks whose prompts
// are distinctive strings, for the task-browser redaction tests.

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { splitOf } from '@ethosagent/eval-harness';

export const BANK_SUITE = 'tbsuite';
export const TRAIN_PROMPT = 'TRAIN-PROMPT-shown-in-the-browser';
export const HELDOUT_PROMPT = 'HELDOUT-PROMPT-never-sent-over-rpc';
export const HELDOUT_CHECKER = 'HELDOUT-CHECKER-secret-expectation';
const IMAGE = `ghcr.io/ethos/eval@sha256:${'c'.repeat(64)}`;

function idsIn(split: 'train' | 'heldout', n: number): string[] {
  const out: string[] = [];
  for (let i = 0; out.length < n && i < 10_000; i += 1) {
    const id = `${BANK_SUITE}/bugfix/${split}-${i}`;
    if (splitOf(id) === split) out.push(id);
  }
  return out;
}

export interface Bank {
  trainIds: string[];
  heldoutIds: string[];
}

export async function writeTaskBank(dataDir: string): Promise<Bank> {
  const root = join(dataDir, 'evals', 'suites', BANK_SUITE);
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, 'suite.yaml'),
    [
      `id: ${BANK_SUITE}`,
      `personality: ${BANK_SUITE}`,
      'version: "1"',
      'categories: [bugfix]',
      'defaults:',
      '  timeoutSec: 60',
      `  image: ${IMAGE}`,
      '  budget:',
      '    maxCostUsd: 0.1',
      '    maxToolCalls: 5',
      '',
    ].join('\n'),
  );
  const bank = { trainIds: idsIn('train', 2), heldoutIds: idsIn('heldout', 2) };
  for (const [id, prompt, expected] of [
    ...bank.trainIds.map((t) => [t, TRAIN_PROMPT, 'ok'] as const),
    ...bank.heldoutIds.map((t) => [t, HELDOUT_PROMPT, HELDOUT_CHECKER] as const),
  ]) {
    const dir = join(root, 'tasks', id.split('/')[2] ?? id);
    await mkdir(join(dir, 'fixture'), { recursive: true });
    await writeFile(join(dir, 'fixture', `${prompt}-fixture.txt`), 'x');
    await writeFile(
      join(dir, 'task.yaml'),
      [
        'schemaVersion: 1',
        `id: ${id}`,
        `personality: ${BANK_SUITE}`,
        'category: bugfix',
        'difficulty: medium',
        'input:',
        `  prompt: ${JSON.stringify(prompt)}`,
        'env:',
        `  image: ${IMAGE}`,
        '  network: none',
        '  memoryMb: 256',
        '  cpu: 1',
        '  timeoutSec: 60',
        'checker:',
        '  kind: answer',
        `  run: ${JSON.stringify(JSON.stringify({ match: 'regex', expected }))}`,
        'budget:',
        '  maxCostUsd: 0.1',
        '  maxToolCalls: 5',
        'source:',
        '  kind: authored',
        '',
      ].join('\n'),
    );
  }
  return bank;
}
