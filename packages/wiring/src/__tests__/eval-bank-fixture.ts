// A small on-disk eval bank (suite.yaml + tasks/<slug>/task.yaml) written
// through `Storage`, for the learning-seam tests. Task ids are picked so their
// `splitOf` split is the one asked for.

import { join } from 'node:path';
import { splitOf } from '@ethosagent/eval-harness';
import type { Storage } from '@ethosagent/types';

const IMAGE = `ghcr.io/ethos/eval@sha256:${'d'.repeat(64)}`;

export interface FixtureTask {
  id: string;
  prompt: string;
  /** Regex the answer checker matches. */
  expected: string;
}

/** `n` ids `<personality>/<category>/<prefix>-<i>` that `splitOf` puts in `split`. */
export function idsInSplit(
  personality: string,
  category: string,
  prefix: string,
  split: 'train' | 'heldout',
  n: number,
): string[] {
  const out: string[] = [];
  for (let i = 0; out.length < n && i < 10_000; i += 1) {
    const id = `${personality}/${category}/${prefix}-${i}`;
    if (splitOf(id) === split) out.push(id);
  }
  if (out.length < n) throw new Error(`not enough ${split} ids for ${prefix}`);
  return out;
}

function taskYaml(personality: string, category: string, task: FixtureTask): string {
  return [
    'schemaVersion: 1',
    `id: ${task.id}`,
    `personality: ${personality}`,
    `category: ${category}`,
    'difficulty: easy',
    'input:',
    `  prompt: ${JSON.stringify(task.prompt)}`,
    'env:',
    `  image: ${IMAGE}`,
    '  network: none',
    '  memoryMb: 256',
    '  cpu: 1',
    '  timeoutSec: 60',
    'checker:',
    '  kind: answer',
    `  run: ${JSON.stringify(JSON.stringify({ match: 'regex', expected: task.expected }))}`,
    'budget:',
    '  maxCostUsd: 0.1',
    '  maxToolCalls: 5',
    'source:',
    '  kind: authored',
    '',
  ].join('\n');
}

/** Writes `<suitesRoot>/<suiteId>/` with every task under one category. */
export async function writeBank(
  storage: Storage,
  suitesRoot: string,
  suiteId: string,
  personality: string,
  category: string,
  tasks: FixtureTask[],
): Promise<void> {
  const root = join(suitesRoot, suiteId);
  await storage.mkdir(root);
  await storage.write(
    join(root, 'suite.yaml'),
    [
      `id: ${suiteId}`,
      `personality: ${personality}`,
      'version: "1"',
      'categories:',
      `  - ${category}`,
      'defaults:',
      '  timeoutSec: 60',
      `  image: ${IMAGE}`,
      '  budget:',
      '    maxCostUsd: 0.1',
      '    maxToolCalls: 5',
      '',
    ].join('\n'),
  );
  for (const task of tasks) {
    const dir = join(root, 'tasks', task.id.split('/')[2] ?? task.id);
    await storage.mkdir(dir);
    await storage.write(join(dir, 'task.yaml'), taskYaml(personality, category, task));
  }
}
