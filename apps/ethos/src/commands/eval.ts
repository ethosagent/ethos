import { randomUUID } from 'node:crypto';
import { accessSync, constants as fsConstants } from 'node:fs';
import { access, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseTasksJsonl } from '@ethosagent/batch-runner';
import { type EthosConfig, ethosDir } from '@ethosagent/config';
import {
  aggregateByCategory,
  type CheckerRunner,
  checkSplitLock,
  type EscalationRecord,
  EvalRunner,
  type LoadedBank,
  loadSuite,
  mergeSplitLock,
  parseEvalTaskDocument,
  parseExpectedJsonl,
  type RepairEvent,
  summarizeEscalations,
  summarizeRepairs,
  validateSuite,
} from '@ethosagent/eval-harness';
import { ConsoleLogger } from '@ethosagent/logger';
import { SQLiteObservabilityStore } from '@ethosagent/observability-sqlite';
import {
  type EvolveResult,
  loadEvolveConfig,
  SkillEvolver,
  skillEvolutionEvolveOptions,
} from '@ethosagent/skill-evolver';
import { EthosError, formatError, type ModelTierName, toEthosError } from '@ethosagent/types';
import {
  createValidityCheckerRunner,
  evalCaseEndRelease,
  FsStorage,
  learningSubmitPort,
  type UsageMeter,
  type ValidityChecker,
  type ValidityCheckerSandbox,
  withUsageMeter,
} from '@ethosagent/wiring';
import { sayFor, writeJson, writeJsonError } from '../json-output';
import { findEvalRepoRoot } from '../lib/eval-repo-root';
import { gateNonInteractiveLoop } from '../lib/non-interactive-approval';
import { releaseCommandRuntime } from '../lib/release-command-runtime';
import { createAgentLoop, createLLM, getStorage } from '../wiring';
import { parseDesktopEvalArgs, runDesktopEvalCommand } from './eval-desktop';
import { makeDesktopEvalRig } from './eval-desktop-rig';
import { runEvalDraft } from './eval-draft';
import { runEvalReport } from './eval-report';
import { type EvolveReplayOutcome, replayEvolvedCandidates } from './evolve';

/**
 * The `\r` progress bar for `EvalRunner.run`, or none under `--json` (it would corrupt the one
 * document on stdout). `finish()` ends the bar's line once the run is over.
 */
function progressBar(json: boolean): {
  onProgress: ((done: number, total: number) => void) | undefined;
  finish(): void;
} {
  if (json) return { onProgress: undefined, finish() {} };
  let lastLine = '';
  return {
    onProgress(done, total) {
      const line = `  ${done}/${total} (${Math.round((done / total) * 100)}%)`;
      process.stdout.write(`\r${line.padEnd(lastLine.length + 2)}`);
      lastLine = line;
    },
    finish() {
      if (lastLine) process.stdout.write('\n');
    },
  };
}

const c = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  bold: '\x1b[1m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
};

type Scorer = 'exact' | 'contains' | 'regex' | 'llm';

function isScorer(v: string): v is Scorer {
  return v === 'exact' || v === 'contains' || v === 'regex' || v === 'llm';
}

function parseArgs(args: string[]): {
  inputPath: string;
  expectedPath: string;
  outputPath: string;
  scorer: Scorer;
  concurrency: number;
  evolve: boolean;
  autoApprove: boolean;
} {
  let inputPath = '';
  let expectedPath = '';
  let outputPath = '';
  let scorer: Scorer = 'contains';
  let concurrency = 3;
  let evolve = false;
  let autoApprove = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (arg === '--expected' || arg === '-e') {
      expectedPath = args[++i] ?? '';
    } else if (arg === '--scorer' || arg === '-s') {
      const val = args[++i] ?? '';
      if (!isScorer(val))
        throw new EthosError({
          code: 'INVALID_INPUT',
          cause: `--scorer must be one of: exact, contains, regex, llm (got: ${val})`,
          action: 'Pass one of the four supported scorers.',
        });
      scorer = val;
    } else if (arg === '--output' || arg === '-o') {
      outputPath = args[++i] ?? '';
    } else if (arg === '--concurrency' || arg === '-c') {
      const n = Number(args[++i]);
      if (!Number.isInteger(n) || n < 1)
        throw new EthosError({
          code: 'INVALID_INPUT',
          cause: '--concurrency must be a positive integer',
          action: 'Pass a positive integer, e.g. --concurrency 4.',
        });
      concurrency = n;
    } else if (arg === '--evolve') {
      evolve = true;
    } else if (arg === '--auto-approve') {
      autoApprove = true;
    } else if (!arg.startsWith('-')) {
      inputPath = arg;
    }
  }

  if (!inputPath)
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: 'ethos eval run requires a tasks file',
      action:
        'Usage: ethos eval run <tasks.jsonl> --expected <expected.jsonl> [--scorer exact|contains|regex|llm] [--concurrency N] [--output out.jsonl] [--evolve [--auto-approve]] [--json]',
    });
  if (!expectedPath)
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: '--expected <expected.jsonl> is required',
      action:
        'Usage: ethos eval run <tasks.jsonl> --expected <expected.jsonl> [--scorer exact|contains|regex|llm] [--concurrency N] [--output out.jsonl] [--evolve [--auto-approve]] [--json]\nPass --expected pointing at a JSONL file with expected outputs.',
    });

  const base = inputPath.replace(/\.jsonl$/, '');
  if (!outputPath) outputPath = `${base}.eval.jsonl`;

  return { inputPath, expectedPath, outputPath, scorer, concurrency, evolve, autoApprove };
}

export async function runEval(subArgs: string[], config: EthosConfig): Promise<void> {
  const sub = subArgs[0] ?? '';
  const rest = subArgs.slice(1);
  const json = subArgs.includes('--json');

  if (sub === 'local') {
    await runEvalLocal(rest, config);
    return;
  }

  if (sub === 'suite') {
    await runEvalSuiteCommand(rest, json);
    return;
  }

  if (sub === 'validate') {
    let code: number;
    try {
      code = await runEvalValidate(rest, json);
    } catch (err) {
      exitValidateConfigError(err, json);
    }
    if (code !== 0) process.exit(code);
    return;
  }

  if (sub === 'draft') {
    await runEvalDraft(rest);
    return;
  }

  if (sub === 'report') {
    await runEvalReport(rest, { json });
    return;
  }

  if (sub === 'desktop') {
    await runEvalDesktop(rest, config);
    return;
  }

  if (sub !== 'run') {
    if (json) {
      writeJsonError(
        'INVALID_INPUT',
        'Usage: ethos eval run <tasks.jsonl> --expected <expected.jsonl> [options] [--json]\n       ethos eval local [--model <id>] [--dataset evals/local] [--json]\n       ethos eval desktop [--tasks evals/desktop/tasks] [--concurrency 2] [--json]',
      );
    }
    console.log(
      'Usage: ethos eval run <tasks.jsonl> --expected <expected.jsonl> [options] [--json]',
    );
    console.log(
      '       ethos eval local [--model <id>] [--dataset evals/local] [--tier deep] [--json]',
    );
    console.log('       ethos eval draft <personality> --from-session <id> [--json]');
    console.log('       ethos eval suite run <suite> [--json]');
    console.log('       ethos eval validate [<suite…|all>] [--write-lock] [--docker] [--json]');
    console.log(
      '       ethos eval desktop [--tasks evals/desktop/tasks] [--concurrency 2] [--json]',
    );
    console.log('');
    console.log('Options (run):');
    console.log('  --expected, -e   Path to expected outputs JSONL (required)');
    console.log('  --scorer, -s     Scorer: exact | contains | regex | llm  (default: contains)');
    console.log('  --concurrency -c Concurrent tasks (default: 3)');
    console.log('  --output, -o     Output path (default: <input>.eval.jsonl)');
    console.log('  --evolve         After scoring, run skill evolver on the output');
    console.log('  --auto-approve   With --evolve, promote pending skills automatically');
    console.log('');
    console.log('Options (local):');
    console.log('  --model, -m      Model id to score (default: configured model)');
    console.log('  --dataset, -d    Dataset directory (default: evals/local)');
    console.log('  --concurrency -c Concurrent tasks (default: 3)');
    console.log(
      '  --tier           Force every task onto one tier, e.g. deep (the always-deep arm)',
    );
    console.log('');
    console.log(
      'Options (desktop): needs Docker and the eval image (ethos desktop build-image --variant eval)',
    );
    console.log('  --tasks          Task directory (default: evals/desktop/tasks)');
    console.log('  --concurrency -c Concurrent containers (default: 2, about 2 GB RAM each)');
    console.log('  --image          Digest-pinned eval image ref (default: desktop.image)');
    console.log('  --personality    Personality whose toolset lists the desktop_* tools');
    console.log('  --only           Comma-separated task ids');
    return;
  }

  let opts: ReturnType<typeof parseArgs>;
  try {
    opts = parseArgs(rest);
  } catch (err) {
    if (json) throw err;
    console.error(`${c.red}${err instanceof Error ? err.message : String(err)}${c.reset}`);
    process.exit(1);
  }

  const { inputPath, expectedPath, outputPath, scorer, concurrency, evolve, autoApprove } = opts;

  let taskSrc: string;
  try {
    taskSrc = await readFile(inputPath, 'utf-8');
  } catch {
    if (json) writeJsonError('FILE_NOT_FOUND', `Cannot read tasks file: ${inputPath}`);
    console.error(`${c.red}Cannot read tasks file: ${inputPath}${c.reset}`);
    process.exit(1);
  }

  let expectedSrc: string;
  try {
    expectedSrc = await readFile(expectedPath, 'utf-8');
  } catch {
    if (json) writeJsonError('FILE_NOT_FOUND', `Cannot read expected file: ${expectedPath}`);
    console.error(`${c.red}Cannot read expected file: ${expectedPath}${c.reset}`);
    process.exit(1);
  }

  let tasks: ReturnType<typeof parseTasksJsonl>;
  try {
    tasks = parseTasksJsonl(taskSrc);
  } catch (err) {
    if (json) {
      writeJsonError(
        'EVAL_INVALID_LINE',
        `Invalid tasks file: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    console.error(
      `${c.red}Invalid tasks file: ${err instanceof Error ? err.message : String(err)}${c.reset}`,
    );
    process.exit(1);
  }

  let expectedMap: ReturnType<typeof parseExpectedJsonl>;
  try {
    expectedMap = parseExpectedJsonl(expectedSrc);
  } catch (err) {
    if (json) {
      writeJsonError(
        'EVAL_INVALID_LINE',
        `Invalid expected file: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    console.error(
      `${c.red}Invalid expected file: ${err instanceof Error ? err.message : String(err)}${c.reset}`,
    );
    process.exit(1);
  }

  if (tasks.length === 0) {
    if (json) {
      writeJson({ ok: true, tasks: 0, passed: 0, failed: 0, avgScore: 0, output: null });
      return;
    }
    console.log(`${c.yellow}No tasks found in ${inputPath}${c.reset}`);
    return;
  }

  const say = sayFor(json);
  say(
    `${c.bold}ethos eval${c.reset}  ${c.dim}${tasks.length} tasks · scorer: ${scorer} · concurrency ${concurrency}${c.reset}`,
  );
  say(`${c.dim}  expected   → ${expectedPath}${c.reset}`);
  say(`${c.dim}  output     → ${outputPath}${c.reset}\n`);

  const runtime = await createAgentLoop(config);
  gateNonInteractiveLoop(runtime, config, '`ethos eval` has no prompt to answer it');
  const runner = new EvalRunner(runtime.loop, {
    concurrency,
    outputPath,
    defaultScorer: scorer,
    storage: getStorage(),
    // Plan 08 Task 1.5: one workspace per run and case, destroyed eagerly at case end (retention
    // after its last exec is the fallback when a release is refused).
    runId: randomUUID(),
    onCaseEnd: evalCaseEndRelease(runtime.sandbox, new ConsoleLogger()),
  });

  const start = Date.now();
  const bar = progressBar(json);
  const stats = await runner
    .run(tasks, expectedMap, bar.onProgress)
    .finally(() => releaseCommandRuntime(runtime, { label: 'eval agent loop' }));

  bar.finish();

  const elapsed = ((Date.now() - start) / 1000).toFixed(1);
  if (json) {
    const evolved = evolve
      ? await runEvolveAfter(config, outputPath, autoApprove, tasks, expectedMap, true)
      : null;
    writeJson({
      ok: true,
      tasks: tasks.length,
      scorer,
      concurrency,
      passed: stats.passed,
      failed: stats.failed,
      avgScore: stats.avgScore,
      elapsedSeconds: Number(elapsed),
      output: outputPath,
      evolve: evolved,
    });
    // Failing tasks still exit 1; the document above says how many.
    if (stats.failed > 0) process.exit(1);
    return;
  }
  const passMark = `${c.green}${stats.passed} passed${c.reset}`;
  const failMark = stats.failed > 0 ? `  ${c.red}${stats.failed} failed${c.reset}` : '';
  const avgMark = `  ${c.dim}avg ${(stats.avgScore * 100).toFixed(0)}%${c.reset}`;

  console.log(`\n${c.bold}${passMark}${failMark}${avgMark}  ${c.dim}${elapsed}s${c.reset}`);
  console.log(`${c.dim}output → ${outputPath}${c.reset}`);

  if (evolve) await runEvolveAfter(config, outputPath, autoApprove, tasks, expectedMap);

  if (stats.failed > 0) process.exit(1);
}

/** `ethos eval desktop` (plan 08 Tasks 8.3, 8.5): the command core is ./eval-desktop, the container rig ./eval-desktop-rig. */
async function runEvalDesktop(args: string[], config: EthosConfig): Promise<void> {
  const options = parseDesktopEvalArgs(args);
  const { exitCode } = await runDesktopEvalCommand({
    options: { ...options, tasksDir: resolve(options.tasksDir) },
    storage: getStorage(),
    outputPath: join(ethosDir(), 'eval-desktop.metrics.jsonl'),
    makeRig: (o, readFixture) => makeDesktopEvalRig(o, config, readFixture),
    out: { say: sayFor(options.json), json: writeJson },
  });
  if (exitCode !== 0) process.exit(exitCode);
}

/**
 * `ethos eval --evolve` — path 7 (plan `trust-before-reach.md` Part 4). Drafts
 * are submitted to the learning inbox. This is the one evolve entry point with
 * AUTHORED expected values, so each draft's target cases are frozen from the
 * eval tasks it was drawn from (`caseFromEvalTask`, keeping their `match` kind).
 * `--auto-approve` replays synchronously (L-D9); it no longer renames files live.
 */
export async function runEvolveAfter(
  config: EthosConfig,
  evalOutputPath: string,
  autoApprove: boolean,
  tasks: ReturnType<typeof parseTasksJsonl>,
  expectedMap: ReturnType<typeof parseExpectedJsonl>,
  json = false,
): Promise<EvalEvolveSummary> {
  // The evolver's drafting calls have no loop to borrow a meter from
  // (background-usage-accounting §5.4, D33).
  return withUsageMeter({ dataDir: ethosDir() }, (usage) =>
    evolveAfter(config, evalOutputPath, autoApprove, tasks, expectedMap, usage, json),
  );
}

/** The `evolve` member of the `ethos eval run --evolve --json` document. */
export interface EvalEvolveSummary {
  rewritesSubmitted: string[];
  newSkillsSubmitted: string[];
  skipped: EvolveResult['skipped'];
  candidateIds: string[];
  replays: EvolveReplayOutcome[];
}

async function evolveAfter(
  config: EthosConfig,
  evalOutputPath: string,
  autoApprove: boolean,
  tasks: ReturnType<typeof parseTasksJsonl>,
  expectedMap: ReturnType<typeof parseExpectedJsonl>,
  usage: Pick<UsageMeter, 'meter'>,
  json: boolean,
): Promise<EvalEvolveSummary> {
  const say = sayFor(json);
  const dir = ethosDir();
  const skillsDir = join(dir, 'skills');
  const storage = getStorage();
  const evolveConfig = await loadEvolveConfig(join(dir, 'evolve-config.json'), storage);
  const llm = usage.meter(await createLLM(config), 'skill_evolver');
  const { createPersonalityRegistry } = await import('@ethosagent/personalities');
  const reg = await createPersonalityRegistry({ storage, userPersonalitiesDir: dir });
  await reg.loadFromDirectory(join(dir, 'personalities'));
  const personalityId = config.personality;
  const prompts = new Map(tasks.map((t) => [t.id, t.prompt]));

  say(`\n${c.bold}evolving skills${c.reset}  ${c.dim}model: ${llm.model}${c.reset}`);

  const { caseFromEvalTask, freezeCase } = await import('@ethosagent/learning-inbox');
  const evolver = new SkillEvolver({
    evalOutputPath,
    skillsDir,
    config: evolveConfig,
    llm,
    storage,
    learning: learningSubmitPort({ storage, dataDir: dir }),
    dataDir: dir,
    personalityId,
    // `scope`, `evolve_existing` and `model` from the personality the drafts belong to.
    ...skillEvolutionEvolveOptions(reg.get(personalityId)?.skill_evolution),
    targetCaseIds: async (summaries) => {
      const ids: string[] = [];
      for (const summary of summaries.slice(0, 3)) {
        const expected = expectedMap.get(summary.taskId);
        const prompt = prompts.get(summary.taskId);
        if (!expected || prompt === undefined) continue;
        const learningCase = caseFromEvalTask(
          personalityId,
          { id: summary.taskId, prompt, expected: expected.expected, match: expected.match },
          new Date().toISOString(),
        );
        if (!learningCase) continue;
        await freezeCase(storage, dir, learningCase);
        ids.push(learningCase.id);
      }
      return ids;
    },
  });
  const result = await evolver.evolve();

  say(
    `  rewrites: ${result.rewritesSubmitted.length}  new: ${result.newSkillsSubmitted.length}  skipped: ${result.skipped.length}`,
  );
  for (const f of result.rewritesSubmitted) say(`  ${c.green}rewrite${c.reset} ${f}`);
  for (const f of result.newSkillsSubmitted) say(`  ${c.green}new${c.reset}     ${f}`);
  for (const s of result.skipped)
    say(`  ${c.yellow}skip${c.reset}    ${s.kind} ${s.target} — ${s.reason}`);

  const replays =
    autoApprove && result.candidateIds.length > 0
      ? await replayEvolvedCandidates(config, reg, result.candidateIds, say)
      : [];
  if (replays.length === 0 && result.candidateIds.length > 0) {
    say(`  ${c.dim}review with: ethos learning list${c.reset}`);
  }
  return {
    rewritesSubmitted: result.rewritesSubmitted,
    newSkillsSubmitted: result.newSkillsSubmitted,
    skipped: result.skipped,
    candidateIds: result.candidateIds,
    replays,
  };
}

const ARCHIVED_EVAL_PERSONALITIES = new Set(['coach', 'operator']);

function personalityInstallPath(dataDir: string, personalityId: string): string {
  return join(dataDir, 'personalities', personalityId, 'SOUL.md');
}

/** D4 gate: refuse before loop/docker when archived personalities are missing (F5 runs the suite). */
export function gateEvalSuiteRun(suiteId: string, dataDir: string): void {
  if (!ARCHIVED_EVAL_PERSONALITIES.has(suiteId)) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: `eval suite run is not supported for suite "${suiteId}" in this release`,
      action: 'Pass coach or operator, or wait for ethos eval suite run <id> in the full runner.',
    });
  }
  const soulPath = personalityInstallPath(dataDir, suiteId);
  let installed = false;
  try {
    accessSync(soulPath, fsConstants.R_OK);
    installed = true;
  } catch {
    installed = false;
  }
  if (!installed) {
    throw new EthosError({
      code: 'PERSONALITY_NOT_FOUND',
      cause: `personality "${suiteId}" is not installed (it is retired as a built-in)`,
      action: `copy extensions/personalities/data/archived/${suiteId} to ~/.ethos/personalities/${suiteId}, or skip this suite`,
    });
  }
  throw new EthosError({
    code: 'INVALID_INPUT',
    cause: 'suite execution is not wired yet',
    action: 'Use ethos eval validate until suite run is implemented.',
  });
}

async function runEvalSuiteCommand(args: string[], json: boolean): Promise<void> {
  const sub = args[0] ?? '';
  const rest = args.slice(1).filter((a) => a !== '--json');
  if (sub !== 'run') {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: 'ethos eval suite requires a subcommand',
      action: 'Usage: ethos eval suite run <coach|operator> [--json]',
    });
  }
  const suiteId = rest[0] ?? '';
  if (suiteId.length === 0) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: 'ethos eval suite run requires a suite id',
      action: 'Usage: ethos eval suite run <coach|operator> [--json]',
    });
  }
  try {
    gateEvalSuiteRun(suiteId, ethosDir());
  } catch (err) {
    if (json) throw err;
    console.error(`${c.red}${err instanceof Error ? err.message : String(err)}${c.reset}`);
    process.exit(1);
  }
}

async function discoverSuiteTaskIds(repoRoot: string): Promise<string[]> {
  const suitesRoot = join(repoRoot, 'evals', 'suites');
  const ids: string[] = [];

  async function walk(dir: string): Promise<void> {
    try {
      await access(dir);
    } catch {
      return;
    }
    const entries = await readdir(dir, { withFileTypes: true });
    for (const ent of entries) {
      const p = join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(p);
      } else if (ent.name === 'task.yaml') {
        const content = await readFile(p, 'utf-8');
        const parsed = parseEvalTaskDocument(content);
        if (!parsed.success) {
          throw new EthosError({
            code: 'EVAL_INVALID_LINE',
            cause: `${p}: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
            action: 'Fix the task.yaml schema violations listed above.',
          });
        }
        ids.push(parsed.data.id);
      }
    }
  }

  await walk(suitesRoot);
  return ids;
}

function parseLockObject(lockRaw: unknown, lockPath: string): Record<string, string> {
  if (typeof lockRaw !== 'object' || lockRaw === null || Array.isArray(lockRaw)) {
    throw new EthosError({
      code: 'EVAL_INVALID_LINE',
      cause: `${lockPath} must be a JSON object`,
      action: 'Fix evals/splits.lock.json or regenerate with ethos eval validate --write-lock.',
    });
  }
  const lock: Record<string, string> = {};
  for (const [k, v] of Object.entries(lockRaw)) {
    if (typeof v !== 'string') {
      throw new EthosError({
        code: 'EVAL_INVALID_LINE',
        cause: `${lockPath} entry "${k}" must be a string`,
        action: 'Fix evals/splits.lock.json or regenerate with ethos eval validate --write-lock.',
      });
    }
    lock[k] = v;
  }
  return lock;
}

function parseValidateArgs(args: string[]): {
  writeLock: boolean;
  docker: boolean;
  suiteIds: string[];
} {
  let writeLock = false;
  let docker = false;
  const suiteIds: string[] = [];
  for (const arg of args) {
    if (arg === '--write-lock') {
      writeLock = true;
    } else if (arg === '--docker') {
      docker = true;
    } else if (arg.startsWith('-')) {
      throw new EthosError({
        code: 'INVALID_INPUT',
        cause: `Unknown option: ${arg}`,
        action: 'Usage: ethos eval validate [<suite…|all>] [--write-lock] [--docker] [--json]',
      });
    } else {
      suiteIds.push(arg);
    }
  }
  return { writeLock, docker, suiteIds };
}

async function listBuiltinSuiteIds(repoRoot: string, requested: string[]): Promise<string[]> {
  const suitesRoot = join(repoRoot, 'evals', 'suites');
  if (requested.length === 0 || requested.includes('all')) {
    try {
      const entries = await readdir(suitesRoot, { withFileTypes: true });
      return entries
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b));
    } catch {
      return [];
    }
  }
  return [...requested].sort((a, b) => a.localeCompare(b));
}

/** Merge missing ids, then refuse when the lock is still dirty (retired keys or wrong splits). */
export function prepareSplitLockWrite(
  taskIds: readonly string[],
  lock: Record<string, string>,
): Record<string, string> {
  const merged = mergeSplitLock(taskIds, lock);
  const errors = checkSplitLock(taskIds, merged);
  if (errors.length > 0) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: errors.join('\n'),
      action:
        'Fix splits.lock.json (remove retired ids, correct values to match splitOf) before --write-lock.',
    });
  }
  return merged;
}

/** D20 exit code 2 for `validate`: a config error (bad args, unreadable lock, no Docker) is not a bank failure. */
function exitValidateConfigError(err: unknown, json: boolean): never {
  const e = toEthosError(err);
  if (json) writeJsonError(e.code, e.cause, 2);
  process.stderr.write(`\n${formatError(e, { color: process.stderr.isTTY })}\n`);
  process.exit(2);
}

export interface EvalValidateDeps {
  /** Where the walk up to `evals/splits.lock.json` starts; default `process.cwd()`. */
  cwd?: string;
  /** The `--docker` checker sandbox; default a `DockerSandbox` probed with `docker info`. */
  sandbox?: ValidityCheckerSandbox;
  /** Replaces the runner-backed D4 gate (tests). */
  checker?: CheckerRunner;
}

/**
 * Scan suite task.yaml ids against evals/splits.lock.json; optional lock
 * refresh; with `--docker`, the D4 validity gate (fixture must FAIL,
 * fixture + solution must PASS). Returns the D20 exit code: 0 ok, 1 lint or
 * gate failures, 2 when the only failures are infra (the host, not the bank).
 * Config errors throw an `EthosError` (`runEval` exits 2 for them).
 */
export async function runEvalValidate(
  args: string[],
  json: boolean,
  deps: EvalValidateDeps = {},
): Promise<number> {
  const { writeLock, docker, suiteIds } = parseValidateArgs(args.filter((a) => a !== '--json'));

  let gate: ValidityChecker | undefined;
  if (docker && !writeLock) {
    gate = await createValidityCheckerRunner(deps.sandbox ? { sandbox: deps.sandbox } : {});
    if (!gate.sandbox.isAvailable()) {
      await gate.dispose();
      throw new EthosError({
        code: 'INVALID_INPUT',
        cause: 'Docker is not available',
        action: 'start Docker or omit --docker',
      });
    }
  }
  try {
    return await validateRepo({
      writeLock,
      suiteIds,
      json,
      cwd: deps.cwd ?? process.cwd(),
      checker: gate === undefined ? undefined : (deps.checker ?? gate.runner),
    });
  } finally {
    await gate?.dispose();
  }
}

async function validateRepo(opts: {
  writeLock: boolean;
  suiteIds: string[];
  json: boolean;
  cwd: string;
  /** Set with `--docker`: the D4 gate runs through it. */
  checker: CheckerRunner | undefined;
}): Promise<number> {
  const { writeLock, suiteIds, json, checker } = opts;
  const repoRoot = await findEvalRepoRoot(opts.cwd);
  const lockPath = join(repoRoot, 'evals', 'splits.lock.json');

  let lockSrc: string;
  try {
    lockSrc = await readFile(lockPath, 'utf-8');
  } catch {
    throw new EthosError({
      code: 'FILE_NOT_FOUND',
      cause: `Cannot read ${lockPath}`,
      action: 'Ensure evals/splits.lock.json exists in the repository.',
    });
  }

  let lockRaw: unknown;
  try {
    lockRaw = JSON.parse(lockSrc);
  } catch (err) {
    throw new EthosError({
      code: 'EVAL_INVALID_LINE',
      cause: `Invalid JSON in ${lockPath}: ${err instanceof Error ? err.message : String(err)}`,
      action: 'Fix evals/splits.lock.json or regenerate with ethos eval validate --write-lock.',
    });
  }
  const lock = parseLockObject(lockRaw, lockPath);
  const taskIds = await discoverSuiteTaskIds(repoRoot);

  if (writeLock) {
    const merged = prepareSplitLockWrite(taskIds, lock);
    await writeFile(lockPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf-8');
    if (json) {
      writeJson({
        ok: true,
        mode: 'validate',
        writeLock: true,
        tasks: taskIds.length,
        lockPath,
      });
      return 0;
    }
    console.log(`Updated ${lockPath} (${taskIds.length} suite task ids)`);
    return 0;
  }

  const splitErrors = checkSplitLock(taskIds, lock);

  const builtinSuiteIds = await listBuiltinSuiteIds(repoRoot, suiteIds);
  const suitesRoot = join(repoRoot, 'evals', 'suites');
  const storage = new FsStorage();
  const bank: LoadedBank = { suites: [], errors: [] };
  for (const suiteId of builtinSuiteIds) {
    const loaded = await loadSuite({ kind: 'dir', root: suitesRoot, storage }, suiteId, {
      split: 'all',
    });
    bank.suites.push(...loaded.suites);
    bank.errors.push(...loaded.errors);
  }

  const lint = await validateSuite(bank, {
    builtin: true,
    docker: checker !== undefined,
    ...(checker !== undefined ? { checker } : {}),
  });
  const errors = [...splitErrors, ...lint.errors];
  const summary = { tasks: taskIds.length, suites: builtinSuiteIds.length };
  const gateFields = lint.gate !== undefined ? { docker: true, gate: lint.gate } : {};
  if (errors.length > 0) {
    // The gate writes exactly one `infra` line per task that hit one, so when
    // those are all the errors the bank itself is sound: D20 exit 2.
    const infraTasks = (lint.gate ?? []).filter(
      (g) => g.fixture === 'infra' || g.solution === 'infra',
    ).length;
    const infraOnly = splitErrors.length === 0 && lint.errors.length === infraTasks;
    let action: string;
    if (infraOnly) {
      action =
        'The checker sandbox failed, not the bank: start Docker, publish the eval images and pin their digests in suite.yaml, then re-run with --docker.';
    } else if (splitErrors.length > 0 && lint.errors.length > 0) {
      action =
        'Fix evals/splits.lock.json (see split errors above) and fix task.yaml / suite.yaml under evals/suites/.';
    } else if (splitErrors.length > 0) {
      action =
        'Run ethos eval validate --write-lock to add missing ids, or remove retired lock entries.';
    } else {
      action =
        'Fix task.yaml, suite.yaml, and task directories under evals/suites/ per the cause lines above.';
    }
    if (json) {
      writeJson({
        ok: false,
        mode: 'validate',
        ...summary,
        errors,
        ...gateFields,
      });
    } else {
      const e = new EthosError({ code: 'INVALID_INPUT', cause: errors.join('\n'), action });
      process.stderr.write(`\n${formatError(e, { color: process.stderr.isTTY })}\n`);
    }
    return infraOnly ? 2 : 1;
  }

  if (json) {
    writeJson({
      ok: true,
      mode: 'validate',
      ...summary,
      ...gateFields,
    });
  } else if (lint.gate !== undefined) {
    const skipped = lint.gate.filter((g) => g.fixture === 'skipped').length;
    console.log(
      `Validity gate: ${lint.gate.length - skipped} tasks proved their checker (${skipped} not workspace-graded, skipped)`,
    );
  }
  return 0;
}

// ---------------------------------------------------------------------------
// ethos eval local — qualify a local model against the committed evals/local
// suite. Thin wrapper over EvalRunner: runs the suite, aggregates pass rates by
// category (category = the `<category>/<name>` id prefix), and reports the
// tool-call repair rate from §4's `tool.repair` observability events.
// ---------------------------------------------------------------------------

export interface LocalOpts {
  model?: string;
  dataset: string;
  concurrency: number;
  /** `--tier deep`: force every task onto one tier, the always-deep arm. */
  tier?: ModelTierName;
}

const TIERS: readonly ModelTierName[] = ['trivial', 'default', 'deep', 'dreaming'];

export function parseLocalArgs(args: string[]): LocalOpts {
  let model: string | undefined;
  let tier: ModelTierName | undefined;
  let dataset = 'evals/local';
  let concurrency = 3;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (arg === '--model' || arg === '-m') {
      model = args[++i] ?? '';
    } else if (arg === '--dataset' || arg === '-d') {
      dataset = args[++i] ?? dataset;
    } else if (arg === '--concurrency' || arg === '-c') {
      const n = Number(args[++i]);
      if (!Number.isInteger(n) || n < 1)
        throw new EthosError({
          code: 'INVALID_INPUT',
          cause: '--concurrency must be a positive integer',
          action: 'Pass a positive integer, e.g. --concurrency 4.',
        });
      concurrency = n;
    } else if (arg === '--tier') {
      const raw = args[++i];
      const value = TIERS.find((t) => t === raw);
      if (!value)
        throw new EthosError({
          code: 'INVALID_INPUT',
          cause: `--tier must be one of ${TIERS.join(', ')}`,
          action: 'Pass --tier deep to run every task on the deep model.',
        });
      tier = value;
    }
  }

  return { model, dataset, concurrency, ...(tier ? { tier } : {}) };
}

/**
 * Read the assistant rows the runner wrote: per-task scores for the category
 * report, and score / escalations / summed cost for the escalation report.
 */
export function parseScoredRecords(src: string): {
  results: Array<{ id: string; score: number }>;
  escalationRecords: EscalationRecord[];
} {
  const results: Array<{ id: string; score: number }> = [];
  const escalationRecords: EscalationRecord[] = [];
  for (const line of src.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const rec: unknown = JSON.parse(trimmed);
    if (typeof rec !== 'object' || rec === null) continue;
    if (!('role' in rec) || rec.role !== 'assistant') continue;
    if (!('task_id' in rec) || typeof rec.task_id !== 'string') continue;
    const score = 'score' in rec && typeof rec.score === 'number' ? rec.score : 0;
    const escalations =
      'escalations' in rec && typeof rec.escalations === 'number' ? rec.escalations : 0;
    const usage = 'usage' in rec ? rec.usage : null;
    const costUsd =
      typeof usage === 'object' &&
      usage !== null &&
      'estimated_cost_usd' in usage &&
      typeof usage.estimated_cost_usd === 'number'
        ? usage.estimated_cost_usd
        : 0;
    results.push({ id: rec.task_id, score });
    escalationRecords.push({ escalations, score, costUsd });
  }
  return { results, escalationRecords };
}

/** Read the run's `tool.repair` events from the observability store. Degrades
 *  to an empty list (repair rate unavailable) if the store can't be opened. */
function readRepairEvents(since: number): { events: RepairEvent[]; available: boolean } {
  try {
    const store = new SQLiteObservabilityStore(join(ethosDir(), 'observability.db'));
    const events = store.getEvents({ category: 'tool.repair', since, limit: 1000 });
    return { events, available: true };
  } catch {
    return { events: [], available: false };
  }
}

const pct = (rate: number | null): string => (rate === null ? 'n/a' : `${Math.round(rate * 100)}%`);

function printEscalation(s: ReturnType<typeof summarizeEscalations>, tier?: ModelTierName): void {
  console.log(
    `\n${c.bold}Tier escalation${c.reset} ${c.dim}(think_deeper${tier ? ` · all tasks forced to ${tier}` : ''})${c.reset}`,
  );
  console.log(
    `  escalated ${s.escalatedTasks}/${s.tasks} tasks (${pct(s.escalationRate)})  ${c.dim}·${c.reset}  ${s.escalations} escalations`,
  );
  console.log(
    `  pass rate: escalated ${pct(s.passRateEscalated)}  ${c.dim}·${c.reset}  not escalated ${pct(s.passRateNot)}`,
  );
  console.log(
    `  cost per passing task: ${s.costPerPassUsd === null ? 'n/a' : `$${s.costPerPassUsd.toFixed(4)}`}`,
  );
  console.log(
    `  ${c.dim}compare arms: run once as is and once with --tier deep, then diff passed and costPerPassUsd${c.reset}`,
  );
}

export async function runEvalLocal(args: string[], config: EthosConfig): Promise<void> {
  const json = args.includes('--json');
  const say = sayFor(json);
  let opts: LocalOpts;
  try {
    opts = parseLocalArgs(args);
  } catch (err) {
    if (json) throw err;
    console.error(`${c.red}${err instanceof Error ? err.message : String(err)}${c.reset}`);
    process.exit(1);
  }

  const tasksPath = join(opts.dataset, 'tasks.jsonl');
  const expectedPath = join(opts.dataset, 'expected.jsonl');

  let tasks: ReturnType<typeof parseTasksJsonl>;
  let expectedMap: ReturnType<typeof parseExpectedJsonl>;
  try {
    tasks = parseTasksJsonl(await readFile(tasksPath, 'utf-8'));
    expectedMap = parseExpectedJsonl(await readFile(expectedPath, 'utf-8'));
  } catch (err) {
    if (json) {
      writeJsonError(
        'FILE_NOT_FOUND',
        `Cannot load dataset from ${opts.dataset}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    console.error(
      `${c.red}Cannot load dataset from ${opts.dataset}: ${err instanceof Error ? err.message : String(err)}${c.reset}`,
    );
    process.exit(1);
  }

  if (tasks.length === 0) {
    if (json) {
      writeJson({ ok: true, mode: 'local', tasks: 0, dataset: opts.dataset, output: null });
      return;
    }
    console.log(`${c.yellow}No tasks found in ${tasksPath}${c.reset}`);
    return;
  }

  const effectiveConfig = opts.model ? { ...config, model: opts.model } : config;
  const outputPath = join(ethosDir(), 'eval-local.eval.jsonl');

  say(
    `${c.bold}ethos eval local${c.reset}  ${c.dim}${tasks.length} tasks · model: ${effectiveConfig.model} · concurrency ${opts.concurrency}${c.reset}`,
  );
  say(`${c.dim}  dataset → ${opts.dataset}${c.reset}\n`);

  const localRuntime = await createAgentLoop(effectiveConfig);
  gateNonInteractiveLoop(
    localRuntime,
    effectiveConfig,
    '`ethos eval local` has no prompt to answer it',
  );
  const runner = new EvalRunner(localRuntime.loop, {
    concurrency: opts.concurrency,
    outputPath,
    defaultScorer: 'contains',
    storage: getStorage(),
    ...(opts.tier ? { tierOverride: opts.tier } : {}),
    runId: randomUUID(),
    onCaseEnd: evalCaseEndRelease(localRuntime.sandbox, new ConsoleLogger()),
  });

  const runStart = Date.now();
  const bar = progressBar(json);
  const stats = await runner
    .run(tasks, expectedMap, bar.onProgress)
    .finally(() => releaseCommandRuntime(localRuntime, { label: 'eval agent loop' }));
  bar.finish();

  // Per-task scores come from the assistant records the runner wrote.
  let results: Array<{ id: string; score: number }> = [];
  let escalationRecords: EscalationRecord[] = [];
  try {
    ({ results, escalationRecords } = parseScoredRecords(await readFile(outputPath, 'utf-8')));
  } catch {
    // Fall back to no per-category detail; overall stats still print below.
  }

  const categories = aggregateByCategory(results);
  const { events, available } = readRepairEvents(runStart);
  const repair = summarizeRepairs(events);
  const escalation = summarizeEscalations(escalationRecords);

  if (json) {
    writeJson({
      ok: true,
      mode: 'local',
      tasks: tasks.length,
      model: effectiveConfig.model,
      dataset: opts.dataset,
      categories,
      passed: stats.passed,
      failed: stats.failed,
      avgScore: stats.avgScore,
      repair: {
        available,
        repaired: repair.repaired,
        failed: repair.failed,
        repairSuccessRate: repair.repairSuccessRate,
        executeWithEmptyArgs: repair.executeWithEmptyArgs,
      },
      escalation: { tier: opts.tier ?? null, ...escalation },
      output: outputPath,
    });
    return;
  }

  console.log(`\n${c.bold}Pass rates by category${c.reset}`);
  for (const cat of categories) {
    const pct = Math.round(cat.passRate * 100);
    const colour = cat.passRate >= 1 ? c.green : cat.passRate > 0 ? c.yellow : c.red;
    console.log(
      `  ${cat.category.padEnd(22)} ${colour}${pct}%${c.reset} ${c.dim}(${cat.passed}/${cat.total})${c.reset}`,
    );
  }

  const overallPct = Math.round((stats.avgScore || 0) * 100);
  console.log(
    `\n${c.bold}Overall${c.reset}  ${c.green}${stats.passed} passed${c.reset}` +
      `${stats.failed > 0 ? `  ${c.red}${stats.failed} failed${c.reset}` : ''}` +
      `  ${c.dim}avg ${overallPct}%${c.reset}`,
  );

  console.log(
    `\n${c.bold}Tool-call repair${c.reset} ${c.dim}(this run's tool.repair events)${c.reset}`,
  );
  if (available) {
    const successPct = Math.round(repair.repairSuccessRate * 100);
    console.log(
      `  repaired ${repair.repaired}  ${c.dim}·${c.reset}  failed ${repair.failed}  ${c.dim}·${c.reset}  repair success ${successPct}%`,
    );
  } else {
    console.log(`  ${c.yellow}unavailable — observability store not reachable${c.reset}`);
  }

  printEscalation(escalation, opts.tier);

  console.log(`\n${c.bold}Hard invariants${c.reset}`);
  console.log(
    `  execute-with-{} occurrences: ${repair.executeWithEmptyArgs === 0 ? c.green : c.red}${repair.executeWithEmptyArgs}${c.reset}` +
      `  ${c.dim}(must be 0 — unparseable args become is_error, never a silent {})${c.reset}`,
  );
  const toolCalling = categories.find((cat) => cat.category === 'tool-calling');
  if (toolCalling) {
    const pct = Math.round(toolCalling.passRate * 100);
    console.log(
      `  tool-calling parse-clean rate: ${pct >= 90 ? c.green : c.yellow}${pct}%${c.reset}` +
        `  ${c.dim}(target ≥ 90%; observed via final-answer correctness — the eval harness records text, not per-call parses)${c.reset}`,
    );
  }

  console.log(`\n${c.dim}output → ${outputPath}${c.reset}`);
}
