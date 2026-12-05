import { access, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { EthosError } from '@ethosagent/types';
import { parseEvalTaskDocument } from '@ethosagent/wiring';

export async function discoverSuiteTaskIds(repoRoot: string): Promise<string[]> {
  const suitesRoot = join(repoRoot, 'evals', 'suites');
  const ids: string[] = [];

  async function walk(dir: string): Promise<void> {
    try {
      await access(dir);
    } catch {
      return;
    }
    const entries = await readdir(dir, { withFileTypes: true });
    for (const ent of entries) {
      const p = join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(p);
      } else if (ent.name === 'task.yaml') {
        const content = await readFile(p, 'utf-8');
        const parsed = parseEvalTaskDocument(content);
        if (!parsed.success) {
          throw new EthosError({
            code: 'EVAL_INVALID_LINE',
            cause: `${p}: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
            action: 'Fix the task.yaml schema violations listed above.',
          });
        }
        ids.push(parsed.data.id);
      }
    }
  }

  await walk(suitesRoot);
  return ids;
}

export function parseLockObject(lockRaw: unknown, lockPath: string): Record<string, string> {
  if (typeof lockRaw !== 'object' || lockRaw === null || Array.isArray(lockRaw)) {
    throw new EthosError({
      code: 'EVAL_INVALID_LINE',
      cause: `${lockPath} must be a JSON object`,
      action: 'Fix evals/splits.lock.json or regenerate with ethos eval validate --write-lock.',
    });
  }
  const lock: Record<string, string> = {};
  for (const [k, v] of Object.entries(lockRaw)) {
    if (typeof v !== 'string') {
      throw new EthosError({
        code: 'EVAL_INVALID_LINE',
        cause: `${lockPath} entry "${k}" must be a string`,
        action: 'Fix evals/splits.lock.json or regenerate with ethos eval validate --write-lock.',
      });
    }
    lock[k] = v;
  }
  return lock;
}

export function parseValidateArgs(args: string[]): {
  writeLock: boolean;
  docker: boolean;
  suiteIds: string[];
} {
  let writeLock = false;
  let docker = false;
  const suiteIds: string[] = [];
  for (const arg of args) {
    if (arg === '--write-lock') {
      writeLock = true;
    } else if (arg === '--docker') {
      docker = true;
    } else if (arg.startsWith('-')) {
      throw new EthosError({
        code: 'INVALID_INPUT',
        cause: `Unknown option: ${arg}`,
        action: 'Usage: ethos eval validate [<suite…|all>] [--write-lock] [--docker] [--json]',
      });
    } else {
      suiteIds.push(arg);
    }
  }
  return { writeLock, docker, suiteIds };
}

export async function listBuiltinSuiteIds(
  repoRoot: string,
  requested: string[],
): Promise<string[]> {
  const suitesRoot = join(repoRoot, 'evals', 'suites');
  if (requested.length === 0 || requested.includes('all')) {
    try {
      const entries = await readdir(suitesRoot, { withFileTypes: true });
      return entries
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b));
    } catch {
      return [];
    }
  }
  return [...requested].sort((a, b) => a.localeCompare(b));
}
