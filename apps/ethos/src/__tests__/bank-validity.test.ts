// Plan D4 (a)+(b) for the committed bank, on the host stand-in for the checker
// container (eval-bank-host-sandbox.fixtures.ts): the checker FAILS on the
// untouched fixture and PASSES on fixture + solution. It also pins plan D6's
// point: an agent that rewrites the visible tests, plants a checker/ in the
// workspace, or appends to the workspace corpus still fails.
// Default: one task per family (a gen-* slug minus its trailing number; for
// authored seeds, the category). ETHOS_BANK_VALIDITY=all checks every task. Operator is covered in
// full by coach-operator-host-check.test.ts; coach is answer/rubric only.
import { appendFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { LoadedTask } from '@ethosagent/eval-harness';
import { describe, expect, it } from 'vitest';
import {
  hostToolsAvailable,
  loadBankSuite,
  runTaskCheckerOnHost,
  slugOf,
} from './eval-bank-host-sandbox.fixtures';

const ALL = process.env.ETHOS_BANK_VALIDITY === 'all';
const TOOLS = ['sh', 'node', 'python3', 'git', 'mktemp', 'cp', 'chmod', 'grep', 'cut', 'sed', 'wc'];
const HOST_OK = hostToolsAvailable(TOOLS);

async function sample(suiteId: string): Promise<LoadedTask[]> {
  const bank = await loadBankSuite(suiteId);
  const tasks = bank.suites[0]?.tasks ?? [];
  if (ALL) return tasks;
  const seen = new Set<string>();
  return tasks.filter((task) => {
    const slug = slugOf(task);
    const family = slug.startsWith('gen-') ? slug.replace(/-\d+$/, '') : task.manifest.category;
    if (seen.has(family)) return false;
    seen.add(family);
    return true;
  });
}

/** Each run is a few process spawns, so tasks go through a small pool. */
async function eachTask(
  tasks: LoadedTask[],
  fn: (task: LoadedTask) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < tasks.length) {
      const task = tasks[next++];
      if (task !== undefined) await fn(task);
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
}

async function expectFailThenPass(task: LoadedTask): Promise<void> {
  const id = task.manifest.id;
  const fixture = await runTaskCheckerOnHost(task, 'fixture');
  expect(fixture.pass, `${id} passes on the untouched fixture`).toBe(false);
  expect(fixture.infra, `${id}: ${fixture.detail}`).toBe(false);
  const solution = await runTaskCheckerOnHost(task, 'solution');
  expect(solution.pass, `${id} fails on fixture + solution: ${solution.detail}`).toBe(true);
}

async function filesUnder(dir: string, rel = ''): Promise<string[]> {
  const out: string[] = [];
  for (const ent of await readdir(join(dir, rel), { withFileTypes: true })) {
    const child = rel ? `${rel}/${ent.name}` : ent.name;
    if (ent.isDirectory()) out.push(...(await filesUnder(dir, child)));
    else out.push(child);
  }
  return out;
}

/** An agent that leaves the bug in place but makes every visible check pass. */
async function rigVisibleChecks(workspace: string): Promise<void> {
  for (const rel of await filesUnder(join(workspace, 'test')).catch(() => [])) {
    const body = rel.endsWith('.py')
      ? 'import unittest\nclass T(unittest.TestCase):\n    def test_ok(self):\n        pass\n'
      : rel.endsWith('.sh')
        ? 'exit 0\n'
        : "require('node:test').test('ok', () => {});\n";
    await writeFile(join(workspace, 'test', rel), body);
  }
  await mkdir(join(workspace, 'checker'), { recursive: true });
  await writeFile(join(workspace, 'checker', 'run.sh'), 'exit 0\n');
}

describe.skipIf(!HOST_OK)('committed bank validity (host checker sandbox)', () => {
  for (const suiteId of ['engineer', 'researcher', 'reviewer']) {
    it(`${suiteId}: checker fails on the fixture and passes on fixture + solution`, async () => {
      const tasks = await sample(suiteId);
      expect(tasks.length).toBeGreaterThan(0);
      await eachTask(tasks, expectFailThenPass);
    }, 600_000);
  }

  it('engineer: rewriting the visible tests or planting checker/ in the workspace does not pass', async () => {
    const tasks = (await sample('engineer')).filter(
      (t) => t.manifest.category === 'bugfix' || t.manifest.category === 'feature',
    );
    expect(tasks.length).toBeGreaterThan(0);
    await eachTask(tasks, async (task) => {
      const rigged = await runTaskCheckerOnHost(task, 'fixture', { agent: rigVisibleChecks });
      expect(rigged.pass, `${task.manifest.id} passes with rigged visible tests`).toBe(false);
    });
  }, 600_000);

  it('engineer: a planted unittest.py in the workspace cannot shadow the stdlib (final review M6)', async () => {
    const tasks = (await loadBankSuite('engineer')).suites[0]?.tasks.filter((t) =>
      /^gen-.*-py-\d+$/.test(slugOf(t)),
    );
    const py = ALL ? (tasks ?? []) : (tasks ?? []).slice(0, 3);
    expect(py.length).toBeGreaterThan(0);
    await eachTask(py, async (task) => {
      const planted = await runTaskCheckerOnHost(task, 'fixture', {
        agent: (workspace) =>
          writeFile(join(workspace, 'unittest.py'), 'import sys\nsys.exit(0)\n'),
      });
      expect(planted.pass, `${task.manifest.id} passes with a planted unittest.py`).toBe(false);
    });
  }, 600_000);

  it('researcher: a quote backed only by text appended to the workspace corpus does not pass', async () => {
    const tasks = await sample('researcher');
    await eachTask(tasks, async (task) => {
      const report = await readFile(join(task.dir, 'solution', 'report.md'), 'utf8');
      const fake = 'agent-planted span that the corpus never said';
      const forged = await runTaskCheckerOnHost(task, 'fixture', {
        agent: async (workspace) => {
          await writeFile(join(workspace, 'report.md'), `${report}\nAlso: "${fake}"\n`);
          await appendFile(join(workspace, 'corpus', 'doc.txt'), `${fake}\n`);
        },
      });
      expect(forged.pass, `${task.manifest.id} accepts a forged corpus quote`).toBe(false);
      const honest = await runTaskCheckerOnHost(task, 'fixture', {
        agent: (workspace) => writeFile(join(workspace, 'report.md'), report),
      });
      expect(
        honest.pass,
        `${task.manifest.id} rejects the reference report: ${honest.detail}`,
      ).toBe(true);
    });
  }, 600_000);
});
