// Task 4.4: the demo recording the mission reviews itself. Enforcers: `DemoRecorder.record`
// (toolset, audience, drain, evidence), `judgeRecordingChecks` (cross-family panel, evidence ids),
// `withDemoEmbed` (tell/demo-embed.ts, the report embed).

import { describe, expect, it } from 'vitest';
import { DEMO_TOOLSET, reviewDemo } from '../act/demo';
import { type RecordingCheck, recordingChecksOf } from '../act/milestone-validator';
import { withDemoEmbed } from '../tell/demo-embed';
import type { MissionReportTurnEvent } from '../tell/reporter';
import { DEMO_INPUT, demoRig, fakePanel } from './demo-fixtures';
import { reporterSetup } from './reporter-fixtures';

const CHECKS: RecordingCheck[] = [{ id: 'c1', text: 'the sign-up form shows a welcome page' }];

describe('demo turn', () => {
  it('runs with exactly the five browser tools, the owner audience, and is drained', async () => {
    const { turn, recorder } = demoRig();
    const out = await recorder.record(DEMO_INPUT);
    expect(out.ok).toBe(true);
    expect(turn.inputs).toHaveLength(1);
    const input = turn.inputs[0];
    expect([...(input?.toolset ?? [])].sort()).toEqual(
      [
        'browse_url',
        'browser_click',
        'browser_navigate',
        'browser_screenshot',
        'browser_type',
      ].sort(),
    );
    expect([...DEMO_TOOLSET]).toEqual([...(input?.toolset ?? [])]);
    expect(input?.roomAudience).toBe('private');
    expect(input?.personalityId).toBe('builder');
    expect(input?.sessionKey).toMatch(/^mission:m1:demo:/);
    expect(turn.state.drained).toBe(1);
  });

  it('a tool outside the five fails the demo', async () => {
    const { recorder } = demoRig({
      events: [
        { type: 'tool_start', toolName: 'bash' },
        { type: 'done', text: 'x' },
      ],
    });
    expect(await recorder.record(DEMO_INPUT)).toMatchObject({ ok: false, code: 'demo_failed' });
  });
});

describe('demo evidence', () => {
  it('stores each screenshot as screenshot evidence and the step log as worker_artifact', async () => {
    const { evidence, recorder } = demoRig();
    const out = await recorder.record(DEMO_INPUT);
    const shots = evidence.rows.filter((r) => r.kind === 'screenshot');
    const logs = evidence.rows.filter((r) => r.kind === 'worker_artifact');
    expect(shots).toHaveLength(2);
    expect(shots.map((s) => s.content)).toEqual(['AAAA', 'BBBB']);
    expect(shots.every((s) => s.producer === 'runner' && s.mime === 'image/jpeg')).toBe(true);
    expect(logs).toHaveLength(1);
    expect(logs[0]?.producer).toBe('worker');
    expect(out).toMatchObject({
      ok: true,
      screenshotIds: shots.map((s) => s.id),
      logId: logs[0]?.id,
    });
  });

  it('a newline in a page result cannot forge a line of the step log', async () => {
    const { evidence, recorder } = demoRig();
    await recorder.record(DEMO_INPUT);
    const log = evidence.rows.find((r) => r.kind === 'worker_artifact')?.content ?? '';
    const lines = log.split('\n');
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();
    expect(lines.some((l) => l.startsWith('FORGED'))).toBe(false);
  });
});

describe('demo review by the judge panel', () => {
  it('recording-backed checks are judged by the cross-family panel and carry evidenceIds', async () => {
    const { recorder } = demoRig();
    const panel = fakePanel((ids) => ({
      met: true,
      rationale: 'welcome page seen',
      evidenceIds: ids.slice(0, 1),
    }));
    const review = await reviewDemo(
      { recorder, panel: panel.port },
      { ...DEMO_INPUT, checks: CHECKS },
    );
    expect(panel.calls).toHaveLength(1);
    expect(panel.calls[0]?.checkId).toBe('c1');
    expect(review).toEqual({
      ok: true,
      verdicts: [
        { checkId: 'c1', met: true, rationale: 'welcome page seen', evidenceIds: ['ev1'] },
      ],
    });
  });

  it('a verdict citing evidence that does not exist is not met', async () => {
    const { recorder } = demoRig();
    const panel = fakePanel(() => ({ met: true, rationale: 'trust me', evidenceIds: ['nope'] }));
    const review = await reviewDemo(
      { recorder, panel: panel.port },
      { ...DEMO_INPUT, checks: CHECKS },
    );
    expect(review).toMatchObject({ ok: true, verdicts: [{ checkId: 'c1', met: false }] });
  });

  it('a panel of one family is not a cross-family judge: nothing is judged', async () => {
    const { recorder } = demoRig();
    const panel = fakePanel(
      () => ({ met: true, rationale: 'ok', evidenceIds: ['ev1'] }),
      ['anthropic'],
    );
    const review = await reviewDemo(
      { recorder, panel: panel.port },
      { ...DEMO_INPUT, checks: CHECKS },
    );
    expect(review).toMatchObject({ ok: false, code: 'demo_unjudged' });
    expect(panel.calls).toHaveLength(0);
  });

  it('reads recording-backed checks out of a locked spec', () => {
    const specJson = JSON.stringify({
      version: 'v1',
      premortem: {
        risks: [],
        checks: [
          { id: 'c1', text: 'looks right', backing: 'recording' },
          { id: 'c2', text: 'unit test passes' },
        ],
      },
    });
    expect(recordingChecksOf(specJson)).toEqual([{ id: 'c1', text: 'looks right' }]);
  });
});

describe('report embed', () => {
  it('the milestone announcement embeds the screenshots and links the evidence page', async () => {
    const s = await reporterSetup({ channel: 'local' });
    const base = {
      runTurn: (): AsyncIterable<MissionReportTurnEvent> =>
        (async function* () {
          yield { type: 'done', text: 'Milestone 1 shipped.' };
        })(),
    };
    const embedded = withDemoEmbed(base, {
      showings: (missionId) =>
        missionId === 'm1'
          ? [
              {
                milestoneId: 'ms1',
                shots: [
                  { evidenceId: 'ev1', url: 'https://ethos.test/e/ev1.jpg' },
                  { evidenceId: 'ev2', url: 'https://ethos.test/e/ev2.jpg' },
                ],
                evidenceUrl: 'https://ethos.test/missions/m1/evidence/ms1',
              },
            ]
          : [],
    });
    const out: MissionReportTurnEvent[] = [];
    for await (const e of embedded.runTurn({
      personalityId: 'builder',
      sessionKey: 'mission:m1:report:r1:a1',
      text: 'facts',
      roomAudience: 'private',
      abortSignal: new AbortController().signal,
    })) {
      out.push(e);
    }
    const text = out.find((e) => e.type === 'done')?.text ?? '';
    expect(text).toContain('Milestone 1 shipped.');
    expect(text).toContain('![step 1](https://ethos.test/e/ev1.jpg)');
    expect(text).toContain('![step 2](https://ethos.test/e/ev2.jpg)');
    expect(text).toContain('https://ethos.test/missions/m1/evidence/ms1');
    expect(s.row().id).toBe('m1');
  });

  it('a showing with an unsafe url is dropped, and another mission sees nothing', async () => {
    const base = {
      runTurn: (): AsyncIterable<MissionReportTurnEvent> =>
        (async function* () {
          yield { type: 'done', text: 'body' };
        })(),
    };
    const embedded = withDemoEmbed(base, {
      showings: () => [
        {
          milestoneId: 'ms1',
          shots: [{ evidenceId: 'ev1', url: 'javascript:alert(1)' }],
          evidenceUrl: 'https://ethos.test/e) [x](javascript:alert(1)',
        },
      ],
    });
    let text = '';
    for await (const e of embedded.runTurn({
      personalityId: 'p',
      sessionKey: 'mission:m1:report:r1:a1',
      text: '',
      roomAudience: 'private',
      abortSignal: new AbortController().signal,
    })) {
      if (e.type === 'done') text = e.text ?? '';
    }
    expect(text).toBe('body');
  });
});
