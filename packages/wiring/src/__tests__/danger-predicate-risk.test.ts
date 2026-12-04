import type { BeforeToolCallPayload, PersonalityConfig } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createDangerPredicate } from '../danger-predicate';

function payload(toolName: string, args: unknown = {}): BeforeToolCallPayload {
  return { sessionId: 's', toolCallId: 'tc', toolName, args };
}

function person(approvalMode: 'manual' | 'smart' | 'off'): PersonalityConfig {
  return { id: 'p', name: 'P', safety: { approvalMode } };
}

describe('riskClassifiers seam', () => {
  const flagging = (reason: string) => async () => reason;
  const clean = async () => null;

  it('a classifier reason flags a tool that is in no name list', async () => {
    const pred = createDangerPredicate({ riskClassifiers: [flagging('looks risky')] });
    expect(await pred(payload('desktop_click', { x: 1, y: 1 }))).toBe('looks risky');
  });

  it('no classifier reason leaves the call unflagged', async () => {
    const pred = createDangerPredicate({ riskClassifiers: [clean] });
    expect(await pred(payload('desktop_click'))).toBeNull();
  });

  it('classifiers run after the hardline and name checks and are skipped when those flag', async () => {
    let calls = 0;
    const counting = async () => {
      calls += 1;
      return 'classifier';
    };
    const pred = createDangerPredicate({ alwaysAsk: ['named'], riskClassifiers: [counting] });
    expect(await pred(payload('terminal', { command: 'rm -rf /' }))).toMatch(
      /recursive force-delete/,
    );
    expect(await pred(payload('named'))).toBe('named requires explicit approval');
    expect(calls).toBe(0);
  });

  it('the first non-null classifier result wins and later classifiers do not run', async () => {
    let secondRan = false;
    const pred = createDangerPredicate({
      riskClassifiers: [
        clean,
        flagging('first'),
        async () => {
          secondRan = true;
          return 'second';
        },
      ],
    });
    expect(await pred(payload('desktop_click'))).toBe('first');
    expect(secondRan).toBe(false);
  });

  it('a classifier that throws fails closed with a reason, never null', async () => {
    const pred = createDangerPredicate({
      riskClassifiers: [
        async () => {
          throw new Error('ocr exploded');
        },
      ],
    });
    expect(await pred(payload('desktop_click'))).toBe('risk classifier failed: ocr exploded');
  });

  it('a throw from a non-Error value still produces a reason', async () => {
    const pred = createDangerPredicate({
      riskClassifiers: [() => Promise.reject('boom')],
    });
    expect(await pred(payload('desktop_click'))).toBe('risk classifier failed: boom');
  });

  it('off mode keeps its semantics: auto-approved only with allowAutoApproveDangerousTools', async () => {
    const opts = { getPersonality: () => person('off'), riskClassifiers: [flagging('risky')] };
    expect(await createDangerPredicate(opts)(payload('desktop_click'))).toBe('risky');
    expect(
      await createDangerPredicate({ ...opts, allowAutoApproveDangerousTools: true })(
        payload('desktop_click'),
      ),
    ).toBeNull();
  });

  it('smart mode hands the classifier reason to the smart approver', async () => {
    const seen: string[] = [];
    const pred = createDangerPredicate({
      getPersonality: () => person('smart'),
      riskClassifiers: [flagging('risky')],
      smartApprove: async (_p, reason) => {
        seen.push(reason);
        return { decision: 'deny', reason: 'no' };
      },
    });
    expect(await pred(payload('desktop_click'))).toBe('denied by reviewer: no');
    expect(seen).toEqual(['risky']);
  });
});

// Plan 08 Task 0.2: a cloud `sandbox` posture is not a host-local posture, so
// the local-posture shell list does not apply to it (the box is the boundary).
describe('a sandbox posture is not a local posture', () => {
  it('manual + sandbox leaves the local-posture shell tools unflagged', async () => {
    const pred = createDangerPredicate({
      getPersonality: () => person('manual'),
      getExecutionPosture: () => ({
        backend: 'sandbox',
        sandboxProvider: 'fake',
        networkMode: 'none',
        memoryMb: 2048,
        containerized: false,
        mounts: [],
        scratchPaths: [],
      }),
    });
    for (const tool of ['terminal', 'process_start', 'run_tests', 'lint']) {
      expect(await pred(payload(tool, { command: 'ls' }))).toBeNull();
    }
  });
});
