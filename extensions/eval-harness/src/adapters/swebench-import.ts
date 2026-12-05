import { createHash } from 'node:crypto';
import { EthosError } from '@ethosagent/types';
import { z } from 'zod';

/** Default Docker Hub namespace and tag of the published instance images (adapters/README.md, O3 iii). */
export const SWEBENCH_DEFAULT_IMAGE_NAMESPACE = 'swebench';
export const SWEBENCH_INSTANCE_IMAGE_TAG = 'latest';

export type Difficulty = 'easy' | 'medium' | 'hard';

/**
 * Throws unless `sha256(bytes)` equals `expected`. Import calls this before any
 * parse (plan 02b D2); pinned by `swebench-import.test.ts`.
 */
export function verifySha256(bytes: Uint8Array, expected: string): void {
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expected.toLowerCase()) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: `sha256 mismatch: expected ${expected}, got ${actual}`,
      action:
        'Do not use this file. Re-run the import; if it persists the pin or the download is wrong.',
    });
  }
}

/**
 * Upstream parquet rows. Only the fields Ethos reads are typed; passthrough
 * keeps every other column (`image`, `eval_script`, `log_parser`, `eval_type`,
 * `hints_text`, ...) because the harness needs them verbatim.
 */
const TestList = z.union([z.string(), z.array(z.string())]);

export const upstreamRowsSchema = z.array(
  z
    .object({
      instance_id: z.string().min(1),
      repo: z.string().min(1),
      base_commit: z.string().min(1),
      problem_statement: z.string().min(1),
      patch: z.string(),
      test_patch: z.string(),
      FAIL_TO_PASS: TestList,
      PASS_TO_PASS: TestList,
      version: z.string().min(1),
      environment_setup_commit: z.string().min(1),
      difficulty: z.string().optional(),
    })
    .passthrough(),
);

export type UpstreamRow = z.infer<typeof upstreamRowsSchema>[number];

/** `<registry or default namespace>/sweb.eval.x86_64.<instance_id, __ -> _1776_>:latest`. */
export function instanceImageName(registry: string, instanceId: string): string {
  const namespace = registry.trim().replace(/\/+$/, '') || SWEBENCH_DEFAULT_IMAGE_NAMESPACE;
  const key = instanceId.replace(/__/g, '_1776_');
  return `${namespace}/sweb.eval.x86_64.${key}:${SWEBENCH_INSTANCE_IMAGE_TAG}`;
}

/**
 * The four columns harness v5.0.1 `make_test_spec` reads from every row
 * (adapters/README.md, spike O1). Import refuses a dataset missing any
 * (`importPublicSuite`, pinned by `eval-public-import.test.ts`).
 */
export const harnessColumnsSchema = z
  .object({
    image: z.string().min(1),
    eval_script: z.string().min(1),
    log_parser: z.string().min(1),
    eval_type: z.string().min(1),
  })
  .passthrough();

const KNOWN_DIFFICULTY_LABELS: ReadonlySet<string> = new Set([
  '<15 min fix',
  '15 min - 1 hour',
  '1-4 hours',
  '>4 hours',
]);

/** Rows whose `difficulty` label is absent or not one of the four upstream labels (they map to `hard`). */
export function countUnknownDifficulty(rows: readonly UpstreamRow[]): number {
  return rows.filter(
    (r) => r.difficulty === undefined || !KNOWN_DIFFICULTY_LABELS.has(r.difficulty),
  ).length;
}

/** Upstream label to Ethos difficulty; an unknown label is `hard` (the conservative bucket). */
export function difficultyOf(label: string | undefined): Difficulty {
  switch (label) {
    case '<15 min fix':
      return 'easy';
    case '15 min - 1 hour':
      return 'medium';
    default:
      return 'hard';
  }
}

/** A full git commit sha: the only base revision `collectSwebenchPatch` passes to git. */
export const FULL_SHA = /^[0-9a-f]{40}$/;

export interface EthosDatasetRow {
  instance_id: string;
  image: string;
  problem_statement: string;
  difficulty: Difficulty;
  /** Only a full hex sha is kept; `collectSwebenchPatch` diffs against it (review I4). */
  base_commit?: string;
}

/**
 * The rows of `dataset.json`. `digests` maps instance_id to its digest-pinned
 * image ref (`name@sha256:<hex>`, resolved at import); a missing entry throws
 * rather than producing a task with no image.
 */
export function ethosRowsFrom(
  upstream: readonly UpstreamRow[],
  digests: ReadonlyMap<string, string>,
): EthosDatasetRow[] {
  return upstream.map((row) => {
    const image = digests.get(row.instance_id);
    if (image === undefined) {
      throw new EthosError({
        code: 'INVALID_INPUT',
        cause: `no image digest resolved for ${row.instance_id}`,
        action: 'Re-run the import, or check that the registry has this instance image.',
      });
    }
    return {
      instance_id: row.instance_id,
      image,
      problem_statement: row.problem_statement,
      difficulty: difficultyOf(row.difficulty),
      ...(FULL_SHA.test(row.base_commit) ? { base_commit: row.base_commit } : {}),
    };
  });
}

/**
 * The agent prompt: a fixed wrapper plus the issue text. `hints_text` is never
 * included, as upstream (pinned by `swebench-import.test.ts`).
 */
export function promptFor(problemStatement: string): string {
  return [
    'You are working in a checked-out Python repository; the current working directory is the repository root.',
    'Resolve the issue below by editing the library source. Do not edit or add tests: your change is graded by hidden tests.',
    'If you run tests, run them with PYTHONPATH=. so the code in this directory is the code under test.',
    '',
    '<issue>',
    problemStatement,
    '</issue>',
  ].join('\n');
}
