import { WarningOutlined } from '@ant-design/icons';
import type {
  EvalSuiteAlert,
  EvalSuiteSummary,
  EvalSuiteTrendRun,
} from '@ethosagent/web-contracts';
import { useQuery } from '@tanstack/react-query';
import { Empty, Select, Spin, Table, Tag, Typography } from 'antd';
import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useResolvedTokens } from '../../lib/skin-tokens';
import { rpc } from '../../rpc';
import { chartPalette } from '../renderers/chart-theme';
import { type ComparePicks, comparePicks } from './compare-picks';
import { ageText, ciText, pct, runTimeLabel, signedPts } from './format';
import { ImportPublicSuite } from './ImportPublicSuite';
import { RunPanel, RunSuiteButton, useRunState } from './RunSuite';
import { TasksSection } from './TasksSection';
import { buildTrendOption } from './trend-option';

// Lab → Eval → Suites (plan 02 Task G1, U25/U26): the suite list, the
// selected suite's trend with its CI band and config-change markers, the
// latest alert, and a Compare of two of its runs. Every number comes from the
// `evalSuite.*` RPCs, which serve the same views `ethos eval trend|compare`
// print, and is formatted the way the CLI formats it (./format).
//
// The detail header's `.eval-suite-actions` slot starts a run (./RunSuite,
// T9b); the run being watched sits below the header until it is dismissed.

// The chart is the module the fence renderers already lazy-load — same
// specifier, so one echarts chunk and one theme. `lazy()` at module scope.
const LazyEChartsBlock = lazy(() => import('../renderers/echarts-block'));

/** Runs the trend chart and the compare pickers cover. */
const TREND_RUNS = 30;

const SETTINGS_PATH = '/settings/automation/eval-suite';

function AlertTag({ alert }: { alert: EvalSuiteAlert }) {
  return (
    <Tag color={alert.severity === 'hard' ? 'error' : 'warning'} icon={<WarningOutlined />}>
      {alert.severity} {signedPts(alert.delta)} pts
    </Tag>
  );
}

function NoRunsYet() {
  return (
    <Empty
      image={Empty.PRESENTED_IMAGE_SIMPLE}
      description={
        <span>
          No scheduled eval runs yet. Turn on nightly, weekly or monthly runs in{' '}
          <Link to={SETTINGS_PATH}>Settings → Automation → Eval suite</Link>.
        </span>
      }
    />
  );
}

export function SuitesTab() {
  const listQuery = useQuery({
    queryKey: ['evalSuite', 'list'],
    queryFn: () => rpc.evalSuite.list(),
  });
  const [selected, setSelected] = useState<string | null>(null);
  // The web run being watched: the one started here, or the server's active run
  // (a tab opened mid-run). Held until dismissed, so its result outlives `active`.
  const [runId, setWatched] = useState<string | null>(null);
  const activeRunId = useRunState().data?.active?.runId ?? null;
  useEffect(() => {
    if (activeRunId !== null) setWatched((w) => w ?? activeRunId);
  }, [activeRunId]);
  const suites = listQuery.data?.suites ?? [];
  // Default selection: the first suite with a scheduled run, else the first suite.
  const current =
    selected ?? suites.find((s) => s.latest !== null)?.suiteId ?? suites[0]?.suiteId ?? null;

  if (listQuery.isLoading) {
    return (
      <div className="eval-suite-loading">
        <Spin />
      </div>
    );
  }
  if (listQuery.error) {
    return (
      <Typography.Text type="danger">
        Failed to load eval suites: {listQuery.error.message}
      </Typography.Text>
    );
  }

  return (
    <div className="eval-suites">
      {suites.length > 0 && suites.every((s) => s.latest === null) ? <NoRunsYet /> : null}
      <Table<EvalSuiteSummary>
        rowKey="suiteId"
        dataSource={suites}
        pagination={false}
        size="small"
        rowClassName={(s) => (s.suiteId === current ? 'eval-suite-row-selected' : '')}
        onRow={(s) => ({
          // Keyboard-selectable: focusable, Enter or Space picks the suite.
          tabIndex: 0,
          onClick: () => setSelected(s.suiteId),
          onKeyDown: (e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            e.preventDefault();
            setSelected(s.suiteId);
          },
        })}
        locale={{
          emptyText: (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description="No eval suites found (evals/suites or ~/.ethos/evals/suites)."
            />
          ),
        }}
        columns={[
          {
            title: 'Suite',
            key: 'suite',
            render: (_, s) => (
              <div>
                <span className="eval-suite-mono">{s.suiteId}</span>
                {s.loadError !== null ? (
                  <div className="eval-suite-dim">does not load: {s.loadError}</div>
                ) : !s.personalityInstalled ? (
                  <div className="eval-suite-dim">{s.personality} not installed</div>
                ) : null}
                <ImportPublicSuite suite={s} />
                {s.notes?.map((n) => (
                  <div key={n} className="eval-suite-dim">
                    {n}
                  </div>
                ))}
              </div>
            ),
          },
          {
            title: 'pass@1',
            key: 'pass1',
            render: (_, s) =>
              s.latest === null ? (
                <span className="eval-suite-dim">no runs</span>
              ) : (
                <div className="eval-suite-mono">
                  {pct(s.latest.pass1)}
                  <div className="eval-suite-dim">95% CI {ciText(s.latest.ci95)}</div>
                </div>
              ),
          },
          {
            title: 'Last scheduled run',
            key: 'age',
            render: (_, s) =>
              s.latest === null ? (
                <span className="eval-suite-dim">—</span>
              ) : (
                <span className="eval-suite-mono">
                  {s.latest.trigger} · {ageText(s.latest.ageMs)}
                </span>
              ),
          },
          {
            title: 'Alert',
            key: 'alert',
            render: (_, s) =>
              s.latest?.alert ? (
                <AlertTag alert={s.latest.alert} />
              ) : (
                <span className="eval-suite-dim">—</span>
              ),
          },
          {
            title: 'Flaky',
            key: 'flaky',
            align: 'right',
            render: (_, s) => <span className="eval-suite-mono">{s.taskCounts.flaky}</span>,
          },
          {
            title: 'Saturated',
            key: 'saturated',
            align: 'right',
            render: (_, s) => <span className="eval-suite-mono">{s.taskCounts.saturated}</span>,
          },
          {
            title: 'Retired',
            key: 'retired',
            align: 'right',
            render: (_, s) => <span className="eval-suite-mono">{s.taskCounts.retired}</span>,
          },
          {
            title: 'Tasks',
            key: 'tasks',
            render: (_, s) => (
              <span className="eval-suite-mono">
                {s.tasks.train} train · {s.tasks.heldout} held-out
              </span>
            ),
          },
        ]}
      />
      {current !== null ? (
        <SuiteDetail
          key={current}
          suiteId={current}
          runId={runId}
          onStarted={setWatched}
          onDismiss={() => setWatched(null)}
        />
      ) : null}
    </div>
  );
}

function SuiteDetail({
  suiteId,
  runId,
  onStarted,
  onDismiss,
}: {
  suiteId: string;
  runId: string | null;
  onStarted: (runId: string) => void;
  onDismiss: () => void;
}) {
  const trendQuery = useQuery({
    queryKey: ['evalSuite', 'trend', suiteId, TREND_RUNS],
    queryFn: () => rpc.evalSuite.trend({ suiteId, last: TREND_RUNS }),
  });
  const runs = trendQuery.data?.runs ?? [];
  const latestAlert = trendQuery.data?.latestAlert ?? null;

  return (
    <section className="eval-suite-detail">
      <header className="eval-suite-detail-header">
        <h3 className="eval-suite-mono">{suiteId}</h3>
        <span className="eval-suite-dim">
          {runs.length} valid run{runs.length === 1 ? '' : 's'}, newest {TREND_RUNS} at most
        </span>
        <div className="eval-suite-actions">
          <RunSuiteButton suiteId={suiteId} onStarted={onStarted} />
        </div>
      </header>
      {runId !== null ? <RunPanel key={runId} runId={runId} onDismiss={onDismiss} /> : null}
      {trendQuery.isLoading ? (
        <Spin />
      ) : trendQuery.error ? (
        <Typography.Text type="danger">
          Failed to load the trend: {trendQuery.error.message}
        </Typography.Text>
      ) : runs.length === 0 ? (
        <div className="eval-suite-dim">No valid runs for {suiteId} yet.</div>
      ) : (
        <>
          {latestAlert !== null ? <LatestAlert alert={latestAlert} /> : null}
          <TrendChart runs={runs} />
          <Compare runs={runs} />
        </>
      )}
      <TasksSection suiteId={suiteId} />
    </section>
  );
}

function LatestAlert({ alert }: { alert: EvalSuiteAlert }) {
  return (
    <div className="eval-suite-alert">
      <span className="eval-suite-label">Latest alert</span>
      <AlertTag alert={alert} />
      <span className="eval-suite-mono">
        95% CI [{signedPts(alert.ci95[0])}, {signedPts(alert.ci95[1])}] in {alert.runId} vs{' '}
        {alert.baselineRunId}
        {alert.changed.length > 0 ? ` · changed: ${alert.changed.join(', ')}` : ''}
      </span>
    </div>
  );
}

function TrendChart({ runs }: { runs: EvalSuiteTrendRun[] }) {
  const tokens = useResolvedTokens();
  const line = chartPalette(tokens)[0] ?? tokens.semantic.info;
  const marker = tokens.surface.textPrimary;
  // `source` is EChartsBlock's memo identity: stable for unchanged runs and colours.
  const { source, option } = useMemo(
    () => ({
      source: JSON.stringify({ runs, line, marker }),
      option: buildTrendOption(runs, { line, marker }),
    }),
    [runs, line, marker],
  );
  return (
    <div className="eval-suite-chart">
      <Suspense fallback={<div className="eval-suite-dim">Loading chart…</div>}>
        <LazyEChartsBlock source={source} option={option} />
      </Suspense>
      <div className="eval-suite-dim">
        Band (a bar for a single run): 95% CI. Times are UTC. ◆ marks a run whose configuration
        changed; hover it for the fields.
      </div>
    </div>
  );
}

function runOption(r: EvalSuiteTrendRun) {
  return {
    value: r.runId,
    label: `${runTimeLabel(r.startedAt)} · ${r.trigger} · ${r.runId}${r.pass1 === null ? '' : ` · ${pct(r.pass1)}`}`,
  };
}

function Compare({ runs }: { runs: EvalSuiteTrendRun[] }) {
  // Defaults: the newest run against the one before it. A refetch keeps the
  // picks while both runs are still listed (`comparePicks`).
  const [picks, setPicks] = useState<ComparePicks>(() => comparePicks(runs, {}));
  useEffect(() => {
    setPicks((current) => comparePicks(runs, current));
  }, [runs]);
  const { runA, runB } = picks;
  const setRunA = (id: string) => setPicks((p) => ({ ...p, runA: id }));
  const setRunB = (id: string) => setPicks((p) => ({ ...p, runB: id }));
  const ready = runA !== undefined && runB !== undefined && runA !== runB;
  const compareQuery = useQuery({
    queryKey: ['evalSuite', 'compare', runA, runB],
    queryFn: () => rpc.evalSuite.compare({ runA: runA ?? '', runB: runB ?? '' }),
    enabled: ready,
  });
  const options = runs.map(runOption);

  return (
    <div className="eval-suite-compare">
      <span className="eval-suite-label">Compare</span>
      <div className="eval-suite-compare-pickers">
        <Select
          aria-label="Baseline run"
          value={runA}
          onChange={setRunA}
          options={options}
          placeholder="Baseline run"
          popupMatchSelectWidth={false}
        />
        <span className="eval-suite-dim">→</span>
        <Select
          aria-label="Compared run"
          value={runB}
          onChange={setRunB}
          options={options}
          placeholder="Compared run"
          popupMatchSelectWidth={false}
        />
      </div>
      {!ready ? (
        <div className="eval-suite-dim">Pick two different runs.</div>
      ) : compareQuery.isLoading ? (
        <Spin size="small" />
      ) : compareQuery.error ? (
        <Typography.Text type="danger">
          Compare failed: {compareQuery.error.message}
        </Typography.Text>
      ) : compareQuery.data?.suites === null ? (
        <div className="eval-suite-dim">One of these runs is no longer in the eval store.</div>
      ) : compareQuery.data?.suites.length === 0 ? (
        <div className="eval-suite-dim">
          {runA} and {runB} share no suite.
        </div>
      ) : (
        (compareQuery.data?.suites ?? []).map((s) => (
          <div key={s.suiteId} className="eval-suite-compare-result eval-suite-mono">
            <div>
              {s.suiteId}: {pct(s.paired.before)} → {pct(s.paired.now)} on {s.paired.tasks} shared
              tasks
            </div>
            <div>
              Δ {signedPts(s.paired.delta)} pts [{signedPts(s.paired.ci95[0])},{' '}
              {signedPts(s.paired.ci95[1])}]
            </div>
            {s.changed.length > 0 ? <div>changed: {s.changed.join(', ')}</div> : null}
          </div>
        ))
      )}
    </div>
  );
}
