import { parse as parseYaml, YAMLParseError } from 'yaml';
import { z } from 'zod';

const DIGEST_IMAGE = /^[^@\s]+@sha256:[a-f0-9]{64}$/;

const TaskIdPattern = /^[^/]+\/[^/]+\/[^/]+$/;

const BudgetSchema = z
  .object({
    maxCostUsd: z.number(),
    maxToolCalls: z.number(),
  })
  .strict();

const SourceSchema = z
  .object({
    kind: z.enum(['authored', 'templated', 'mined', 'public']),
    author: z.string().optional(),
  })
  .strict();

const EnvSchema = z
  .object({
    image: z.string().regex(DIGEST_IMAGE, 'env.image must be digest-pinned (name@sha256:<64 hex>)'),
    network: z.enum(['none', 'bridge']),
    memoryMb: z.number(),
    cpu: z.number(),
    timeoutSec: z.number(),
    seedMemory: z.array(z.string()).optional(),
  })
  .strict();

const InputSchema = z
  .object({
    prompt: z.string(),
    turns: z.array(z.string()).max(3).optional(),
  })
  .strict();

type CheckerShape = {
  kind?: 'command' | 'files' | 'state' | 'answer' | 'tool' | 'rubric' | 'external';
  run?: string;
  timeoutSec?: number;
  all?: CheckerShape[];
};

const CheckerSchema: z.ZodType<CheckerShape> = z.lazy(() =>
  z
    .object({
      kind: z
        .enum(['command', 'files', 'state', 'answer', 'tool', 'rubric', 'external'])
        .optional(),
      run: z.string().optional(),
      timeoutSec: z.number().optional(),
      all: z.array(CheckerSchema).optional(),
    })
    .strict()
    .superRefine((val, ctx) => {
      const hasAll = val.all !== undefined && val.all.length > 0;
      if (!hasAll && val.kind === undefined) {
        ctx.addIssue({
          code: 'custom',
          message: 'checker requires kind or non-empty all',
          path: ['kind'],
        });
      }
    }),
);

export const EvalTaskSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().regex(TaskIdPattern, 'id must be <personality>/<category>/<slug>'),
    personality: z.string().min(1),
    category: z.string().min(1),
    difficulty: z.enum(['easy', 'medium', 'hard']),
    input: InputSchema,
    env: EnvSchema,
    checker: CheckerSchema,
    budget: BudgetSchema,
    source: SourceSchema,
    rubricReason: z.string().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const [first, second] = val.id.split('/');
    if (first !== val.personality) {
      ctx.addIssue({
        code: 'custom',
        message: 'personality must equal the first segment of id',
        path: ['personality'],
      });
    }
    if (second !== val.category) {
      ctx.addIssue({
        code: 'custom',
        message: 'category must equal the second segment of id',
        path: ['category'],
      });
    }
  });

export const SuiteManifestSchema = z
  .object({
    id: z.string().min(1),
    personality: z.string().min(1),
    version: z.string().min(1),
    categories: z.array(z.string()),
    network: z.enum(['none', 'bridge']).default('none'),
    defaults: z
      .object({
        timeoutSec: z.number(),
        image: z.string().regex(DIGEST_IMAGE, 'defaults.image must be digest-pinned'),
        budget: BudgetSchema,
      })
      .strict(),
    executableFloor: z.number().min(0).max(1).optional(),
    executableFloorReason: z.string().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.executableFloor !== undefined && val.executableFloor < 0.8) {
      const reason = val.executableFloorReason?.trim() ?? '';
      if (reason.length === 0) {
        ctx.addIssue({
          code: 'custom',
          message: 'executableFloor below 0.8 requires a non-empty executableFloorReason',
          path: ['executableFloorReason'],
        });
      }
    }
  });

export type EvalTask = z.infer<typeof EvalTaskSchema>;
export type SuiteManifest = z.infer<typeof SuiteManifestSchema>;

export type LoadIssue = { code: string; message: string; path: readonly PropertyKey[] };

type YamlParseResult<T> =
  | { success: true; data: T }
  | { success: false; error: { issues: readonly LoadIssue[] } };

/**
 * A YAML syntax error as position and code only. The library's own message ends with a code frame
 * (the source lines around the error), which for a held-out task.yaml would echo its prompt into
 * `loadError` and the Tasks error state. Pinned by suite-schema.test.ts 'a YAML syntax error names
 * its position, never its source'.
 */
function yamlErrorMessage(err: unknown): string {
  if (!(err instanceof YAMLParseError)) return 'invalid YAML';
  const pos = err.linePos?.[0];
  return `invalid YAML (${err.code})${pos ? ` at line ${pos.line}, column ${pos.col}` : ''}`;
}

function parseYamlDocument<S extends z.ZodType>(
  schema: S,
  yamlContent: string,
): YamlParseResult<z.infer<S>> {
  let raw: unknown;
  try {
    raw = parseYaml(yamlContent);
  } catch (err) {
    return {
      success: false,
      error: { issues: [{ code: 'custom', message: yamlErrorMessage(err), path: [] }] },
    };
  }
  return schema.safeParse(raw);
}

export function parseEvalTaskDocument(yamlContent: string) {
  return parseYamlDocument(EvalTaskSchema, yamlContent);
}

export function parseSuiteManifestDocument(yamlContent: string) {
  return parseYamlDocument(SuiteManifestSchema, yamlContent);
}
