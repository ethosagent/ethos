// Task 4.4: no reachable preview URL fails the milestone with `demo_unreachable`. Enforcers:
// `DemoRecorder.record` (the reachability probe through the mission's fetch) and `validateMilestone`
// (a failed recording is a finding, so the milestone does not pass).

import { describe, expect, it } from 'vitest';
import { reviewDemo } from '../act/demo';
import { validateMilestone } from '../act/milestone-validator';
import { DEMO_INPUT, demoRig, downFetch, fakePanel, notFoundFetch } from './demo-fixtures';
import { milestoneWorld, scopeOf } from './milestone-fixtures';

const CHECKS = [{ id: 'c1', text: 'welcome page' }];

describe('demo_unreachable', () => {
  it('no preview url: no turn runs', async () => {
    const { turn, recorder } = demoRig();
    const out = await recorder.record({ ...DEMO_INPUT, previewUrl: null });
    expect(out).toMatchObject({ ok: false, code: 'demo_unreachable' });
    expect(turn.inputs).toHaveLength(0);
  });

  it('a preview that does not answer, or answers 503, is unreachable', async () => {
    for (const fetch of [downFetch, notFoundFetch]) {
      const { turn, recorder } = demoRig({ fetch });
      expect(await recorder.record(DEMO_INPUT)).toMatchObject({
        ok: false,
        code: 'demo_unreachable',
      });
      expect(turn.inputs).toHaveLength(0);
    }
  });

  it('a 503 from the preview is unreachable', async () => {
    const { turn, recorder } = demoRig({ fetch: notFoundFetch });
    expect(await recorder.record(DEMO_INPUT)).toMatchObject({
      ok: false,
      code: 'demo_unreachable',
    });
    expect(turn.inputs).toHaveLength(0);
  });

  it('a redirect off the allowlist (the mission fetch refuses it) is unreachable', async () => {
    const refused = {
      fetch: (async () => {
        throw new Error('mission_fetch_not_allowed: redirect to evil.test');
      }) as typeof fetch,
    };
    const { turn, recorder } = demoRig({ fetch: refused });
    expect(await recorder.record(DEMO_INPUT)).toMatchObject({
      ok: false,
      code: 'demo_unreachable',
    });
    expect(turn.inputs).toHaveLength(0);
  });

  it('the recording failure fails validation with a demo_unreachable finding', async () => {
    const { recorder } = demoRig({ fetch: downFetch });
    const panel = fakePanel(() => ({ met: true, rationale: 'x', evidenceIds: [] }));
    const recording = await reviewDemo(
      { recorder, panel: panel.port },
      { ...DEMO_INPUT, checks: CHECKS },
    );
    const verdict = validateMilestone(
      scopeOf(0),
      { touched: ['src/a.ts'], passed: true, findings: [], summaryMd: 'did it', recording },
      CHECKS,
    );
    expect(verdict.passed).toBe(false);
    expect(verdict.findings).toEqual([
      { kind: 'demo', code: 'demo_unreachable', text: expect.stringContaining('demo_unreachable') },
    ]);
    expect(panel.calls).toHaveLength(0);
  });

  it('through the milestone gate: validation fails and the audit names demo_unreachable', async () => {
    const w = milestoneWorld('yolo');
    w.evidence.next = {
      touched: ['src/a.ts'],
      passed: true,
      findings: [],
      summaryMd: 'did it',
      recording: { ok: false, code: 'demo_unreachable', reason: 'no preview url' },
    };
    const started = await w.milestones.start(w.h.mission(), 'v0');
    if (!started.ok) throw new Error(started.code);
    const r = await w.milestones.validate(w.h.mission(), started.milestoneId);
    expect(r.outcome).toBe('retried');
    const failed = w.h.store.listEvents('m1').find((e) => e.kind === 'validator_failed');
    expect(failed?.payloadJson).toContain('demo_unreachable');
  });
});
