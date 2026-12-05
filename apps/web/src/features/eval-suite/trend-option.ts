import type { EvalSuiteTrendRun } from '@ethosagent/web-contracts';
import { ciText, pct, runTimeLabel, signedPts } from './format';

// `evalSuite.trend` runs → echarts option. Pure, so the band and the markers
// are tested without mounting a chart (same split as `cards/metric-chart-option.ts`).
// Only the series types `features/renderers/echarts-block.tsx` registers are
// used — line (with a stacked area for the CI band) and scatter — so this adds
// no module to the echarts chunk. Colours come from the caller's resolved
// tokens; axes, text and tooltip chrome come from the block's theme.

export interface TrendColors {
  /** pass@1 line and its CI band. */
  line: string;
  /** Config-change markers. */
  marker: string;
}

/**
 * Oldest first, skipping runs whose stored score is unreadable: no point to
 * draw, so a config change on such a run gets no marker either (the CLI's
 * `ethos eval trend` still lists it).
 */
export function trendPoints(runs: readonly EvalSuiteTrendRun[]): EvalSuiteTrendRun[] {
  return runs.filter((r) => r.pass1 !== null && r.ci95 !== null).reverse();
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** The tooltip for one run: when, score with CI, flaky count, what changed, its alert. */
export function formatTrendTooltip(run: EvalSuiteTrendRun): string {
  const lines = [`${runTimeLabel(run.startedAt)} UTC · ${run.trigger} · ${run.runId}`];
  if (run.pass1 !== null && run.ci95 !== null) {
    lines.push(`pass@1 ${pct(run.pass1)} (95% CI ${ciText(run.ci95)})`);
  }
  if (run.flakyTasks > 0) lines.push(`flaky ${run.flakyTasks}`);
  if (run.changed.length > 0) lines.push(`changed: ${run.changed.join(', ')}`);
  if (run.alert !== null) {
    lines.push(
      `${run.alert.severity} alert ${signedPts(run.alert.delta)} pts vs ${run.alert.baselineRunId}`,
    );
  }
  return lines.map(escapeHtml).join('<br/>');
}

const toPts = (x: number) => x * 100;

/**
 * The 95% CI. Over two or more runs, a band: an invisible low edge, then the
 * CI width stacked on it and filled. A one-point band has no width to fill,
 * so one run gets an error bar instead: a vertical line from low to high.
 */
function ciSeries(
  points: readonly EvalSuiteTrendRun[],
  colors: TrendColors,
): Record<string, unknown>[] {
  const ci = (r: EvalSuiteTrendRun): [number, number] => r.ci95 ?? [0, 0];
  const only = points.length === 1 ? points[0] : undefined;
  if (only !== undefined) {
    const [lo, hi] = ci(only);
    return [
      {
        name: '95% CI',
        type: 'line',
        data: [
          [0, toPts(lo)],
          [0, toPts(hi)],
        ],
        symbol: 'none',
        silent: true,
        lineStyle: { color: colors.line, opacity: 0.4, width: 6 },
      },
    ];
  }
  return [
    {
      name: 'CI low',
      type: 'line',
      stack: 'ci',
      data: points.map((r) => toPts(ci(r)[0])),
      symbol: 'none',
      silent: true,
      lineStyle: { opacity: 0 },
    },
    {
      name: '95% CI',
      type: 'line',
      stack: 'ci',
      data: points.map((r) => toPts(ci(r)[1] - ci(r)[0])),
      symbol: 'none',
      silent: true,
      lineStyle: { opacity: 0 },
      areaStyle: { color: colors.line, opacity: 0.15 },
    },
  ];
}

export function buildTrendOption(
  runs: readonly EvalSuiteTrendRun[],
  colors: TrendColors,
): Record<string, unknown> {
  const points = trendPoints(runs);
  const markers = points.flatMap((r, i) =>
    r.changed.length > 0 && r.pass1 !== null ? [[i, toPts(r.pass1)]] : [],
  );
  return {
    grid: { left: 8, right: 16, top: 24, bottom: 8, containLabel: true },
    tooltip: {
      trigger: 'axis',
      formatter: (params: unknown) => {
        // The pass@1 param: with one run the CI error bar comes first and has two items.
        const list: unknown[] = Array.isArray(params) ? params : [params];
        const own = list.find(
          (p) => typeof p === 'object' && p !== null && Reflect.get(p, 'seriesName') === 'pass@1',
        );
        const index =
          typeof own === 'object' && own !== null ? Reflect.get(own, 'dataIndex') : null;
        const run = typeof index === 'number' ? points[index] : undefined;
        return run === undefined ? '' : formatTrendTooltip(run);
      },
    },
    xAxis: {
      type: 'category',
      name: 'UTC',
      data: points.map((r) => runTimeLabel(r.startedAt)),
    },
    yAxis: { type: 'value', min: 0, max: 100, axisLabel: { formatter: '{value}%' } },
    series: [
      ...ciSeries(points, colors),
      {
        name: 'pass@1',
        type: 'line',
        data: points.map((r) => toPts(r.pass1 ?? 0)),
        showSymbol: points.length <= 60,
        lineStyle: { color: colors.line },
        itemStyle: { color: colors.line },
      },
      {
        name: 'Config change',
        type: 'scatter',
        data: markers,
        symbol: 'diamond',
        symbolSize: 12,
        itemStyle: { color: colors.marker },
      },
    ],
  };
}
