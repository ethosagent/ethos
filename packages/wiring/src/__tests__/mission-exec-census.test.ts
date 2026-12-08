// ADR 0015 (G-MSN-EXEC): who may set `RunOptions.readmitContainedExec` / `containedExec: true`.
// A second setter would readmit the shell to a turn nobody proved is boxed, so the census scans
// production source (like core's `audience-census.test.ts` and `single-owner.test.ts`). Allowed:
//   - `readmitContainedExec`: the declaration (`ExecReadmit`) and its reader in core
//     (`agent-loop/audience.ts`, `agent-loop/stages/turn-setup.ts`) and the forwarder
//     `goal-attempt.ts`;
//   - `containedExec: true`: exactly one setter, `MissionActBinding.attempt` (`mission-act-binding.ts`).
// `runPlan` (build-agent-loop.ts) has neither: the planning turn gets the same proof through
// `MissionActBinding.wrapPlan` (the same one setter) and `createGoalPlan` (goal-attempt.ts, the
// same forwarder). The gate's tool list and core's must stay equal.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { MISSION_CONTAINED_EXEC_TOOLS } from '@ethosagent/core';
import { CONTAINED_EXEC_TOOLS } from '@ethosagent/mission-runner';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..', '..', '..');
const SKIP = new Set([
  'node_modules',
  'dist',
  '.git',
  '__tests__',
  '__fixtures__',
  'plan',
  '.logs',
]);

function scan(pattern: RegExp): Array<{ file: string; count: number }> {
  const hits: Array<{ file: string; count: number }> = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      if (SKIP.has(entry)) continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) {
        const count = readFileSync(full, 'utf8')
          .split('\n')
          .filter((l) => pattern.test(l)).length;
        if (count > 0) hits.push({ file: relative(ROOT, full).split(sep).join('/'), count });
      }
    }
  };
  for (const top of ['packages', 'extensions', 'apps']) walk(join(ROOT, top));
  return hits.sort((a, b) => a.file.localeCompare(b.file));
}

/** A line that is not a comment, so prose naming the flag is not a use. */
const CODE = (word: string) => new RegExp(`^(?!\\s*(//|\\*|/\\*)).*${word}`);

describe('who sets the contained-exec readmit', () => {
  it('readmitContainedExec appears only in core and goal-attempt', () => {
    expect(scan(CODE('readmitContainedExec')).map((h) => h.file)).toEqual([
      'packages/core/src/agent-loop/audience.ts',
      'packages/core/src/agent-loop/stages/turn-setup.ts',
      'packages/wiring/src/goal-attempt.ts',
    ]);
  });

  it('`containedExec: true` is assigned in exactly one place: MissionActBinding.attempt', () => {
    expect(scan(CODE('containedExec: true'))).toEqual([
      { file: 'packages/wiring/src/mission-act-binding.ts', count: 1 },
    ]);
  });

  it('goal-attempt forwards it only for containedExec === true on a mission origin', () => {
    const src = readFileSync(join(ROOT, 'packages/wiring/src/goal-attempt.ts'), 'utf8');
    expect(src).toMatch(/o\.containedExec === true && isMissionOrigin\(o\.origin\)/);
  });

  it('runPlan and the rest of build-agent-loop never mention either', () => {
    const src = readFileSync(join(ROOT, 'packages/wiring/src/build-agent-loop.ts'), 'utf8');
    expect(src).not.toMatch(/readmitContainedExec|\bcontainedExec\b/);
  });

  it('the gate backstop lists exactly core’s readmitted tools', () => {
    expect([...CONTAINED_EXEC_TOOLS].sort()).toEqual([...MISSION_CONTAINED_EXEC_TOOLS].sort());
  });
});
