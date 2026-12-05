// plan 02 F5 (D20): `ethos eval suite list|run`, `ethos eval trend` and
// `ethos eval compare`, plus the Eval line `ethos status` and the weekly digest
// print (D16). Pinned by `__tests__/eval-suite-cli.test.ts`.
//
// U14: a CLI run is scored and recorded by `runEvalSuite` (trigger `cli`, so
// `analyzeRun` writes nothing for it, R17), then compared here against each
// suite's last valid weekly run with `previewRegression`, the same D11 rule as
// `analyzeRun` over a reader with no writer. It exits 1 on a would-be alert and
// writes no alert row, no task status, and delivers nothing.

import { type EthosConfig, ethosDir, resolveEvalSuite } from '@ethosagent/config';
import { EthosError } from '@ethosagent/types';
import {
  compareRuns,
  type EvalSuiteListing,
  type EvalSuiteProgress,
  evalsDbPath,
  listEvalSuites,
  previewRegression,
  type RegressionPreview,
  type RunComparison,
  type RunEvalSuiteDeps,
  type RunSpec,
  type RunSummary,
  renderRunMarkdown,
  runEvalSuite,
  SQLiteEvalStore,
} from '@ethosagent/wiring';
import { z } from 'zod';
import { buildVersionInfo } from '../version-info';
import { getStorage } from '../wiring';

type EvalRunRow = NonNullable<ReturnType<SQLiteEvalStore['run']>>;
type AlertRow = ReturnType<SQLiteEvalStore['alerts']>[number];

/** The `--sample` draw's seed: fixed, so two CLI runs with the same N draw the same tasks. */
export const CLI_SAMPLE_SEED = 'ethos-eval-cli-v1';

/** D19: the local default concurrency, capped by `evalSuite.maxConcurrency`. */
const LOCAL_CONCURRENCY = 4;
const DEFAULT_TREND_RUNS = 10;

/** The reads these commands make; `SQLiteEvalStore` satisfies it. Never a writer. */
export interface EvalCliReader {
  run: SQLiteEvalStore['run'];
  attempts: SQLiteEvalStore['attempts'];
  recentRuns: SQLiteEvalStore['recentRuns'];
  latestRun: SQLiteEvalStore['latestRun'];
  taskStatus: SQLiteEvalStore['taskStatus'];
  alerts: SQLiteEvalStore['alerts'];
  latestAlert: SQLiteEvalStore['latestAlert'];
  close(): void;
}

export interface EvalSuiteCliDeps {
  runEvalSuite(
    config: EthosConfig,
    spec: RunSpec,
    deps: RunEvalSuiteDeps & { ethosVersion: string },
  ): Promise<RunSummary>;
  /** `null` when `evals.db` does not exist yet: a read never creates it. */
  openReader(): Promise<EvalCliReader | null>;
  listSuites(): Promise<EvalSuiteListing[]>;
  ethosVersion(): string;
  /** stdout. */
  write(text: string): void;
  now(): number;
}

async function openDefaultReader(): Promise<EvalCliReader | null> {
  const path = evalsDbPath(ethosDir());
  // Opening SQLiteEvalStore creates the directory and the file; a read must not.
  if (!(await getStorage().exists(path))) return null;
  return new SQLiteEvalStore(path);
}

export const defaultEvalSuiteCliDeps: EvalSuiteCliDeps = {
  runEvalSuite: (config, spec, deps) => runEvalSuite(config, spec, deps),
  openReader: openDefaultReader,
  listSuites: listEvalSuites,
  ethosVersion: () => buildVersionInfo().version,
  write: (text) => {
    process.stdout.write(text);
  },
  now: Date.now,
};

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

function pct(x: number): string {
  return `${(x * 100).toFixed(1)}%`;
}

function ciText(ci: readonly [number, number]): string {
  return `${(ci[0] * 100).toFixed(1)}–${pct(ci[1])}`;
}

/** Points with a true minus sign, as the alert channel text writes them. */
function signedPts(x: number): string {
  return `${x < 0 ? '−' : '+'}${Math.abs(x * 100).toFixed(1)}`;
}

function ageText(ms: number): string {
  const min = Math.floor(Math.max(0, ms) / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function usage(cause: string, action: string): EthosError {
  return new EthosError({ code: 'INVALID_INPUT', cause, action });
}

// ---------------------------------------------------------------------------
// summary_json → headline score (zod, never `as`)
// ---------------------------------------------------------------------------

const HeadlineSchema = z.object({
  suiteId: z.string(),
  split: z.string(),
  status: z.string(),
  tasks: z.number(),
  pass1: z.number(),
  ci95: z.tuple([z.number(), z.number()]),
  flakyTasks: z.number().optional(),
});
const SummarySchema = z.object({ perSuite: z.array(z.unknown()) });

type Headline = z.infer<typeof HeadlineSchema>;

/** The suite's combined (`split: all`) score from a run's `summary_json`, else its first; null when unreadable. */
function headlineOf(row: EvalRunRow, suiteId: string): Headline | null {
  if (row.summaryJson === undefined) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(row.summaryJson);
  } catch {
    return null;
  }
  const summary = SummarySchema.safeParse(raw);
  if (!summary.success) return null;
  const own: Headline[] = [];
  for (const entry of summary.data.perSuite) {
    const parsed = HeadlineSchema.safeParse(entry);
    if (parsed.success && parsed.data.suiteId === suiteId) own.push(parsed.data);
  }
  return own.find((s) => s.split === 'all') ?? own[0] ?? null;
}

const AlertChangeSchema = z.object({ changed: z.array(z.string()) });

function changedOf(alert: AlertRow): string[] {
  try {
    const parsed = AlertChangeSchema.safeParse(JSON.parse(alert.changedJson));
    return parsed.success ? parsed.data.changed : [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// ethos eval suite run
// ---------------------------------------------------------------------------

const RUN_USAGE =
  'Usage: ethos eval suite run <suite…|all> [--split train|heldout|all] [--sample N] [--attempts K] [--budget USD] [--concurrency N] [--model ID] [--tier fast|deep] [--keep-homes] [--json] (all = evalSuite.suites; --keep-homes keeps train homes only)';

function positiveInt(flag: string, value: string | undefined, help = RUN_USAGE): number {
  const n = Number(value);
  if (value === undefined || !Number.isInteger(n) || n < 1) {
    throw usage(`${flag} must be a positive integer (got: ${value ?? 'nothing'})`, help);
  }
  return n;
}

/** D20 flags → a `RunSpec` with trigger `cli`. `--keep-homes` and `--json` are read by the caller. */
export function parseSuiteRunArgs(args: readonly string[], config: EthosConfig): RunSpec {
  const settings = resolveEvalSuite(config);
  const named: string[] = [];
  let split: RunSpec['split'] = 'all';
  let sample: number | undefined;
  let attempts = 1;
  let budgetUsd = settings.nightly.budgetUsd;
  let concurrency = Math.min(LOCAL_CONCURRENCY, settings.maxConcurrency);
  let modelOverride: string | undefined;
  let tierOverride: RunSpec['tierOverride'];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    const value = (): string | undefined => {
      i += 1;
      return args[i];
    };
    if (arg === '--json' || arg === '--keep-homes') continue;
    if (arg === '--split') {
      const v = value();
      if (v !== 'train' && v !== 'heldout' && v !== 'all') {
        throw usage(`--split must be train, heldout or all (got: ${v ?? 'nothing'})`, RUN_USAGE);
      }
      split = v;
    } else if (arg === '--sample') {
      sample = positiveInt('--sample', value());
    } else if (arg === '--attempts') {
      attempts = positiveInt('--attempts', value());
    } else if (arg === '--concurrency') {
      concurrency = positiveInt('--concurrency', value());
    } else if (arg === '--budget') {
      const v = value();
      const n = Number(v);
      if (v === undefined || !Number.isFinite(n) || n <= 0) {
        throw usage(
          `--budget must be a positive number of USD (got: ${v ?? 'nothing'})`,
          RUN_USAGE,
        );
      }
      budgetUsd = n;
    } else if (arg === '--model') {
      const v = value();
      if (v === undefined || v.length === 0 || v.startsWith('-')) {
        throw usage('--model requires a model id', RUN_USAGE);
      }
      modelOverride = v;
    } else if (arg === '--tier') {
      const v = value();
      if (v !== 'fast' && v !== 'deep') {
        throw usage(`--tier must be fast or deep (got: ${v ?? 'nothing'})`, RUN_USAGE);
      }
      tierOverride = v;
    } else if (arg.startsWith('-')) {
      throw usage(`Unknown option: ${arg}`, RUN_USAGE);
    } else {
      named.push(arg);
    }
  }
  if (named.length === 0) {
    throw usage('ethos eval suite run requires a suite id or all', RUN_USAGE);
  }
  // U19: `all` = the suites the scheduled runs cover (`evalSuite.suites`), never mixed with names.
  if (named.includes('all') && named.some((n) => n !== 'all')) {
    throw usage(
      `mixing all with named suites (${named.filter((n) => n !== 'all').join(', ')})`,
      `pass either all or suite names. ${RUN_USAGE}`,
    );
  }
  const suites = named.includes('all') ? settings.suites : [...new Set(named)];
  if (suites.length === 0) {
    throw usage('evalSuite.suites is empty, so "all" names no suite', 'Name the suites to run.');
  }
  return {
    suites,
    split,
    ...(sample !== undefined ? { sample: { perPersonality: sample, seed: CLI_SAMPLE_SEED } } : {}),
    attempts,
    budgetUsd,
    concurrency,
    ...(modelOverride !== undefined ? { modelOverride } : {}),
    ...(tierOverride !== undefined ? { tierOverride } : {}),
    trigger: 'cli',
  };
}

/** A paired diff as two lines: both pass rates over the shared tasks, then Δ with its 95% CI. */
function pairedLines(paired: RunComparison['paired']): [string, string] {
  const { before, now, tasks, delta, ci95 } = paired;
  return [
    `${pct(before)} → ${pct(now)} on ${tasks} shared tasks`,
    `  Δ ${signedPts(delta)} pts [${signedPts(ci95[0])}, ${signedPts(ci95[1])}]`,
  ];
}

/** U14 text: the comparison lines for one suite. */
function comparisonLines(p: RegressionPreview): string[] {
  if (p.paired === null) return [`${p.suiteId}: no weekly baseline yet`];
  const [rates, delta] = pairedLines(p.paired);
  const verdict = p.severity === null ? 'no regression' : `would alert (${p.severity})`;
  const lines = [`${p.suiteId}: vs weekly baseline: ${rates}`, `${delta}  → ${verdict}`];
  if (p.severity !== null && p.changed.length > 0) lines.push(`  changed: ${p.changed.join(', ')}`);
  return lines;
}

/** D20: 2 for a run whose numbers cannot be trusted (failed, invalid, or an invalid suite). */
function runIsInvalid(summary: RunSummary): boolean {
  return (
    summary.status === 'invalid' ||
    summary.status === 'failed' ||
    summary.perSuite.some((s) => s.status === 'invalid')
  );
}

async function suiteRun(
  args: readonly string[],
  config: EthosConfig,
  json: boolean,
  deps: EvalSuiteCliDeps,
): Promise<number> {
  const spec = parseSuiteRunArgs(args, config);
  const keepHomes = args.includes('--keep-homes');
  if (keepHomes && spec.split !== 'train') {
    // U17: the wiring disposes held-out homes regardless (runEvalSuiteWith's prepareHome).
    process.stderr.write(
      'Note: --keep-homes keeps train homes only; held-out homes are still deleted (D8).\n',
    );
  }
  if (!json) {
    process.stderr.write(
      `Running ${spec.suites.join(', ')} (split ${spec.split}, ${spec.attempts} attempt${spec.attempts === 1 ? '' : 's'}, budget $${spec.budgetUsd})\n`,
    );
    if (spec.sample) {
      process.stderr.write(
        `Sample: ${spec.sample.perPersonality} per personality, seed ${spec.sample.seed}\n`,
      );
    }
  }
  const onProgress = json
    ? undefined
    : (p: EvalSuiteProgress) => {
        process.stderr.write(`\r  ${p.completedAttempts}/${p.plannedAttempts} attempts`);
      };
  const summary = await deps.runEvalSuite(config, spec, {
    ethosVersion: deps.ethosVersion(),
    ...(keepHomes ? { keepHomes: true } : {}),
    ...(onProgress ? { onProgress } : {}),
  });
  if (onProgress) process.stderr.write('\n');

  const reader = await deps.openReader();
  let comparison: RegressionPreview[] = [];
  try {
    if (reader !== null) comparison = previewRegression(summary.runId, { store: reader });
  } finally {
    reader?.close();
  }
  const wouldAlert = comparison.some((p) => p.severity !== null);
  const exitCode = runIsInvalid(summary) ? 2 : wouldAlert ? 1 : 0;

  if (json) {
    deps.write(
      `${JSON.stringify({
        // U20: an invalid run's numbers cannot be trusted; a would-be alert is reported in `wouldAlert`.
        ok: exitCode !== 2,
        mode: 'suite-run',
        runId: summary.runId,
        status: summary.status,
        spentUsd: summary.spentUsd,
        infraErrorRate: summary.infraErrorRate,
        sampleSeed: spec.sample?.seed ?? null,
        perSuite: summary.perSuite,
        comparison,
        wouldAlert,
        exitCode,
      })}\n`,
    );
    return exitCode;
  }
  // A cli run never raises an alert row (R17), so the report's alert list is empty.
  const lines = [renderRunMarkdown(summary, [])];
  if (spec.sample) lines.push(`Sample seed: ${spec.sample.seed}\n`);
  const suites = [...new Set(summary.perSuite.map((s) => s.suiteId))];
  for (const suiteId of suites) {
    const p = comparison.find((c) => c.suiteId === suiteId);
    // previewRegression skips an invalid suite: its numbers are not compared.
    lines.push(
      p === undefined
        ? `${suiteId}: invalid, not compared\n`
        : `${comparisonLines(p).join('\n')}\n`,
    );
  }
  if (exitCode === 2) lines.push('The run is invalid (infra errors over 5% or low coverage).\n');
  deps.write(lines.join('\n'));
  return exitCode;
}

// ---------------------------------------------------------------------------
// ethos eval suite list
// ---------------------------------------------------------------------------

async function suiteList(
  args: readonly string[],
  json: boolean,
  deps: EvalSuiteCliDeps,
): Promise<number> {
  const extra = args.find((a) => a !== '--json');
  if (extra !== undefined) {
    throw usage(`Unknown argument: ${extra}`, 'Usage: ethos eval suite list [--json]');
  }
  const suites = await deps.listSuites();
  if (json) {
    deps.write(`${JSON.stringify({ ok: true, mode: 'suite-list', suites })}\n`);
    return 0;
  }
  if (suites.length === 0) {
    deps.write('No eval suites found (evals/suites or ~/.ethos/evals/suites).\n');
    return 0;
  }
  const rows = suites.map((s) => [
    s.suiteId,
    s.personality ?? '-',
    `${s.tasks.train} train · ${s.tasks.heldout} held-out`,
    s.loadError !== undefined
      ? `does not load: ${s.loadError}`
      : s.personalityInstalled
        ? 'installed'
        : 'not installed',
    s.source,
  ]);
  const header = ['SUITE', 'PERSONALITY', 'TASKS', 'PERSONALITY STATE', 'SOURCE'];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const line = (cells: string[]) =>
    cells
      .map((cell, i) => (i === cells.length - 1 ? cell : cell.padEnd(widths[i] ?? 0)))
      .join('  ');
  deps.write(`${[line(header), ...rows.map(line)].join('\n')}\n`);
  return 0;
}

// ---------------------------------------------------------------------------
// ethos eval trend
// ---------------------------------------------------------------------------

const TREND_USAGE = 'Usage: ethos eval trend <suite> [--last N] [--json]';

function alertJson(a: AlertRow) {
  return {
    alertId: a.alertId,
    runId: a.runId,
    baselineRunId: a.baselineRunId,
    severity: a.severity,
    delta: a.delta,
    ci95: [a.ciLow, a.ciHigh],
    changed: changedOf(a),
    createdAt: a.createdAt,
  };
}

async function trend(
  args: readonly string[],
  json: boolean,
  deps: EvalSuiteCliDeps,
): Promise<number> {
  let suiteId: string | undefined;
  let last = DEFAULT_TREND_RUNS;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (arg === '--json') continue;
    if (arg === '--last') {
      i += 1;
      last = positiveInt('--last', args[i], TREND_USAGE);
    } else if (arg.startsWith('-')) {
      throw usage(`Unknown option: ${arg}`, TREND_USAGE);
    } else if (suiteId === undefined) {
      suiteId = arg;
    } else {
      throw usage('ethos eval trend takes one suite id', TREND_USAGE);
    }
  }
  if (suiteId === undefined) throw usage('ethos eval trend requires a suite id', TREND_USAGE);

  const reader = await deps.openReader();
  let rows: EvalRunRow[] = [];
  let latestAlert: AlertRow | null = null;
  try {
    if (reader !== null) {
      rows = reader.recentRuns(suiteId, { status: 'valid', limit: last });
      latestAlert = reader.latestAlert(suiteId);
    }
  } finally {
    reader?.close();
  }
  const runs = rows.map((row) => {
    const h = headlineOf(row, suiteId);
    return {
      runId: row.runId,
      trigger: row.trigger,
      startedAt: row.startedAt,
      status: row.status,
      pass1: h?.pass1 ?? null,
      ci95: h?.ci95 ?? null,
      tasks: h?.tasks ?? null,
      flakyTasks: h?.flakyTasks ?? 0,
      fingerprintKey: row.suiteFingerprintKey ?? row.fingerprintKey,
    };
  });
  if (json) {
    deps.write(
      `${JSON.stringify({
        ok: true,
        mode: 'trend',
        suiteId,
        runs,
        latestAlert: latestAlert === null ? null : alertJson(latestAlert),
      })}\n`,
    );
    return 0;
  }
  if (runs.length === 0) {
    deps.write(`${suiteId}: no valid runs yet\n`);
    return 0;
  }
  const lines = [
    `${suiteId}: last ${runs.length} valid run${runs.length === 1 ? '' : 's'}, newest first`,
  ];
  runs.forEach((r, i) => {
    // D13: mark the run whose suite fingerprint differs from the run before it.
    const older = runs[i + 1];
    const marker =
      older !== undefined && older.fingerprintKey !== r.fingerprintKey ? '  * config changed' : '';
    lines.push(
      `  ${new Date(r.startedAt).toISOString().slice(0, 16).replace('T', ' ')}  ${r.runId}  ${r.trigger.padEnd(7)}  ` +
        `${r.pass1 === null ? '?' : pct(r.pass1)}  ${r.ci95 === null ? '' : `(95% CI ${ciText(r.ci95)})`}  ` +
        `flaky ${r.flakyTasks}  ${r.status}${marker}`,
    );
  });
  if (latestAlert !== null) {
    lines.push(
      `latest alert: ${latestAlert.severity} ${signedPts(latestAlert.delta)} pts in ${latestAlert.runId} vs ${latestAlert.baselineRunId}`,
    );
  }
  deps.write(`${lines.join('\n')}\n`);
  return 0;
}

// ---------------------------------------------------------------------------
// ethos eval compare
// ---------------------------------------------------------------------------

const COMPARE_USAGE = 'Usage: ethos eval compare <runA> <runB> [--json]';

async function compare(
  args: readonly string[],
  json: boolean,
  deps: EvalSuiteCliDeps,
): Promise<number> {
  const unknown = args.find((a) => a.startsWith('-') && a !== '--json');
  if (unknown !== undefined) throw usage(`Unknown option: ${unknown}`, COMPARE_USAGE);
  const ids = args.filter((a) => !a.startsWith('-'));
  const [runA, runB] = ids;
  if (runA === undefined || runB === undefined || ids.length !== 2) {
    throw usage('ethos eval compare takes two run ids', COMPARE_USAGE);
  }
  const reader = await deps.openReader();
  let suites: ReturnType<typeof compareRuns> = null;
  try {
    if (reader !== null) suites = compareRuns(runA, runB, { store: reader });
  } finally {
    reader?.close();
  }
  if (suites === null) {
    throw new EthosError({
      code: 'FILE_NOT_FOUND',
      cause: `No eval run "${runA}" or "${runB}" in the eval store`,
      action: 'Pass run ids from ethos eval trend <suite> or ethos eval suite run.',
    });
  }
  if (json) {
    deps.write(`${JSON.stringify({ ok: true, mode: 'compare', runA, runB, suites })}\n`);
    return 0;
  }
  if (suites.length === 0) {
    deps.write(`${runA} and ${runB} share no suite\n`);
    return 0;
  }
  const lines = [`${runB} vs ${runA}`];
  for (const s of suites) {
    const [rates, delta] = pairedLines(s.paired);
    lines.push(`${s.suiteId}: ${rates}`, delta);
    if (s.changed.length > 0) lines.push(`  changed: ${s.changed.join(', ')}`);
  }
  deps.write(`${lines.join('\n')}\n`);
  return 0;
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

/**
 * `args` starts at the eval subcommand: `suite list|run …`, `trend …` or
 * `compare …`. Returns the D20 exit code (0 ok, 1 would-be alert, 2 invalid
 * run). A usage or config error throws an `EthosError`; `runEval` exits 2.
 */
export async function runEvalSuiteCli(
  args: readonly string[],
  config: EthosConfig,
  opts: { json: boolean; deps?: Partial<EvalSuiteCliDeps> },
): Promise<number> {
  const deps: EvalSuiteCliDeps = { ...defaultEvalSuiteCliDeps, ...opts.deps };
  const [sub, ...rest] = args;
  if (sub === 'trend') return trend(rest, opts.json, deps);
  if (sub === 'compare') return compare(rest, opts.json, deps);
  if (sub === 'suite') {
    const [verb, ...tail] = rest;
    if (verb === 'list') return suiteList(tail, opts.json, deps);
    if (verb === 'run') return suiteRun(tail, config, opts.json, deps);
    throw usage(
      `ethos eval suite ${verb === undefined ? 'requires a subcommand' : `has no subcommand "${verb}"`}`,
      'Usage: ethos eval suite list [--json] | ethos eval suite run <suite…|all> [options] [--json]',
    );
  }
  throw usage(`Unknown eval command: ${sub ?? ''}`, 'Usage: ethos eval suite|trend|compare …');
}

// ---------------------------------------------------------------------------
// Eval line for `ethos status` and the weekly digest (D16)
// ---------------------------------------------------------------------------

export interface EvalStatusFacet {
  suiteId: string;
  runId: string;
  trigger: string;
  pass1: number;
  ci95: [number, number];
  startedAt: number;
  ageMs: number;
  /** The newest alert the suite's latest valid nightly or weekly run raised; null when none. */
  alert: {
    severity: string;
    delta: number;
    runId: string;
    baselineRunId: string;
  } | null;
}

/**
 * The newest valid run over `evalSuite.suites`, with its pass@1 and CI, and
 * the alert the latest valid scheduled run of that suite raised, if any.
 * `null` when no configured suite has a valid run (or `evals.db` is absent).
 */
export async function evalStatusFacet(
  config: EthosConfig,
  deps: Pick<EvalSuiteCliDeps, 'openReader' | 'now'> = defaultEvalSuiteCliDeps,
): Promise<EvalStatusFacet | null> {
  const reader = await deps.openReader();
  if (reader === null) return null;
  try {
    // U18: the headline is a scheduled run; ad hoc cli/api runs show only in `eval trend`.
    let best: { row: EvalRunRow; suiteId: string; h: Headline } | null = null;
    for (const suiteId of resolveEvalSuite(config).suites) {
      for (const trigger of ['nightly', 'weekly'] as const) {
        const row = reader.latestRun(suiteId, { status: 'valid', trigger });
        const h = row === null ? null : headlineOf(row, suiteId);
        if (row === null || h === null) continue;
        if (best === null || row.startedAt > best.row.startedAt) best = { row, suiteId, h };
      }
    }
    if (best === null) return null;
    const { row, suiteId, h } = best;
    const raised = reader
      .alerts(row.runId)
      .filter((a) => a.suiteId === suiteId)
      .at(-1);
    return {
      suiteId,
      runId: row.runId,
      trigger: row.trigger,
      pass1: h.pass1,
      ci95: h.ci95,
      startedAt: row.startedAt,
      ageMs: deps.now() - row.startedAt,
      alert:
        raised === undefined
          ? null
          : {
              severity: raised.severity,
              delta: raised.delta,
              runId: raised.runId,
              baselineRunId: raised.baselineRunId,
            },
    };
  } finally {
    reader.close();
  }
}

/** The text after the `eval` label: the facet, or `no runs yet`. */
export function formatEvalStatusLine(facet: EvalStatusFacet | null): string {
  if (facet === null) return 'no runs yet';
  const head =
    `${facet.suiteId} pass@1 ${pct(facet.pass1)} (95% CI ${ciText(facet.ci95)})` +
    ` · ${facet.trigger} ${ageText(facet.ageMs)}`;
  if (facet.alert === null) return head;
  return `${head} · ${facet.alert.severity} alert ${signedPts(facet.alert.delta)} pts vs ${facet.alert.baselineRunId}`;
}

/** D16 (4): the weekly digest's one-line Eval section. */
export function evalDigestSection(facet: EvalStatusFacet | null): string {
  return `## Eval\n\n${facet === null ? 'No eval runs yet.' : formatEvalStatusLine(facet)}\n`;
}
