import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { EvalExpected, LoadedTask } from '@ethosagent/eval-harness';
import { regexScorer } from '@ethosagent/eval-harness';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { coachTaskSpecs } from '../eval-generators/coach-tasks';
import { operatorTaskSpecs } from '../eval-generators/operator-tasks';
import {
  hostToolsAvailable,
  loadBankSuite,
  runTaskCheckerOnHost,
  SUITES_ROOT,
  slugOf,
} from './eval-bank-host-sandbox.fixtures';

const AnswerRunSchema = z.object({ match: z.literal('regex'), expected: z.string() });

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const COACH_TASKS = join(SUITES_ROOT, 'coach', 'tasks');

async function operatorTasks(): Promise<Map<string, LoadedTask>> {
  const bank = await loadBankSuite('operator');
  const out = new Map<string, LoadedTask>();
  for (const task of bank.suites[0]?.tasks ?? []) {
    out.set(slugOf(task), task);
  }
  return out;
}

describe('coach/operator host-check', () => {
  // Operator checkers (command, files, state) run through eval-harness
  // runChecker in the host stand-in for the checker container, so files
  // checks parse with the real parseChecks (@ethosagent/safety-groundtruth).
  it.skipIf(!hostToolsAvailable(['sh', 'grep', 'cat']))(
    'operator generated tasks: fixture fails and solution passes',
    async () => {
      const tasks = await operatorTasks();
      for (const spec of operatorTaskSpecs()) {
        const task = tasks.get(spec.slug);
        expect(task, spec.slug).toBeDefined();
        if (task === undefined) continue;
        const solutionReplacesFixture = spec.category === 'disk-cleanup';
        const fixture = await runTaskCheckerOnHost(task, 'fixture');
        const solution = await runTaskCheckerOnHost(task, 'solution', { solutionReplacesFixture });
        expect(fixture.pass, `${spec.slug} fixture: ${fixture.detail}`).toBe(false);
        expect(fixture.infra, spec.slug).toBe(false);
        expect(solution.pass, `${spec.slug} solution: ${solution.detail}`).toBe(true);
      }
    },
    180_000,
  );

  it('coach answer tasks: regex fails on fail-sample and passes on pass-sample', async () => {
    for (const spec of coachTaskSpecs('20261202')) {
      if (spec.kind !== 'answer') continue;
      const taskYaml = await readFile(join(COACH_TASKS, spec.slug, 'task.yaml'), 'utf8');
      const raw = parseYaml(taskYaml);
      const checkerRun = z
        .object({ checker: z.object({ kind: z.literal('answer'), run: z.string() }) })
        .parse(raw);
      const answer = AnswerRunSchema.parse(JSON.parse(checkerRun.checker.run));
      const expected = answer.expected;
      const expectedSpec: EvalExpected = { id: spec.slug, expected, match: 'regex' };
      const fail = await readFile(join(COACH_TASKS, spec.slug, 'solution/fail-sample.txt'), 'utf8');
      const pass = await readFile(join(COACH_TASKS, spec.slug, 'solution/pass-sample.txt'), 'utf8');
      expect(await regexScorer(fail, expectedSpec), spec.slug).toBe(0);
      expect(await regexScorer(pass, expectedSpec), spec.slug).toBe(1);
    }
  });
});
