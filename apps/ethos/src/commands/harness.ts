// `ethos harness init | climb | run | status | tree | show | diff | send | restore | metrics | gc` (plan 05 Tasks C5, D4, E5).
//
// A thin shell over `createHarness` (packages/wiring/src/harness.ts): argument parsing, tables and
// the `--json` documents. The gates (opt-in, built-ins refuse), the run lock, the redactor and the
// scratch eval output live in wiring; this file never touches `~/.ethos` itself, so the storage rule
// (`apps/ethos/src/__tests__/no-raw-fs.test.ts`) holds. Errors are `EthosError`s; the top-level
// handler in apps/ethos/src/index.ts renders them.

import { type EthosConfig, ethosDir, resolveEvolution } from '@ethosagent/config';
import { ConsoleLogger } from '@ethosagent/logger';
import { EthosError } from '@ethosagent/types';
import {
  createHarness,
  createPersonalityKindResolver,
  createVariantInbox,
  type Harness,
  withUsageMeter,
} from '@ethosagent/wiring';
import { createTwoFilesPatch } from 'diff';
import { splitJson, writeJson } from '../json-output';
import { createLLM, getStorage, wiringConfigFor } from '../wiring';

export interface HarnessIo {
  out(line: string): void;
}

const CONSOLE_IO: HarnessIo = { out: (line) => console.log(line) };

const USAGE = [
  'Usage: ethos harness <command> [--json]',
  '',
  '  init <personality>                     record the live personality as the archive root',
  '  climb <personality> --tasks <tasks.jsonl> --expected <expected.jsonl>',
  '        [--generations N] [--budget USD]  greedy hill-climb: propose, evaluate, keep the best',
  '  run <personality> --tasks <tasks.jsonl> --expected <expected.jsonl>',
  '        [--generations N] [--budget USD] [--seed S]  open-ended search: DGM parents, smoke stage, admission,',
  '        held-out at the end; never submits (use `send`)',
  '  status <personality>                   counts, live pointer and best score',
  '  tree <personality>                     lineage with status and train score',
  '  show <variant>                         one variant: op, lineage, files, score',
  '  diff <variant> [<other>]               changed files and a unified diff (default: its parent)',
  '  send <variant> [--tasks <tasks.jsonl> --expected <expected.jsonl>]',
  '        submit a held-out winner to the learning inbox (a human approves); the win must be from this suite;',
  '        without the flags, the suite files of the run that recorded the win are used',
  '  restore <personality> <variant>        submit an earlier root/admitted variant to the inbox as a restore',
  '  metrics <personality>                  best held-out series, cost per generation, rollback and admission rates',
  '  gc [--apply]                           remove variant blobs no archived variant names (dry run unless --apply)',
  '',
  'Opt in first: evolution.enabled: true and evolution.personalities: <id> in config.yaml.',
];

const VALUE_FLAGS = new Set(['--tasks', '--expected', '--generations', '--budget', '--seed']);

function invalid(cause: string): EthosError {
  return new EthosError({ code: 'INVALID_INPUT', cause, action: USAGE.join('\n') });
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i === -1) return undefined;
  const v = args[i + 1];
  if (v === undefined || v.startsWith('--')) throw invalid(`${flag} needs a value`);
  return v;
}

function positionals(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (VALUE_FLAGS.has(a)) i++;
    else if (!a.startsWith('--')) out.push(a);
  }
  return out;
}

/**
 * A numeric flag: absent is undefined; otherwise a plain decimal (`int`: digits only) of at least
 * `min`. `min: Number.MIN_VALUE` means "greater than zero" for a decimal.
 */
function parseNum(
  raw: string | undefined,
  flag: string,
  opts: { int: boolean; min: number },
): number | undefined {
  if (raw === undefined) return undefined;
  const shape = opts.int ? /^\d+$/ : /^\d+(\.\d+)?$/;
  const n = shape.test(raw) ? Number(raw) : Number.NaN;
  const ok = opts.int ? Number.isSafeInteger(n) : Number.isFinite(n);
  if (!ok || n < opts.min) {
    const what = !opts.int
      ? 'a positive number'
      : opts.min >= 1
        ? 'a positive integer'
        : 'a non-negative integer';
    throw invalid(`${flag} must be ${what}`);
  }
  return n;
}

const short = (id: string | null): string => (id === null ? '-' : id.slice(0, 10));
const fmt = (n: number | null): string => (n === null ? '-' : n.toFixed(3));

function table(rows: string[][]): string[] {
  const widths = rows[0]?.map((_, c) => Math.max(...rows.map((r) => (r[c] ?? '').length))) ?? [];
  return rows.map((r) =>
    r
      .map((cell, c) => cell.padEnd(widths[c] ?? 0))
      .join('  ')
      .trimEnd(),
  );
}

type RunSummary = Awaited<ReturnType<Harness['climb']>>;

const verdict = (h: RunSummary['contenders'][number]): string => {
  const why = [...h.reasons, ...h.notes];
  return `${short(h.variantId)} ${h.wins ? 'WIN' : 'no win'} ${fmt(h.candidateMean)} vs live ${fmt(h.liveMean)}${why.length ? ` (${why.join('; ')})` : ''}${h.hint ? `\n    ${h.hint}` : ''}`;
};

/** The text report of `climb` / `run`. */
function runLines(sub: 'climb' | 'run', s: RunSummary): string[] {
  const rows = [['gen', 'parent', 'child', 'outcome', 'alpha', 'note']];
  for (const g of s.generations) {
    rows.push([
      String(g.n),
      short(g.parentId),
      short(g.childId),
      g.outcome,
      fmt(g.alpha),
      g.reason ?? '',
    ]);
  }
  return [
    `harness ${sub}  ${s.personalityId}  epoch ${s.epoch}  seed ${s.seed}  ${s.trainTasks} train tasks  root ${short(s.rootId)} alpha ${fmt(s.rootAlpha)}`,
    ...(s.reanchored.length > 0
      ? [`re-anchored ${s.reanchored.length} variant(s) under the new context`]
      : []),
    ...table(rows),
    `best ${short(s.bestId)} alpha ${fmt(s.bestAlpha)}  stop: ${s.stopReason}  cost $${s.costUsd.toFixed(4)} (mutator $${s.mutatorCostUsd.toFixed(4)})`,
    ...(s.contenders.length > 0
      ? ['held-out:', ...s.contenders.map((h) => `  ${verdict(h)}`)]
      : ['held-out: not run']),
    sub === 'run'
      ? 'Nothing was written or submitted. Send a winner with `ethos harness send <variant> --tasks ... --expected ...`.'
      : 'Nothing was written to the live personality. Review with `ethos harness show <variant>`.',
  ];
}

function submitted(r: Awaited<ReturnType<Harness['send']>>): string[] {
  return [
    `submitted variant ${short(r.variantId)} as candidate ${r.candidateId} (${r.files.join(', ')})`,
    'Nothing was written to the live personality. A human approves it in the inbox:',
    `  ${r.approve}`,
  ];
}

/** The command body, with the harness and output injected. Returns the exit code. */
export async function runHarnessCommand(
  argv: readonly string[],
  harness: Harness,
  io: HarnessIo = CONSOLE_IO,
): Promise<number> {
  const { json, args } = splitJson(argv);
  const [sub, ...rest] = args;
  const pos = positionals(rest);
  const need = (what: string): string => {
    const v = pos[0];
    if (!v) throw invalid(`ethos harness ${sub} needs ${what}`);
    return v;
  };
  const emit = (doc: Record<string, unknown>, text: string[]): void => {
    if (json) writeJson({ ok: true, ...doc });
    else for (const line of text) io.out(line);
  };

  switch (sub) {
    case 'init': {
      const r = await harness.init(need('a personality id'));
      emit({ ...r }, [
        `${r.created ? 'recorded' : 'already recorded'} root ${short(r.rootId)} (epoch ${r.epoch}) for ${r.personalityId}`,
      ]);
      return 0;
    }
    case 'climb':
    case 'run': {
      const tasksPath = flagValue(rest, '--tasks');
      const expectedPath = flagValue(rest, '--expected');
      if (!tasksPath || !expectedPath) throw invalid(`${sub} needs --tasks and --expected`);
      const generations = parseNum(flagValue(rest, '--generations'), '--generations', {
        int: true,
        min: 1,
      });
      const budgetUsd = parseNum(flagValue(rest, '--budget'), '--budget', {
        int: false,
        min: Number.MIN_VALUE,
      });
      const seed =
        sub === 'run'
          ? parseNum(flagValue(rest, '--seed'), '--seed', { int: true, min: 0 })
          : undefined;
      const ac = new AbortController();
      const onSigint = (): void => ac.abort();
      process.once('SIGINT', onSigint);
      let s: RunSummary;
      try {
        s = await harness[sub](need('a personality id'), {
          tasksPath,
          expectedPath,
          ...(generations !== undefined ? { generations } : {}),
          ...(budgetUsd !== undefined ? { budgetUsd } : {}),
          ...(seed !== undefined ? { seed } : {}),
          signal: ac.signal,
        });
      } finally {
        process.off('SIGINT', onSigint);
      }
      emit({ ...s }, runLines(sub, s));
      // 1 = the run failed (an eval or engine error), 130 = interrupted; other stops are normal.
      return s.stopReason === 'error' ? 1 : s.stopReason === 'aborted' ? 130 : 0;
    }
    case 'status': {
      const s = await harness.status(need('a personality id'));
      emit({ ...s }, [
        `${s.personalityId}: ${s.variants} variants in ${s.epochs} epoch(s); live ${short(s.live)}`,
        `  ${
          Object.entries(s.counts)
            .map(([k, v]) => `${k} ${v}`)
            .join('  ') || 'empty'
        }`,
        `  best ${short(s.bestId)} alpha ${fmt(s.bestAlpha)}`,
      ]);
      return 0;
    }
    case 'tree': {
      const t = await harness.tree(need('a personality id'));
      const lines = t.nodes.map((n) => {
        const mark = n.live ? ' *live*' : '';
        const note = n.statusReason ? ` (${n.statusReason})` : '';
        const op = n.opKind ? ` ${n.opKind}` : '';
        return `${'  '.repeat(n.depth)}${short(n.id)} ${n.status}${note}${op} alpha ${fmt(n.alpha)}${mark}`;
      });
      emit(
        { ...t },
        lines.length > 0 ? lines : ['(empty: run `ethos harness init <personality>`)'],
      );
      return 0;
    }
    case 'show': {
      const r = await harness.show(need('a variant id'));
      const v = r.variant;
      emit({ ...r }, [
        `variant ${v.id}`,
        `  personality ${v.personalityId}  epoch ${v.epoch}  ${v.status}${v.statusReason ? ` (${v.statusReason})` : ''}  promotion ${v.promotionState}`,
        `  alpha ${fmt(r.alpha)}  parent ${short(v.parentId)}  lineage ${r.lineage.map(short).join(' > ')}`,
        `  op ${r.op ? `${r.op.kind}: ${r.op.rationale}` : '-'}`,
        `  files ${r.files.join(', ')}`,
      ]);
      return 0;
    }
    case 'diff': {
      const d = await harness.diff(need('a variant id'), pos[1]);
      const text = d.files.map((f) =>
        createTwoFilesPatch(
          `a/${f.path}`,
          `b/${f.path}`,
          f.before ?? '',
          f.after ?? '',
          short(d.a),
          short(d.b),
        ).trimEnd(),
      );
      emit({ ...d }, [
        `${short(d.a)} -> ${short(d.b)}: ${d.changed.join(', ') || 'no changes'}`,
        ...text,
      ]);
      return 0;
    }
    case 'send': {
      const tasksPath = flagValue(rest, '--tasks');
      const expectedPath = flagValue(rest, '--expected');
      if (!tasksPath !== !expectedPath) throw invalid('send needs --tasks and --expected together');
      const r = await harness.send(
        need('a variant id'),
        tasksPath && expectedPath ? { tasksPath, expectedPath } : undefined,
      );
      emit({ ...r }, submitted(r));
      return 0;
    }
    case 'restore': {
      const personalityId = need('a personality id');
      const variantId = pos[1];
      if (!variantId) throw invalid('ethos harness restore needs a variant id');
      const r = await harness.restore(personalityId, variantId);
      emit({ ...r }, submitted(r));
      return 0;
    }
    case 'metrics': {
      const m = await harness.metrics(need('a personality id'));
      const pct = (n: number | null): string => (n === null ? '-' : `${Math.round(n * 100)}%`);
      const best = m.bestHeldout.at(-1);
      const median = m.costPerGeneration.median;
      emit({ ...m }, [
        `best held-out ${best ? best.best.toFixed(3) : '-'} (live ${best?.live == null ? '-' : best.live.toFixed(3)}); target: non-decreasing across promotions`,
        `median cost per generation ${median === null ? '-' : `$${median.toFixed(4)}`} over ${m.costPerGeneration.points.length} generation(s); target: <= maxCostUsdPerGeneration`,
        `promotions: rolled back ${m.rollback.rolledBack} of ${m.rollback.promoted} promoted (${pct(m.rollback.rate)}); target <= 10%`,
        `admission ${m.admission.admitted} of ${m.admission.evaluated} (${pct(m.admission.rate)}); healthy 10-40%`,
        `dedupe ${m.dedupeRate === null ? 'not recorded' : pct(m.dedupeRate)}`,
        `held-out quota: ${m.quota.map((q) => `${q.suiteVersion.slice(0, 10)}: ${q.used}/${q.max}`).join('  ') || 'none used'}`,
        `wins ${m.winShare.wins}: better ${m.winShare.better}, novelty ${m.winShare.novelty}`,
      ]);
      return 0;
    }
    case 'gc': {
      const r = await harness.gc({ apply: rest.includes('--apply') });
      const n = `${r.removed.length} unreferenced blob${r.removed.length === 1 ? '' : 's'}`;
      emit({ ...r }, [
        `${r.applied ? 'removed' : 'would remove'} ${n}; kept ${r.kept} of ${r.present}${r.skippedRecent > 0 ? `; skipped ${r.skippedRecent} written in the last 10 minutes` : ''}`,
        ...(r.applied || r.removed.length === 0
          ? []
          : ['Run `ethos harness gc --apply` to delete them.']),
      ]);
      return 0;
    }
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      if (json) throw invalid('missing subcommand');
      for (const line of USAGE) io.out(line);
      return 0;
    default:
      throw invalid(`Unknown subcommand: ${sub}`);
  }
}

/** Composition: the registry, the metered mutator LLM and the harness; disposed in `finally`. */
export async function runHarness(args: string[], config: EthosConfig): Promise<void> {
  const settings = resolveEvolution(config);
  const dataDir = ethosDir();
  const storage = getStorage();
  const personalityKind = await createPersonalityKindResolver(storage, dataDir);
  const wiringConfig = await wiringConfigFor(config);

  await withUsageMeter({ dataDir }, async (usage) => {
    const harness = createHarness({
      settings,
      wiringConfig,
      storage,
      dataDir,
      workingDir: process.cwd(),
      log: new ConsoleLogger(),
      personalityKind,
      inbox: createVariantInbox({ storage, dataDir }),
      createLLM: async () => usage.meter(await createLLM(config), 'skill_evolver'),
    });
    try {
      const code = await runHarnessCommand(args, harness);
      if (code !== 0) process.exitCode = code;
    } finally {
      harness.close();
    }
  });
}
