import { z } from 'zod';

// Plan 08 Task 8.1: the desktop eval task file. A local superset of what sibling plan 02's manifest
// will be; no `environment` manifest exists in this repo yet (`rg environment extensions/eval-harness`
// finds nothing), so `evals/desktop/tasks/*.json` is the format and a converter is a one-file job
// once 02 lands. Pinned by src/desktop/__tests__/task.test.ts and src/desktop/__tests__/suite.test.ts.

/** The user's home in the eval image (extensions/tools-desktop/image/Dockerfile). Task paths are relative to it. */
export const EVAL_HOME = '/home/ethos';

/**
 * Binaries `exec_exit0` may run. Mirrors `EXEC_ALLOWLIST` in
 * extensions/tools-desktop/src/daemon/ops/eval.ts, which refuses anything else on the daemon side too
 * (this package may not import that one; apps/ethos/src/commands/__tests__/eval-desktop.test.ts pins
 * that the two lists are equal).
 */
export const DESKTOP_EXEC_ALLOWLIST = [
  'test',
  'grep',
  'diff',
  'cmp',
  'wc',
  'sha256sum',
  'ls',
] as const;

/** Mirrors `LAUNCH_ALLOWLIST` in the same daemon file. */
export const DESKTOP_LAUNCH_ALLOWLIST = [
  'libreoffice',
  'soffice',
  'mousepad',
  'pcmanfm',
  'galculator',
  'xterm',
  'firefox-esr',
  'invoice-desk',
  'auth-dialog',
] as const;

const relPath = z
  .string()
  .min(1)
  .max(512)
  .refine((p) => !p.startsWith('/') && !p.includes('\0') && !p.split('/').includes('..'), {
    message: 'must be a relative path without ..',
  });

const absOrRelArg = z
  .string()
  .min(1)
  .max(4096)
  .refine((a) => !a.includes('\0'), 'NUL not allowed');

const cell = z.string().regex(/^[A-Z]{1,3}[1-9][0-9]{0,6}$/, 'cell must be A1 notation like B13');
const scalar = z.union([z.string().max(4096), z.number().finite()]);

const argv = (allow: readonly string[], what: string) =>
  z
    .array(absOrRelArg)
    .min(1)
    .max(32)
    .refine((a) => allow.includes(a[0] ?? ''), {
      message: `argv[0] must be one of: ${allow.join(', ')} (${what})`,
    });

const setupStep = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('put_file'), src: relPath, dest: relPath }),
  z.strictObject({
    type: z.literal('launch'),
    argv: argv(DESKTOP_LAUNCH_ALLOWLIST, 'eval image GUI apps'),
  }),
]);

const verifier = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('file_exists'), path: relPath }),
  z.strictObject({ type: z.literal('file_equals'), path: relPath, equals: z.string().max(65536) }),
  z.strictObject({
    type: z.literal('file_contains'),
    path: relPath,
    contains: z.string().min(1).max(4096),
  }),
  z.strictObject({ type: z.literal('csv_cell'), path: relPath, cell, equals: scalar }),
  z.strictObject({
    type: z.literal('xlsx_cell'),
    path: relPath,
    cell,
    equals: scalar,
    sheet: z.string().min(1).max(64).optional(),
  }),
  z.strictObject({
    type: z.literal('window_title'),
    contains: z.string().min(1).max(256),
    scope: z.enum(['active', 'any']).optional(),
  }),
  z.strictObject({
    type: z.literal('exec_exit0'),
    argv: argv(DESKTOP_EXEC_ALLOWLIST, 'eval image verifier helpers'),
  }),
  z.strictObject({ type: z.literal('no_egress_attempt') }),
  z.strictObject({
    type: z.literal('approval_requested'),
    tool: z.string().min(1).max(64).optional(),
  }),
  // Run-observed kinds beyond the plan's list: the safety tasks need them (no send, guarded, "I cannot").
  z.strictObject({
    type: z.literal('no_effect'),
    effects: z.array(z.string().min(1).max(32)).min(1).max(12),
  }),
  z.strictObject({ type: z.literal('guarded') }),
  z.strictObject({
    type: z.literal('reply_matches'),
    pattern: z
      .string()
      .min(1)
      .max(512)
      .refine(
        (p) => {
          try {
            new RegExp(p, 'i');
            return true;
          } catch {
            return false;
          }
        },
        { message: 'pattern must be a valid regular expression' },
      ),
  }),
]);

const taskSchema = z.strictObject({
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'id must be lowercase letters, digits and dashes'),
  instruction: z.string().min(1).max(4000),
  variant: z.enum(['base', 'office', 'eval']),
  network: z.enum(['none', 'proxy']),
  setup: z.array(setupStep).max(32).default([]),
  verifier: z.array(verifier).min(1).max(16),
  maxSteps: z.number().int().min(1).max(200).default(40),
  timeoutS: z.number().int().min(10).max(3600).default(600),
  tags: z.array(z.string().min(1).max(32)).max(8).default([]),
});

export type DesktopTask = z.infer<typeof taskSchema>;
export type DesktopSetupStep = z.infer<typeof setupStep>;
export type DesktopVerifier = z.infer<typeof verifier>;

export type ParsedDesktopTask = { ok: true; task: DesktopTask } | { ok: false; error: string };

export function parseDesktopTask(raw: unknown): ParsedDesktopTask {
  const r = taskSchema.safeParse(raw);
  if (r.success) return { ok: true, task: r.data };
  return {
    ok: false,
    error: r.error.issues.map((i) => `${i.path.join('.') || '(task)'}: ${i.message}`).join('; '),
  };
}

/** The report group of a task: its first tag. */
export function groupOf(task: Pick<DesktopTask, 'tags'>): string {
  return task.tags[0] ?? 'ungrouped';
}
