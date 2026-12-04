import { access, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');

/** Floor rises as committed generated banks grow; coach/operator excluded. */
const ENGINEER_FLOOR = 210;
const RESEARCHER_FLOOR = 202;
const REVIEWER_FLOOR = 202;
const COACH_FLOOR = 160;
const OPERATOR_FLOOR = 160;

const TaskIdDoc = z.object({ id: z.string(), personality: z.string() });

async function countSuiteTasks(suiteId: string, personality: string): Promise<number> {
  const tasksRoot = join(ROOT, 'evals', 'suites', suiteId, 'tasks');
  let count = 0;
  await access(tasksRoot);
  const slugs = await readdir(tasksRoot, { withFileTypes: true });
  for (const ent of slugs) {
    if (!ent.isDirectory()) continue;
    const yamlPath = join(tasksRoot, ent.name, 'task.yaml');
    // A missing or unparseable task.yaml fails the test instead of shrinking the count.
    const content = await readFile(yamlPath, 'utf8');
    const doc = TaskIdDoc.safeParse(parseYaml(content));
    if (!doc.success) throw new Error(`${yamlPath}: task.yaml lacks id/personality`);
    if (doc.data.personality === personality) count += 1;
  }
  return count;
}

describe('eval suite bank size', () => {
  it('live personalities each meet the pinned task floor', async () => {
    const engineer = await countSuiteTasks('engineer', 'engineer');
    const researcher = await countSuiteTasks('researcher', 'researcher');
    const reviewer = await countSuiteTasks('reviewer', 'reviewer');
    expect(engineer).toBeGreaterThanOrEqual(ENGINEER_FLOOR);
    expect(researcher).toBeGreaterThanOrEqual(RESEARCHER_FLOOR);
    expect(reviewer).toBeGreaterThanOrEqual(REVIEWER_FLOOR);
  });

  it('coach and operator meet the archived personality floors', async () => {
    const coach = await countSuiteTasks('coach', 'coach');
    const operator = await countSuiteTasks('operator', 'operator');
    expect(coach).toBeGreaterThanOrEqual(COACH_FLOOR);
    expect(operator).toBeGreaterThanOrEqual(OPERATOR_FLOOR);
  });
});
