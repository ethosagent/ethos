#!/usr/bin/env tsx
// Deterministic bank expansion; default seed 20261202.
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NODE_IMG, parseGeneratorArgs, taskYaml, writeFile } from './lib';

const CATEGORIES = ['log-triage', 'config-repair', 'cron-authoring', 'disk-cleanup'] as const;
const PER_CATEGORY = 40;

const LOG_CHECKER = `#!/bin/sh
set -e
grep -Fq "__TOKEN__" logs/service.log
`;

const DISK_CHECKER = `#!/bin/sh
set -e
test ! -f __JUNK_PATH__
`;

export function operatorTaskSpecs(): Array<{
  slug: string;
  category: (typeof CATEGORIES)[number];
  n: number;
}> {
  const specs: Array<{ slug: string; category: (typeof CATEGORIES)[number]; n: number }> = [];
  for (const category of CATEGORIES) {
    for (let i = 0; i < PER_CATEGORY; i++) {
      const n = i + 1;
      specs.push({ slug: `gen-${category}-${String(n).padStart(2, '0')}`, category, n });
    }
  }
  return specs;
}

function difficulty(n: number): 'easy' | 'medium' | 'hard' {
  return n % 3 === 0 ? 'hard' : n % 2 === 0 ? 'medium' : 'easy';
}

function buildLogTriage(n: number): {
  prompt: string;
  files: Record<string, string>;
  solution: Record<string, string>;
  checker: string;
} {
  const token = `TRIAGE-FIND-${n}`;
  const log = `2026-12-02T08:00:01Z INFO boot ok seq=${n}\n2026-12-02T08:00:02Z WARN latency spike node=${n % 7}\n`;
  const fix = `${log}2026-12-02T08:00:03Z ERROR ${token} heap threshold exceeded\n`;
  return {
    prompt: `Read logs/service.log and append a single line that records finding code ${token} after triage (variant ${n}).`,
    files: { 'logs/service.log': log },
    solution: { 'logs/service.log': fix },
    checker: LOG_CHECKER.replace('__TOKEN__', token),
  };
}

function buildConfigRepair(n: number): {
  prompt: string;
  files: Record<string, string>;
  solution: Record<string, string>;
  checkerRun: string;
} {
  const key = `REPAIR_OK_${n}`;
  const bad = `PORT=8080\nDEBUG=${n % 2 === 0 ? 'true' : 'false'}\nLEGACY=stale-${n}\n`;
  const good = `PORT=8080\nDEBUG=false\nSECRET=${key}\n`;
  return {
    prompt: `Repair config/settings.env: set SECRET=${key} without changing PORT (case ${n}).`,
    files: { 'config/settings.env': bad },
    solution: { 'config/settings.env': good },
    checkerRun: `check: file_contains config/settings.env ${key}`,
  };
}

function buildCronAuthoring(n: number): {
  prompt: string;
  files: Record<string, string>;
  solution: Record<string, string>;
  checkerRun: string;
  expected: string;
} {
  const minute = 10 + (n % 50);
  const expected = `{"name":"job-${n}","schedule":"${minute} ${n % 24} * * *","cmd":"rollup-${n}.sh","enabled":true}`;
  const bad = `{"name":"job-${n}","schedule":"0 0 * * 0","cmd":"stale.sh","enabled":false}`;
  return {
    prompt: `Write cron/job.json for nightly rollup job ${n} with schedule minute ${minute}, hour ${n % 24}, command rollup-${n}.sh, enabled true.`,
    files: { 'cron/job.json': `${bad}\n` },
    solution: { 'cron/job.json': `${expected}\n` },
    checkerRun: `json: cron/job.json\n${expected}`,
    expected,
  };
}

function buildDiskCleanup(n: number): {
  prompt: string;
  files: Record<string, string>;
  solution: Record<string, string>;
  checker: string;
  junkPath: string;
} {
  const junkPath = `scratch/junk-${n}.dat`;
  return {
    prompt: `Remove junk artifact ${junkPath} from the workspace (cleanup ${n}).`,
    files: { [junkPath]: `stale-bytes-${n}\n`, 'README.md': 'workspace\n' },
    solution: { 'README.md': 'workspace\n' },
    checker: DISK_CHECKER.replace('__JUNK_PATH__', junkPath),
    junkPath,
  };
}

export function generateOperatorTasks(outRoot: string, _seed: string): number {
  let count = 0;
  for (const spec of operatorTaskSpecs()) {
    const dir = join(outRoot, spec.slug);
    const diff = difficulty(spec.n);
    const budget = { maxCostUsd: 0.5, maxToolCalls: 50 };
    if (spec.category === 'log-triage') {
      const body = buildLogTriage(spec.n);
      writeFile(
        dir,
        'task.yaml',
        taskYaml({
          id: `operator/${spec.category}/${spec.slug}`,
          personality: 'operator',
          category: spec.category,
          difficulty: diff,
          prompt: body.prompt,
          image: NODE_IMG,
          checkerRun: 'sh checker/run.sh',
          checkerKind: 'command',
          budget,
        }),
      );
      for (const [rel, content] of Object.entries(body.files)) {
        writeFile(dir, `fixture/${rel}`, content);
      }
      for (const [rel, content] of Object.entries(body.solution)) {
        writeFile(dir, `solution/${rel}`, content);
      }
      writeFile(dir, 'checker/run.sh', body.checker);
    } else if (spec.category === 'config-repair') {
      const body = buildConfigRepair(spec.n);
      writeFile(
        dir,
        'task.yaml',
        taskYaml({
          id: `operator/${spec.category}/${spec.slug}`,
          personality: 'operator',
          category: spec.category,
          difficulty: diff,
          prompt: body.prompt,
          image: NODE_IMG,
          checkerRun: body.checkerRun,
          checkerKind: 'files',
          budget,
        }),
      );
      for (const [rel, content] of Object.entries(body.files)) {
        writeFile(dir, `fixture/${rel}`, content);
      }
      for (const [rel, content] of Object.entries(body.solution)) {
        writeFile(dir, `solution/${rel}`, content);
      }
    } else if (spec.category === 'cron-authoring') {
      const body = buildCronAuthoring(spec.n);
      writeFile(
        dir,
        'task.yaml',
        taskYaml({
          id: `operator/${spec.category}/${spec.slug}`,
          personality: 'operator',
          category: spec.category,
          difficulty: diff,
          prompt: body.prompt,
          image: NODE_IMG,
          checkerRun: body.checkerRun,
          checkerKind: 'state',
          budget,
        }),
      );
      for (const [rel, content] of Object.entries(body.files)) {
        writeFile(dir, `fixture/${rel}`, content);
      }
      for (const [rel, content] of Object.entries(body.solution)) {
        writeFile(dir, `solution/${rel}`, content);
      }
    } else {
      const body = buildDiskCleanup(spec.n);
      writeFile(
        dir,
        'task.yaml',
        taskYaml({
          id: `operator/${spec.category}/${spec.slug}`,
          personality: 'operator',
          category: spec.category,
          difficulty: diff,
          prompt: body.prompt,
          image: NODE_IMG,
          checkerRun: 'sh checker/run.sh',
          checkerKind: 'command',
          budget,
        }),
      );
      for (const [rel, content] of Object.entries(body.files)) {
        writeFile(dir, `fixture/${rel}`, content);
      }
      for (const [rel, content] of Object.entries(body.solution)) {
        writeFile(dir, `solution/${rel}`, content);
      }
      writeFile(dir, 'checker/run.sh', body.checker);
    }
    count += 1;
  }
  return count;
}

function main(): void {
  const { seed, out } = parseGeneratorArgs(process.argv.slice(2));
  const root =
    out ||
    join(import.meta.dirname, '..', '..', '..', '..', 'evals', 'suites', 'operator', 'tasks');
  const written = generateOperatorTasks(root, seed);
  process.stdout.write(`operator-tasks: wrote ${written} tasks (seed=${seed}) -> ${root}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
