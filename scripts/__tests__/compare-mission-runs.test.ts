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
    expect(out).toMatch(/2 act: screenshot evidence rows\s+not in export/);
    expect(out).toMatch(/2 act: judge votes\s+not in export/);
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

  describe('export version 2', () => {
    const attempt = (n: number, status: string, votes: number) => ({
      id: `a${n}`,
      n,
      startedAt: '2026-01-02T10:00:00.000Z',
      completedAt: '2026-01-02T10:01:00.000Z',
      costUsd: 0.1,
      score: status === 'pass' ? 1 : 0.5,
      checks: [
        {
          id: 'cookie-flags',
          status,
          method: 'sandbox',
          judges: Array.from({ length: votes }, (_, i) => ({
            alias: `j${i}`,
            family: 'openai',
            met: status === 'pass',
            score: 1,
          })),
        },
        { id: 'argon2id', status: 'pass', method: 'command', judges: [] },
      ],
    });
    const evidenceRow = (id: string, kind: string) => ({
      id,
      attemptN: 2,
      criterionId: null,
      kind,
      producer: 'runner',
      contentSha256: `sha-${id}`,
      mime: 'image/png',
      bytes: 9,
      createdAt: '2026-01-02T10:01:00.000Z',
      purged: false,
    });
    const reservation = (id: string, state: string, spentUsd: number | null) => ({
      id,
      state,
      reservedUsd: 2,
      spentUsd,
      createdAt: '2026-01-02T10:00:00.000Z',
      expiresAt: '2026-01-02T10:30:00.000Z',
      day: '2026-01-02',
    });
    const wake = (id: string, source: string, state: string) => ({
      id,
      source,
      reason: 'r',
      fireAt: '2026-01-02T10:00:00.000Z',
      eventRef: null,
      reservationId: null,
      state,
      createdAt: '2026-01-02T09:59:00.000Z',
      firedAt: null,
    });
    const v2 = (name: string, path: string, extra: Record<string, unknown>) => {
      const doc = JSON.parse(readFileSync(path, 'utf8'));
      return tmp(name, JSON.stringify({ ...doc, exportVersion: 2, ...extra }));
    };
    const full1 = () =>
      v2('v2-run1.jsonl', RUN1, {
        reservations: [
          reservation('r1', 'spent', 1.5),
          reservation('r2', 'released', null),
          reservation('r3', 'held', null),
        ],
        caps: { dayUsd: 5, totalUsd: 40, globalDayUsd: 50 },
        wakeups: [wake('w1', 'owner', 'fired'), wake('w2', 'owner', 'pending')],
        goals: [
          {
            goalId: 'g1',
            itemId: 'b1',
            status: 'completed',
            attempts: [attempt(1, 'fail', 2), attempt(2, 'pass', 2)],
            evidence: [evidenceRow('e1', 'screenshot'), evidenceRow('e2', 'check_stdout')],
          },
        ],
      });
    const empty2 = () =>
      v2('v2-run2.jsonl', RUN2, {
        reservations: [],
        caps: { dayUsd: 0 },
        wakeups: [],
        goals: [],
      });

    it('prints the reservations, caps and wakeups the export carries', () => {
      const { code, out } = run(full1(), empty2());
      expect(code).toBe(0);
      expect(out).toMatch(/spend: reservations\s+3 \(held 1, spent 1, released 1\)\s+0 /);
      expect(out).toMatch(/spend: reservations spentUsd \(sum\)\s+1.5\s+0/);
      expect(out).toMatch(/spend: caps usd\/day, total, global\s+5, 40, 50\s+0, -, -/);
      expect(out).toMatch(/wakeups: total\s+2\s+0/);
      expect(out).toMatch(/wakeups: owner\s+2\s+0/);
      expect(out).toMatch(/wakeups: state fired\s+1\s+0/);
    });

    it('prints screenshot evidence, judge votes and check fail-then-pass per goal', () => {
      const { out } = run(full1(), empty2());
      expect(out).toMatch(/2 act: screenshot evidence rows\s+1\s+0/);
      expect(out).toMatch(/2 act: judge votes\s+4\s+0/);
      expect(out).toMatch(
        /3 retry: check fail then pass per goal attempt\s+1 \(g1:cookie-flags\)\s+0/,
      );
      expect(out).toMatch(/3 retry: goal attempts\s+2\s+0/);
    });

    it('says not in export for what v2 still cannot carry', () => {
      const { out } = run(full1(), empty2());
      expect(out).toMatch(/7 tell: llm usage rows per tick\s+not in export/);
      expect(out).toMatch(/8 undo: running image digests and \/api\/health\s+not in export/);
    });

    it('prints not in export for a field that is null, and for a version 1 document', () => {
      const nulls = v2('v2-null.jsonl', RUN1, { caps: null, goals: null });
      const { out } = run(nulls, RUN2);
      expect(out).toMatch(/spend: reservations\s+not in export/);
      expect(out).toMatch(/spend: caps usd\/day, total, global\s+not in export/);
      expect(out).toMatch(/2 act: screenshot evidence rows\s+not in export/);
      expect(out).toMatch(/3 retry: check fail then pass per goal attempt\s+not in export/);
    });

    it('counts a malformed v2 row without failing', () => {
      const doc = JSON.parse(readFileSync(full1(), 'utf8'));
      doc.reservations.push({ id: 7 });
      doc.goals.push('nope');
      const bad = tmp('v2-bad.jsonl', JSON.stringify(doc));
      const { code, out, err } = run(bad, empty2());
      expect(code).toBe(0);
      expect(out).toMatch(/malformed rows: reservations\s+1\s+0/);
      expect(out).toMatch(/malformed rows: goals\s+1\s+0/);
      expect(err).toMatch(/run1: reservations\[3\] is malformed/);
    });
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
