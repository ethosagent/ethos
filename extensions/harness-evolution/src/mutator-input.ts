// What the mutator is shown for one parent (plan 05 "Mutator input", D4, D12).
//
// Pure: strings in, a plain object out. Enforcers, by guarantee (rule 12):
//   - held-out text never reaches the mutator ... the parameter types `TrainReport` / `TrainTask`
//       (`split: 'train'`), and the runtime `MutatorInputError` below for callers that bypass the
//       types; pinned by `__tests__/mutator-input.test.ts` "R2 held-out text never reaches the
//       mutator". A report score whose task is not a supplied train task is dropped, not shown.
//   - task text is data, not instructions ..... every failure is wrapped by `wrapUntrusted`
//       ("untrusted wrapper around task text"); any `<untrusted ...>` or `</untrusted ...>` tag
//       variant inside the text is neutralised ("wrapper neutralises ..." tests).
//   - bounded size ............................ per-field truncation (`FIELD_MAX_CHARS`),
//       `MAX_FAILURES` and `maxFailureBytes` ("8 lowest train tasks, truncated", "respects the
//       byte budget ...").
//
// `redact` is a required argument (`BuildMutatorInputArgs`), so a caller must choose explicitly; it
// is NOT enforced that the function passed actually scrubs secrets (limitation). Wiring passes the
// secret scanner.

import { parseConfigYaml, parseLivingSoul } from '@ethosagent/personalities';
import { parseToolsetYaml } from '@ethosagent/types';
import type { ConfigAllowlistKey, EvalSuiteRunReport, EvalTaskRef, MutationOp } from './types';

/** A suite report the mutator may see: the train split only (D12). */
export type TrainReport = EvalSuiteRunReport & { split: 'train' };
/** A task the mutator may see: train only. */
export type TrainTask = EvalTaskRef & { split: 'train' };

/**
 * The injected mutator port (plan 05 D4). skill-evolver implements it (`createVariantMutator`);
 * the engine sees only this shape. `null` = no usable proposal (refusal or unparseable reply).
 */
export interface Mutator {
  propose(input: MutatorInput): Promise<MutationOp | null>;
}

export class MutatorInputError extends Error {
  constructor(detail: string) {
    super(`mutator input: ${detail}`);
    this.name = 'MutatorInputError';
  }
}

export interface RecentOp {
  op: MutationOp;
  /** Pre-rendered outcome, e.g. `admitted (+0.04)`, `rejected (smoke)`, `invalid (surface: toolset grew)`. */
  outcome: string;
}

export interface MutatorFailure {
  taskId: string;
  score: number;
  toolCalls: readonly string[];
  /** Prompt, response and feedback, truncated, redacted and wrapped by `wrapUntrusted`. */
  untrusted: string;
}

export interface MutatorInput {
  variantId: string;
  /** Current Expression (full). */
  expression: string;
  /** Core: read-only context, "do not change". */
  core: string;
  toolset: readonly string[];
  /** The epoch root's toolset: the universe `toolset.restore` may draw from. */
  epochRootToolset: readonly string[];
  /** Personality skills: path and first 40 lines. Locked skills are omitted. */
  skills: ReadonlyArray<{ file: string; head: string }>;
  config: Readonly<Record<ConfigAllowlistKey, string | null>>;
  /** Up to 8 lowest-scoring train tasks, worst first. */
  failures: readonly MutatorFailure[];
  /** Failures dropped to fit `maxFailureBytes`. */
  droppedFailures: number;
  /** Last 5 ops tried on this parent, newest first as supplied. */
  recentOps: readonly RecentOp[];
}

export interface BuildMutatorInputArgs {
  variantId: string;
  /** The parent's mutable-surface content: relPath → text, null/absent = no such file. */
  files: Readonly<Record<string, string | null | undefined>>;
  epochRootFiles: Readonly<Record<string, string | null | undefined>>;
  trainReport: TrainReport;
  trainTasks: readonly TrainTask[];
  /** Newest first. */
  recentOps: readonly RecentOp[];
  /** Skill paths (`skills/<id>.md`) the skill lock forbids touching (D19). */
  lockedSkills?: ReadonlySet<string>;
  redact: (text: string) => string;
  /** Byte budget for the failures block. Default 32 KiB. */
  maxFailureBytes?: number;
}

export const MAX_FAILURES = 8;
export const MAX_RECENT_OPS = 5;
export const SKILL_HEAD_LINES = 40;
export const FIELD_MAX_CHARS = 1000;
export const DEFAULT_MAX_FAILURE_BYTES = 32 * 1024;

const TRUNCATED = '…[truncated]';

function clip(text: string): string {
  return text.length <= FIELD_MAX_CHARS ? text : `${text.slice(0, FIELD_MAX_CHARS)}${TRUNCATED}`;
}

/** Wraps task-derived text as data. No `untrusted` open or close tag variant in the text survives as a tag. */
export function wrapUntrusted(source: string, body: string): string {
  const safe = body.replace(/<(\s*\/?\s*untrusted[^>]*>)/gi, '<\\$1');
  return `<untrusted source="${source}">\n${safe}\n</untrusted>`;
}

export function buildMutatorInput(args: BuildMutatorInputArgs): MutatorInput {
  if (args.trainReport.split !== 'train') {
    throw new MutatorInputError(
      `report split is '${args.trainReport.split}', only 'train' allowed`,
    );
  }
  const promptById = new Map<string, string>();
  for (const task of args.trainTasks) {
    if (task.split !== 'train') {
      throw new MutatorInputError(
        `task ${task.id} has split '${task.split}', only 'train' allowed`,
      );
    }
    promptById.set(task.id, task.prompt);
  }

  const redact = args.redact;
  const budget = args.maxFailureBytes ?? DEFAULT_MAX_FAILURE_BYTES;

  const worst = args.trainReport.scores
    .filter((s) => !s.passed && promptById.has(s.taskId))
    .sort((a, b) => a.score - b.score || (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0))
    .slice(0, MAX_FAILURES);

  const rendered: MutatorFailure[] = worst.map((s) => {
    const lines = [
      `task: ${s.taskId}`,
      `prompt: ${clip(redact(promptById.get(s.taskId) ?? ''))}`,
      `response: ${clip(redact(s.response))}`,
      `feedback: ${s.feedback === null ? '-' : clip(redact(s.feedback))}`,
    ];
    return {
      taskId: s.taskId,
      score: s.score,
      toolCalls: [...s.toolCalls],
      untrusted: wrapUntrusted('eval-task', lines.join('\n')),
    };
  });

  // Highest-scoring (last) failures go first when over budget.
  let used = rendered.reduce((n, f) => n + Buffer.byteLength(f.untrusted), 0);
  while (rendered.length > 0 && used > budget) {
    const dropped = rendered.pop();
    used -= Buffer.byteLength(dropped?.untrusted ?? '');
  }

  const soulText = args.files['SOUL.md'];
  const soul = parseLivingSoul(soulText ?? '');
  const toolset = parseToolsetYaml(args.files['toolset.yaml'] ?? '');
  const rootToolset = parseToolsetYaml(args.epochRootFiles['toolset.yaml'] ?? '');
  const flat = parseConfigYaml(args.files['config.yaml'] ?? '').flat;

  const config: Record<ConfigAllowlistKey, string | null> = {
    'context_layering.mode': flat['context_layering.mode'] ?? null,
    'context_layering.max_depth': flat['context_layering.max_depth'] ?? null,
    'context_layering.cap_total_chars': flat['context_layering.cap_total_chars'] ?? null,
  };

  const skills: Array<{ file: string; head: string }> = [];
  for (const [file, text] of Object.entries(args.files)) {
    if (!file.startsWith('skills/') || typeof text !== 'string') continue;
    if (args.lockedSkills?.has(file)) continue;
    skills.push({ file, head: text.split('\n').slice(0, SKILL_HEAD_LINES).join('\n') });
  }
  skills.sort((a, b) => (a.file < b.file ? -1 : 1));

  return {
    variantId: args.variantId,
    expression: soul.expression,
    core: soul.core,
    toolset,
    epochRootToolset: rootToolset,
    skills,
    config,
    failures: rendered,
    droppedFailures: worst.length - rendered.length,
    recentOps: args.recentOps.slice(0, MAX_RECENT_OPS),
  };
}
