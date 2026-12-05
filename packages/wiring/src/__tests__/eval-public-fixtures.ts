// An imported SWE-bench Verified cache for wiring tests: what `importPublicSuite` leaves under
// `<dataDir>/evals/cache/swebench-verified/<revision>/` (`eval-public-import.ts`).

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SWEBENCH_VERIFIED } from '@ethosagent/eval-harness';

export const PUBLIC_PROMPT = 'UNIQUE-PROBLEM-STATEMENT-do-not-leak';
export const INSTANCE_IMAGE = `swebench/sweb.eval.x86_64.proj_1776_proj-1:latest@sha256:${'c'.repeat(64)}`;

export function publicCacheDir(dataDir: string): string {
  return join(dataDir, 'evals', 'cache', SWEBENCH_VERIFIED.suiteId, SWEBENCH_VERIFIED.revision);
}

export function writeImportedPublicSuite(dataDir: string, count = 5): string[] {
  const dir = publicCacheDir(dataDir);
  mkdirSync(dir, { recursive: true });
  const ids = Array.from({ length: count }, (_, i) => `proj__proj-${i + 1}`);
  writeFileSync(
    join(dir, 'dataset.json'),
    JSON.stringify(
      ids.map((id, i) => ({
        instance_id: id,
        image: `swebench/sweb.eval.x86_64.${id.replace('__', '_1776_')}:latest@sha256:${String(i).repeat(64)}`,
        problem_statement: `${PUBLIC_PROMPT} ${id}`,
        difficulty: 'medium',
      })),
    ),
  );
  writeFileSync(
    join(dir, 'import.json'),
    JSON.stringify({
      suiteId: SWEBENCH_VERIFIED.suiteId,
      revision: SWEBENCH_VERIFIED.revision,
      rows: 500,
      limit: count,
      imported: count,
      importedAt: '2026-12-01T00:00:00.000Z',
    }),
  );
  return ids.map((id) => `${SWEBENCH_VERIFIED.taskIdPrefix}${id}`);
}
