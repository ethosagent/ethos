import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { contract } from '../index';

// Plan 08-sandbox-providers Task 1.5.3: `goals.ask` input and the ask result union.

function schemaOf(procedure: unknown, field: 'inputSchema' | 'outputSchema'): z.ZodType {
  const def = (procedure as { '~orpc'?: Record<string, unknown> })['~orpc'];
  const schema = def?.[field];
  if (!(schema instanceof z.ZodType)) throw new Error(`contract has no ${field}`);
  return schema;
}

const input = schemaOf(contract.goals.ask, 'inputSchema');
const output = schemaOf(contract.goals.ask, 'outputSchema');

describe('goals.ask contract', () => {
  it('takes a goal id and a non-empty question', () => {
    expect(input.parse({ id: 'g1', question: 'where?' })).toEqual({ id: 'g1', question: 'where?' });
    expect(input.safeParse({ id: 'g1', question: '' }).success).toBe(false);
    expect(input.safeParse({ id: '', question: 'x' }).success).toBe(false);
  });

  it('returns ok with the qid, or a refusal reason (question-pending carries the qid)', () => {
    for (const v of [
      { ok: true, qid: 'q_1' },
      { ok: false, reason: 'goal-not-running' },
      { ok: false, reason: 'question-pending', qid: 'q_1' },
    ]) {
      expect(output.parse(v)).toEqual(v);
    }
    expect(output.safeParse({ ok: false, reason: 'other' }).success).toBe(false);
    expect(output.safeParse({ ok: true }).success).toBe(false);
    expect(output.safeParse({ ok: false, reason: 'question-pending' }).success).toBe(false);
  });
});
