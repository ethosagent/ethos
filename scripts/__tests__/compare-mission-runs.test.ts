import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// The fixtures are `ethos missions export` output (one JSON document, see `case 'export'` in
// apps/ethos/src/commands/missions.ts), named .jsonl because the plan redirects into run1.jsonl.
const SCRIPT = join(process.cwd(), 'scripts', 'compare-mission-runs.mjs');
const RUN1 = join(process.cwd(), 'scripts', '__tests__', 'fixtures', 'mission-run1.jsonl');
const RUN2 = join(process.cwd(), 'scripts', '__tests__', 'fixtures', 'mission-run2.jsonl');
const dirs: string[] = [];

function run(...args: string[]) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function tmp(name: string, content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'compare-runs-'));
  dirs.push(dir);
  const file = join(dir, name);
  writeFileSync(file, content);
  return file;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('compare-mission-runs', () => {
  it('prints decision counts by actor, approval prompts and refusals for both runs', () => {
    const { code, out } = run(RUN1, RUN2);
    expect(code).toBe(0);
    expect(out).toMatch(/decisions by actor: mission:auto\s+3\s+0/);
    expect(out).toMatch(/decisions by actor: reviewer\s+1\s+0/);
    expect(out).toMatch(/decisions by actor: web:admin\s+0\s+4/);
    expect(out).toMatch(/approval prompts \(question events\)\s+0\s+2/);
    expect(out).toMatch(/refusals: tool_blocked gate=grant\s+1\s+0/);
    expect(out).toMatch(/refusals: decision verdict=refuse\s+1\s+0/);
  });

  it('prints mode, versions, milestone outcomes and spend', () => {
    const { out } = run(RUN1, RUN2);
    expect(out).toMatch(/mode \/ level\s+yolo L3\s+standard L2/);
    expect(out).toMatch(/version v0\s+achieved, locked 2026-01-02T10:05:00.000Z/);
    expect(out).toMatch(/milestones: passed\s+2\s+1/);
    expect(out).toMatch(/milestones: parked\s+0\s+1/);
    expect(out).toMatch(/milestone attempts \(sum\)\s+3\s+4/);
    expect(out).toMatch(/spend: action costUsd \(sum\)\s+0.5\s+0/);
    expect(out).toMatch(/spend: budget_spent events \(sum\)\s+1.25\s+0.75/);
    expect(out).toMatch(/spend: reservations\s+not in export/);
  });

  it('prints the evidence each exit-gate check needs, and says so when the export lacks it', () => {
    const { out } = run(RUN1, RUN2);
    expect(out).toMatch(/1 think: suggestions with a decision child\s+1\s+1/);
    expect(out).toMatch(/1 think: adopt\/reject decisions with a reason\s+2\s+1/);
    expect(out).toMatch(/2 act: version_locked before first git_push\s+yes\s+yes/);
    expect(out).toMatch(/2 act: screenshot evidence and judge votes\s+not in export/);
    expect(out).toMatch(/3 retry: milestones failed then passed\s+1\s+0/);
    expect(out).toMatch(/3 retry: check fail then pass per goal attempt\s+not in export/);
    expect(out).toMatch(/4 pre-mortem: v0 risks with a check id\s+2 of 2\s+1 of 2/);
    expect(out).toMatch(/4 pre-mortem: v0 locked after premortem\s+yes\s+yes/);
    expect(out).toMatch(
      /5 yolo: decisions by an actor other than mission:auto or reviewer\s+0\s+5/,
    );
    expect(out).toMatch(/6 limits: actions created after the missions_disabled pause\s+0\s+n\/a/);
    expect(out).toMatch(/7 tell: reports skipped_empty\s+1\s+0/);
    expect(out).toMatch(/7 tell: milestone report lag after validator_passed \(max s\)\s+40\s+10/);
    expect(out).toMatch(/7 tell: llm usage rows per tick\s+not in export/);
    expect(out).toMatch(/8 undo: undo actions whose parent is a deploy\s+1\s+0/);
    expect(out).toMatch(/8 undo: running image digests and \/api\/health\s+not in export/);
  });

  it('is stable: the same inputs print the same text', () => {
    expect(run(RUN1, RUN2).out).toBe(run(RUN1, RUN2).out);
  });

  it('reports and counts a malformed row without failing', () => {
    const doc = JSON.parse(readFileSync(RUN1, 'utf8'));
    doc.events.push({ id: 'bad', kind: 'not_a_kind', at: 5 });
    doc.actions.push('nope');
    const bad = tmp('bad.jsonl', JSON.stringify(doc));
    const { code, out, err } = run(bad, RUN2);
    expect(code).toBe(0);
    expect(out).toMatch(/malformed rows \(total\)\s+2\s+0/);
    expect(out).toMatch(/malformed rows: events\s+1\s+0/);
    expect(err).toMatch(/run1: events\[\d+\] is malformed/);
    expect(out).toMatch(/decisions by actor: mission:auto\s+3\s+0/);
  });

  it('exits 2 on a usage error, a missing file and a file that is not JSON', () => {
    expect(run().code).toBe(2);
    expect(run(RUN1).code).toBe(2);
    expect(run(RUN1, join(tmpdir(), 'no-such-export.jsonl')).code).toBe(2);
    const junk = tmp('junk.jsonl', 'not json\n');
    const r = run(RUN1, junk);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/junk\.jsonl/);
  });
});
