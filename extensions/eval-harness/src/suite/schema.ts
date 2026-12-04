import { parse as parseYaml } from 'yaml';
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
    const first = val.id.split('/')[0];
    if (first !== val.personality) {
      ctx.addIssue({
        code: 'custom',
        message: 'personality must equal the first segment of id',
        path: ['personality'],
      });
    }
    const segments = val.id.split('/');
    if (segments.some((s) => s.length === 0)) {
      ctx.addIssue({
        code: 'custom',
        message: 'id segments must be non-empty',
        path: ['id'],
      });
    }
    if (segments[1] !== undefined && segments[1] !== val.category) {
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

function yamlToUnknown(yamlContent: string): unknown {
  return parseYaml(yamlContent);
}

export function parseEvalTaskDocument(yamlContent: string) {
  let raw: unknown;
  try {
    raw = yamlToUnknown(yamlContent);
  } catch (err) {
    return {
      success: false as const,
      error: {
        issues: [
          {
            code: 'custom',
            message: err instanceof Error ? err.message : String(err),
            path: [],
          },
        ],
      },
    };
  }
  return EvalTaskSchema.safeParse(raw);
}

export function parseSuiteManifestDocument(yamlContent: string) {
  let raw: unknown;
  try {
    raw = yamlToUnknown(yamlContent);
  } catch (err) {
    return {
      success: false as const,
      error: {
        issues: [
          {
            code: 'custom',
            message: err instanceof Error ? err.message : String(err),
            path: [],
          },
        ],
      },
    };
  }
  return SuiteManifestSchema.safeParse(raw);
}
