import type { EvalSuiteTrendRun } from '@ethosagent/web-contracts';
import { describe, expect, it } from 'vitest';
import { buildTrendOption, formatTrendTooltip, trendPoints } from '../trend-option';

// plan 02 G1: the Suites tab's trend chart, built as a pure option so the CI
// band and the config-change markers are checked without mounting echarts.

const run = (over: Partial<EvalSuiteTrendRun>): EvalSuiteTrendRun => ({
  runId: 'r',
  trigger: 'nightly',
  startedAt: Date.UTC(2026, 11, 1, 2, 0),
  status: 'completed',
  pass1: 0.8,
  ci95: [0.7, 0.9],
  tasks: 10,
  flakyTasks: 0,
  fingerprintKey: 'k',
  changed: [],
  alert: null,
  ...over,
});

// Newest first, as `evalSuite.trend` returns them.
const runs: EvalSuiteTrendRun[] = [
  run({ runId: 'n3', startedAt: Date.UTC(2026, 11, 3, 2), pass1: 0.6, ci95: [0.5, 0.7] }),
  run({
    runId: 'n2',
    startedAt: Date.UTC(2026, 11, 2, 2),
    pass1: 0.7,
    ci95: [0.6, 0.8],
    changed: ['model', 'provider'],
    alert: {
      alertId: 'n2--engineer',
      runId: 'n2',
      baselineRunId: 'w1',
      severity: 'hard',
      delta: -0.12,
      ci95: [-0.2, -0.05],
      changed: ['model'],
      createdAt: 1,
    },
  }),
  run({ runId: 'bad', startedAt: Date.UTC(2026, 11, 1, 12), pass1: null, ci95: null }),
  run({ runId: 'w1', trigger: 'weekly', startedAt: Date.UTC(2026, 11, 1, 2) }),
];

const colors = { line: '#4A9EFF', marker: '#E8E8E6' };

type Series = { name: string; type: string; stack?: string; data: unknown[] };

function series(option: Record<string, unknown>): Series[] {
  const s = option.series;
  if (!Array.isArray(s)) throw new Error('no series');
  return s.map((x) => {
    if (typeof x !== 'object' || x === null) throw new Error('bad series');
    return {
      name: String(Reflect.get(x, 'name')),
      type: String(Reflect.get(x, 'type')),
      stack: Reflect.get(x, 'stack'),
      data: Reflect.get(x, 'data'),
    };
  });
}

describe('trendPoints', () => {
  it('is oldest first and skips runs whose score is unreadable', () => {
    expect(trendPoints(runs).map((r) => r.runId)).toEqual(['w1', 'n2', 'n3']);
  });
});

describe('buildTrendOption', () => {
  const option = buildTrendOption(runs, colors);
  const byName = new Map(series(option).map((s) => [s.name, s]));

  it('draws pass@1 in points, oldest first', () => {
    expect(byName.get('pass@1')?.data).toEqual([80, 70, 60]);
  });

  it('draws the 95% CI as a stacked band: the low edge, then the width on top', () => {
    const low = byName.get('CI low');
    const band = byName.get('95% CI');
    expect(low?.stack).toBe('ci');
    expect(band?.stack).toBe('ci');
    expect(low?.data).toEqual([70, 60, 50]);
    const width = band?.data.map((v) => Math.round(Number(v) * 1e9) / 1e9);
    expect(width).toEqual([20, 20, 20]);
  });

  it('marks only the runs whose fingerprint changed, at their score', () => {
    expect(byName.get('Config change')?.type).toBe('scatter');
    expect(byName.get('Config change')?.data).toEqual([[1, 70]]);
  });

  it('labels the x axis with each run start (UTC, as the CLI prints it)', () => {
    const x = option.xAxis;
    expect(typeof x === 'object' && x !== null ? Reflect.get(x, 'data') : null).toEqual([
      '12-01 02:00',
      '12-02 02:00',
      '12-03 02:00',
    ]);
  });

  it('uses the colours it is given, never its own', () => {
    expect(JSON.stringify(option)).not.toMatch(/#(?!4A9EFF|E8E8E6)[0-9a-f]{6}/i);
  });
});

describe('formatTrendTooltip', () => {
  it('names the changed fields and the alert', () => {
    const text = formatTrendTooltip(trendPoints(runs)[1] ?? run({}));
    expect(text).toContain('n2');
    expect(text).toContain('pass@1 70.0% (95% CI 60.0–80.0%)');
    expect(text).toContain('changed: model, provider');
    expect(text).toContain('hard alert −12.0 pts vs w1');
  });

  it('escapes HTML in ids', () => {
    expect(formatTrendTooltip(run({ runId: '<b>x</b>' }))).toContain('&lt;b&gt;x&lt;/b&gt;');
  });
});

describe('buildTrendOption edge cases (G1a minor 3)', () => {
  it('no runs: every series is empty and the axis has no labels', () => {
    const option = buildTrendOption([], colors);
    for (const s of series(option)) expect(s.data).toEqual([]);
    const x = option.xAxis;
    expect(typeof x === 'object' && x !== null ? Reflect.get(x, 'data') : null).toEqual([]);
  });

  it('one run: the CI is drawn as an error bar from low to high at that run', () => {
    const option = buildTrendOption([run({ pass1: 0.8, ci95: [0.7, 0.9] })], colors);
    const byName = new Map(series(option).map((s) => [s.name, s]));
    expect(byName.get('pass@1')?.data).toEqual([80]);
    const bar = byName.get('95% CI');
    expect(bar?.type).toBe('line');
    expect(bar?.stack).toBeUndefined();
    expect(bar?.data.map((p) => (Array.isArray(p) ? p.map((v) => Math.round(v)) : p))).toEqual([
      [0, 70],
      [0, 90],
    ]);
    // A one-point stacked band has no width to fill, so it is not drawn.
    expect(byName.has('CI low')).toBe(false);
  });

  it('one run: the tooltip reads the pass@1 param, not the error bar listed first (G1b review)', () => {
    const option = buildTrendOption([run({ runId: 'only', pass1: 0.8, ci95: [0.7, 0.9] })], colors);
    const tooltip = option.tooltip;
    const formatter =
      typeof tooltip === 'object' && tooltip !== null ? Reflect.get(tooltip, 'formatter') : null;
    if (typeof formatter !== 'function') throw new Error('no tooltip formatter');
    const text = formatter([
      { seriesName: '95% CI', dataIndex: 1 },
      { seriesName: 'pass@1', dataIndex: 0 },
    ]);
    expect(text).toContain('only');
    expect(text).toContain('pass@1 80.0%');
  });

  it('a changed run with an unreadable score is skipped: no point, so no marker', () => {
    const option = buildTrendOption(
      [
        run({ runId: 'bad', startedAt: 3, pass1: null, ci95: null, changed: ['model'] }),
        run({ runId: 'ok', startedAt: 1 }),
      ],
      colors,
    );
    const byName = new Map(series(option).map((s) => [s.name, s]));
    expect(byName.get('pass@1')?.data).toEqual([80]);
    expect(byName.get('Config change')?.data).toEqual([]);
  });
});

describe('UTC labelling (G1a minor 6)', () => {
  it('names the x axis UTC and puts UTC on the tooltip time', () => {
    const x = buildTrendOption(runs, colors).xAxis;
    expect(typeof x === 'object' && x !== null ? Reflect.get(x, 'name') : null).toBe('UTC');
    expect(formatTrendTooltip(run({}))).toMatch(/^12-01 02:00 UTC · /);
  });
});
