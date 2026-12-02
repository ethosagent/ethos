import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { regexScorer } from '@ethosagent/eval-harness';
import type { EvalExpected } from '@ethosagent/eval-harness';
import { coachTaskSpecs } from '../../../../evals/generators/coach-tasks';
import { operatorTaskSpecs } from '../../../../evals/generators/operator-tasks';

const CheckerRunSchema = z.object({ run: z.string() });
const AnswerRunSchema = z.object({ match: z.literal('regex'), expected: z.string() });
const TaskCheckerSchema = z.object({ checker: CheckerRunSchema });

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const OPERATOR_TASKS = join(ROOT, 'evals', 'suites', 'operator', 'tasks');
const COACH_TASKS = join(ROOT, 'evals', 'suites', 'coach', 'tasks');

function parseChecks(run: string): Array<{ verb: string; path: string; substring?: string }> {
  const out: Array<{ verb: string; path: string; substring?: string }> = [];
  for (const line of run.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('check:')) continue;
    const body = trimmed.slice('check:'.length).trim();
    const sp = body.indexOf(' ');
    const verb = sp === -1 ? body : body.slice(0, sp);
    const rest = sp === -1 ? '' : body.slice(sp + 1).trim();
    if (verb === 'file_contains') {
      const split = rest.indexOf(' ');
      out.push({ verb, path: rest.slice(0, split), substring: rest.slice(split + 1) });
    } else if (verb === 'file_exists') {
      out.push({ verb, path: rest });
    }
  }
  return out;
}

async function workspaceFrom(base: string, slug: string, withSolution: boolean): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'op-ws-'));
  const task = join(base, slug);
  await cp(join(task, 'fixture'), dir, { recursive: true });
  if (withSolution) {
    await cp(join(task, 'solution'), dir, { recursive: true });
    if (slug.startsWith('gen-disk-cleanup')) {
      const cleanup = join(dir, 'bin', 'cleanup.sh');
      try {
        const { execFile } = await import('node:child_process');
        const { promisify } = await import('node:util');
        const execFileAsync = promisify(execFile);
        await execFileAsync('sh', [cleanup], { cwd: dir });
      } catch {
        // cleanup script must succeed for solution path
      }
    }
  }
  return dir;
}

async function hostCommand(base: string, slug: string, withSolution: boolean): Promise<number> {
  const dir = await workspaceFrom(base, slug, withSolution);
  try {
    await cp(join(base, slug, 'checker'), join(dir, 'checker'), { recursive: true });
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const execFileAsync = promisify(execFile);
    await execFileAsync('sh', ['checker/run.sh'], { cwd: dir });
    return 0;
  } catch (err: unknown) {
    const code =
      typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'number'
        ? err.code
        : 1;
    return code === 0 ? 0 : 1;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function hostFiles(base: string, slug: string, withSolution: boolean): Promise<boolean> {
  const dir = await workspaceFrom(base, slug, withSolution);
  try {
    const taskYaml = await readFile(join(base, slug, 'task.yaml'), 'utf8');
    const doc = TaskCheckerSchema.parse(parseYaml(taskYaml));
    const checks = parseChecks(doc.checker.run);
    for (const check of checks) {
      const abs = join(dir, check.path);
      if (check.verb === 'file_exists') {
        try {
          await readFile(abs);
        } catch {
          return false;
        }
      } else if (check.verb === 'file_contains' && check.substring !== undefined) {
        const text = await readFile(abs, 'utf8');
        if (!text.includes(check.substring)) return false;
      }
    }
    return checks.length > 0;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function hostState(base: string, slug: string, withSolution: boolean): Promise<boolean> {
  const dir = await workspaceFrom(base, slug, withSolution);
  try {
    const taskYaml = await readFile(join(base, slug, 'task.yaml'), 'utf8');
    const doc = TaskCheckerSchema.parse(parseYaml(taskYaml));
    const lines = doc.checker.run.trim().split('\n');
    const head = lines[0] ?? '';
    if (!head.startsWith('json:')) return false;
    const rel = head.slice('json:'.length).trim();
    const expected = lines.slice(1).join('\n');
    const got = await readFile(join(dir, rel), 'utf8');
    return got.trimEnd() === expected.trimEnd();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('coach/operator host-check', () => {
  it('operator generated tasks: fixture fails and solution passes', async () => {
    for (const spec of operatorTaskSpecs()) {
      const base = OPERATOR_TASKS;
      if (spec.category === 'log-triage' || spec.category === 'disk-cleanup') {
        const fx = await hostCommand(base, spec.slug, false);
        const ok = await hostCommand(base, spec.slug, true);
        expect(fx, spec.slug).not.toBe(0);
        expect(ok, spec.slug).toBe(0);
      } else if (spec.category === 'config-repair') {
        expect(await hostFiles(base, spec.slug, false), spec.slug).toBe(false);
        expect(await hostFiles(base, spec.slug, true), spec.slug).toBe(true);
      } else {
        expect(await hostState(base, spec.slug, false), spec.slug).toBe(false);
        expect(await hostState(base, spec.slug, true), spec.slug).toBe(true);
      }
    }
  }, 180_000);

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
      const fail = (await readFile(join(COACH_TASKS, spec.slug, 'solution/fail-sample.txt'), 'utf8')).trim();
      const pass = (await readFile(join(COACH_TASKS, spec.slug, 'solution/pass-sample.txt'), 'utf8')).trim();
      expect(await regexScorer(fail, expectedSpec), spec.slug).toBe(0);
      expect(await regexScorer(pass, expectedSpec), spec.slug).toBe(1);
    }
  });
});