// The evidence pack a failure diagnosis reads (plan D1): read only, redacted, at most 8 KB. Enforcer:
// `buildEvidencePack` (act/diagnose-evidence.ts).

import { describe, expect, it } from 'vitest';
import {
  buildEvidencePack,
  clipBytes,
  type DiagnoseGoalEvent,
  EVIDENCE_MAX_BYTES,
} from '../act/diagnose-evidence';

const bytes = (s: string) => new TextEncoder().encode(s).length;

function reads(events: DiagnoseGoalEvent[], goal: Record<string, unknown> = { status: 'failed' }) {
  const calls: string[] = [];
  return {
    calls,
    reads: {
      goal: (id: string) => {
        calls.push(`goal:${id}`);
        return goal;
      },
      events: (id: string) => {
        calls.push(`events:${id}`);
        return events;
      },
    },
  };
}

const ev = (
  eventType: string,
  payload: Record<string, unknown>,
  createdAt = 1,
): DiagnoseGoalEvent => ({
  eventType,
  payload,
  createdAt,
});

describe('buildEvidencePack', () => {
  it('holds the pack to 8 KB however much the goal recorded', () => {
    const big = 'x'.repeat(5_000);
    const events = [
      ...Array.from({ length: 50 }, (_, i) => ev('turn_text', { text: `${big} ${i}` }, i)),
      ...Array.from({ length: 50 }, (_, i) =>
        ev('error', { error: big, code: 'execution_failed' }, 100 + i),
      ),
      ev('plan_ready', { summary: big }, 200),
    ];
    const pack = buildEvidencePack(reads(events).reads, 'g1');
    expect(bytes(pack.text)).toBeLessThanOrEqual(EVIDENCE_MAX_BYTES);
    expect(pack.signals).toHaveLength(50);
    expect(pack.window).toEqual({ from: 0, to: 200 });
  });

  it('redacts secrets with the built-in patterns and the mission patterns, in the text and the signals', () => {
    const key = `sk-ant-api03-${'A'.repeat(40)}`;
    const events = [
      ev('error', { error: `request failed with ${key}`, code: 'llm_error' }),
      ev('complete_rejected', { score: 0, gaps: ['token internal-secret-42 leaked'] }),
      ev('turn_text', { text: `using ${key}` }),
    ];
    const pack = buildEvidencePack(reads(events).reads, 'g1', ['internal-secret-\\d+']);
    expect(pack.text).not.toContain(key);
    expect(pack.text).not.toContain('internal-secret-42');
    expect(pack.signals.map((s) => s.text).join(' ')).not.toContain(key);
    expect(pack.signals[1]?.gaps?.[0]).toContain('[REDACTED:custom]');
  });

  it('keeps the newest failed tools and turn texts, the plan and one copy of a repeated review reason', () => {
    const events = [
      ev('plan_ready', { summary: '## Plan\n1. build' }),
      ...Array.from({ length: 25 }, (_, i) => ev('tool_end', { toolName: `t${i}`, ok: false })),
      ev('tool_end', { toolName: 'ok_tool', ok: true }),
      ...['a', 'b', 'c', 'd'].map((t) => ev('turn_text', { text: `said ${t}` })),
      ev('verify_done', { decision: 'review', reason: 'weak_spec' }),
      ev('review_requested', { reason: 'weak_spec' }),
    ];
    const pack = buildEvidencePack(reads(events).reads, 'g1');
    expect(pack.text).toContain('Failed tools: t5, ');
    expect(pack.text).not.toContain('t4,');
    expect(pack.text).not.toContain('ok_tool');
    expect(pack.text).not.toContain('said a');
    expect(pack.text).toContain('said d');
    expect(pack.text).toContain('Plan: ## Plan');
    expect(pack.signals.filter((s) => s.kind === 'review')).toHaveLength(1);
  });

  it('a goal that is not found is an empty pack, and reads nothing else', () => {
    const r = reads([ev('error', { error: 'x' })]);
    const pack = buildEvidencePack({ ...r.reads, goal: () => null }, 'gone');
    expect(pack).toMatchObject({ found: false, signals: [], restarted: false });
    expect(r.calls).toEqual([]);
  });

  it('marks a restart from the resume count or the shutdown error text', () => {
    expect(buildEvidencePack(reads([], { resumeCount: 1 }).reads, 'g').restarted).toBe(true);
    expect(
      buildEvidencePack(reads([], { errorText: 'Interrupted: the runtime shut down' }).reads, 'g')
        .restarted,
    ).toBe(true);
    expect(buildEvidencePack(reads([], { errorText: 'boom' }).reads, 'g').restarted).toBe(false);
  });

  it('clipBytes cuts on a code point', () => {
    expect(clipBytes('ééé', 3)).toBe('é');
    expect(clipBytes('abc', 10)).toBe('abc');
  });
});
