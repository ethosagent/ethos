import type { Storage } from '@ethosagent/types';
import { z } from 'zod';
import { categoryOf } from '../local-report';
import {
  type EvalTask,
  EvalTaskSchema,
  parseEvalTaskDocument,
  parseSuiteManifestDocument,
  type SuiteManifest,
} from './schema';
import { type EvalSplit, splitOf } from './split';

export type SuiteSource = { kind: 'dir'; root: string; storage: Storage };

export interface LoadedTask {
  manifest: EvalTask;
  dir: string;
  split: EvalSplit;
  hasChecker: boolean;
  hasSolution: boolean;
  taskYaml: string;
}

export interface LoadError {
  file: string;
  path: string;
  message: string;
}

export interface LoadedBank {
  suites: Array<{ manifest: SuiteManifest; tasks: LoadedTask[] }>;
  errors: LoadError[];
}

function joinPath(...parts: string[]): string {
  return parts.filter((p) => p.length > 0).join('/');
}

function formatZodPath(path: PropertyKey[]): string {
  if (path.length === 0) return '(root)';
  return path.map((p) => String(p)).join('.');
}

function issueToLoadError(
  file: string,
  issues: { message: string; path: PropertyKey[] }[],
): LoadError[] {
  return issues.map((issue) => ({
    file,
    path: formatZodPath(issue.path),
    message: issue.message,
  }));
}

const LEGACY_DIGEST =
  'ghcr.io/ethos/eval-local@sha256:0000000000000000000000000000000000000000000000000000000000000000';

const LegacyTaskLineSchema = z.object({
  id: z.string(),
  prompt: z.string(),
});

const LegacyExpectedLineSchema = z.object({
  id: z.string(),
  expected: z.string(),
  match: z.enum(['contains', 'exact', 'regex']),
});

function parseJsonlLines<S extends z.ZodType>(
  schema: S,
  content: string,
  lineError: (line: number) => string,
): { rows: z.infer<S>[]; errors: LoadError[] } {
  const rows: z.infer<S>[] = [];
  const errors: LoadError[] = [];
  const lines = content.split('\n').filter((l) => l.trim().length > 0);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch (err) {
      errors.push({
        file: lineError(i + 1),
        path: '(root)',
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      errors.push(...issueToLoadError(lineError(i + 1), parsed.error.issues));
      continue;
    }
    rows.push(parsed.data);
  }
  return { rows, errors };
}

function legacyTaskManifest(
  task: z.infer<typeof LegacyTaskLineSchema>,
  expected: z.infer<typeof LegacyExpectedLineSchema>,
  defaults: SuiteManifest['defaults'],
): EvalTask | null {
  const category = categoryOf(task.id);
  const slash = task.id.indexOf('/');
  const slug = slash > 0 ? task.id.slice(slash + 1) : task.id;
  const personality = 'local';
  const id = `${personality}/${category}/${slug}`;

  const checkerRun = JSON.stringify({
    match: expected.match,
    expected: expected.expected,
  });

  const candidate = {
    schemaVersion: 1 as const,
    id,
    personality,
    category,
    difficulty: 'easy' as const,
    input: { prompt: task.prompt },
    env: {
      image: defaults.image,
      network: 'none' as const,
      memoryMb: 2048,
      cpu: 1,
      timeoutSec: defaults.timeoutSec,
    },
    checker: { kind: 'answer' as const, run: checkerRun },
    budget: defaults.budget,
    source: { kind: 'authored' as const },
  };

  const parsed = EvalTaskSchema.safeParse(candidate);
  if (!parsed.success) {
    return null;
  }
  return parsed.data;
}

/** Build the in-repo `evals/local` bank from JSONL file contents (answer checkers). */
export function legacyJsonlSuite(tasksJsonl: string, expectedJsonl: string): LoadedBank {
  const errors: LoadError[] = [];
  const { rows: tasks, errors: taskErrors } = parseJsonlLines(
    LegacyTaskLineSchema,
    tasksJsonl,
    (n) => `tasks.jsonl:${n}`,
  );
  errors.push(...taskErrors);
  const { rows: expectedRows, errors: expErrors } = parseJsonlLines(
    LegacyExpectedLineSchema,
    expectedJsonl,
    (n) => `expected.jsonl:${n}`,
  );
  errors.push(...expErrors);

  const expectedById = new Map(expectedRows.map((e) => [e.id, e]));
  const categories = new Set<string>();
  for (const task of tasks) {
    categories.add(categoryOf(task.id));
  }

  const manifest: SuiteManifest = {
    id: 'local',
    personality: 'local',
    version: '1',
    categories: [...categories].sort((a, b) => a.localeCompare(b)),
    network: 'none',
    defaults: {
      timeoutSec: 600,
      image: LEGACY_DIGEST,
      budget: { maxCostUsd: 0.5, maxToolCalls: 60 },
    },
  };

  const loaded: LoadedTask[] = [];
  for (const task of tasks) {
    const expected = expectedById.get(task.id);
    if (!expected) {
      errors.push({
        file: 'expected.jsonl',
        path: task.id,
        message: `missing expected entry for task id ${task.id}`,
      });
      continue;
    }
    const evalTask = legacyTaskManifest(task, expected, manifest.defaults);
    if (!evalTask) {
      errors.push({
        file: 'tasks.jsonl',
        path: task.id,
        message: 'failed to build eval task manifest',
      });
      continue;
    }
    loaded.push({
      manifest: evalTask,
      dir: joinPath('legacy', task.id.replace('/', '--')),
      split: splitOf(evalTask.id),
      hasChecker: true,
      hasSolution: false,
      taskYaml: '',
    });
  }

  return { suites: [{ manifest, tasks: loaded }], errors };
}

async function dirHasEntries(storage: Storage, dir: string): Promise<boolean> {
  if (!(await storage.exists(dir))) return false;
  const entries = await storage.list(dir);
  return entries.length > 0;
}

export async function loadSuite(
  src: SuiteSource,
  suiteId: string,
  opts?: { split?: EvalSplit | 'all' },
): Promise<LoadedBank> {
  const errors: LoadError[] = [];
  const suiteRoot = joinPath(src.root, suiteId);
  const suiteFile = joinPath(suiteRoot, 'suite.yaml');
  const suiteYaml = await src.storage.read(suiteFile);
  if (suiteYaml === null) {
    return {
      suites: [],
      errors: [{ file: suiteFile, path: '(root)', message: 'suite manifest not found' }],
    };
  }

  const suiteParsed = parseSuiteManifestDocument(suiteYaml);
  if (!suiteParsed.success) {
    return {
      suites: [],
      errors: issueToLoadError(suiteFile, suiteParsed.error.issues),
    };
  }

  const manifest = suiteParsed.data;
  if (manifest.id !== suiteId) {
    errors.push({
      file: suiteFile,
      path: 'id',
      message: `suite id ${manifest.id} does not match requested suiteId ${suiteId}`,
    });
  }

  const tasksRoot = joinPath(suiteRoot, 'tasks');
  const taskDirs = (await src.storage.list(tasksRoot)).filter((name) => !name.startsWith('.'));
  const loadedTasks: LoadedTask[] = [];
  const splitFilter = opts?.split ?? 'all';

  for (const taskSlug of taskDirs) {
    const taskDir = joinPath(tasksRoot, taskSlug);
    const taskFile = joinPath(taskDir, 'task.yaml');
    const taskYaml = await src.storage.read(taskFile);
    if (taskYaml === null) {
      errors.push({ file: taskFile, path: '(root)', message: 'task.yaml not found' });
      continue;
    }

    const taskParsed = parseEvalTaskDocument(taskYaml);
    if (!taskParsed.success) {
      errors.push(...issueToLoadError(taskFile, taskParsed.error.issues));
      continue;
    }

    const taskManifest = taskParsed.data;
    if (taskManifest.env.network === 'bridge' && manifest.network !== 'bridge') {
      errors.push({
        file: taskFile,
        path: 'env.network',
        message: 'env.network bridge is allowed only when the suite permits bridge',
      });
      continue;
    }

    const split = splitOf(taskManifest.id);
    if (splitFilter !== 'all' && split !== splitFilter) {
      continue;
    }

    const hasChecker = await dirHasEntries(src.storage, joinPath(taskDir, 'checker'));
    const hasSolution = await dirHasEntries(src.storage, joinPath(taskDir, 'solution'));

    loadedTasks.push({
      manifest: taskManifest,
      dir: taskDir,
      split,
      hasChecker,
      hasSolution,
      taskYaml,
    });
  }

  loadedTasks.sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));

  return {
    suites: [{ manifest, tasks: loadedTasks }],
    errors,
  };
}
