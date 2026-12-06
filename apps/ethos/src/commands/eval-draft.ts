import { access, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ethosDir } from '@ethosagent/config';
import type { SessionStore, StoredMessage } from '@ethosagent/types';
import { EthosError } from '@ethosagent/types';
import {
  createSessionStore,
  EVAL_CANARY_LINE,
  isMissionSessionKey,
  MISSION_SESSION_REFUSAL,
  parseEvalTaskDocument,
  redactPii,
  redactString,
  turnWasShared,
} from '@ethosagent/wiring';
import { stringify as stringifyYaml } from 'yaml';
import { findEvalRepoRoot } from '../lib/eval-repo-root';

const EVAL_NODE24_FF =
  'ethosagent/eval-node24@sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';

export function sessionIdToDraftSlug(sessionId: string): string {
  return sessionId.toLowerCase().replace(/[^a-z0-9-]/g, '-');
}

function sortMessagesChronological(messages: StoredMessage[]): StoredMessage[] {
  return [...messages].sort((a, b) => {
    const t = a.timestamp.getTime() - b.timestamp.getTime();
    if (t !== 0) return t;
    return a.id.localeCompare(b.id);
  });
}

export function buildDraftPromptFromMessages(messages: StoredMessage[]): string {
  const ordered = sortMessagesChronological(messages);
  const parts: string[] = [];
  for (const msg of ordered) {
    if (msg.role === 'user' || msg.role === 'assistant') {
      const text = msg.content.trim();
      if (text.length > 0) parts.push(text);
    }
  }
  return parts.join('\n\n');
}

export function redactDraftPrompt(text: string): string {
  return redactPii(redactString(text));
}

function buildDraftTaskYaml(personality: string, slug: string, prompt: string): string {
  const taskId = `${personality}/draft/${slug}`;
  const doc = {
    schemaVersion: 1 as const,
    id: taskId,
    personality,
    category: 'draft',
    difficulty: 'easy' as const,
    input: { prompt },
    env: {
      image: EVAL_NODE24_FF,
      network: 'none' as const,
      memoryMb: 1024,
      cpu: 1,
      timeoutSec: 600,
    },
    checker: {
      kind: 'command' as const,
      run: 'echo TODO-checker',
      timeoutSec: 120,
    },
    budget: {
      maxCostUsd: 0.6,
      maxToolCalls: 60,
    },
    source: {
      kind: 'mined' as const,
    },
  };
  const body = stringifyYaml(doc, { lineWidth: 0 });
  return `${EVAL_CANARY_LINE}\n${body}`;
}

export interface DraftEvalFromSessionOpts {
  personality: string;
  sessionId: string;
  outDir: string;
}

export interface DraftEvalFromSessionResult {
  taskPath: string;
  slug: string;
  taskId: string;
}

/** Minimal store surface for draft mining (full {@link SessionStore} is accepted). */
export type DraftEvalSessionReader = Pick<SessionStore, 'getSession' | 'getMessages'>;

/** Write a mined draft task.yaml from a private session transcript. */
export async function draftEvalFromSession(
  store: DraftEvalSessionReader,
  opts: DraftEvalFromSessionOpts,
): Promise<DraftEvalFromSessionResult> {
  const session = await store.getSession(opts.sessionId);
  if (!session) {
    throw new EthosError({
      code: 'FILE_NOT_FOUND',
      cause: `Session not found: ${opts.sessionId}`,
      action: 'Check the session ID with `ethos sessions list`.',
    });
  }

  // Before `turnWasShared`, which is also true for a mission key: say what the session is.
  if (isMissionSessionKey(session.key)) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: MISSION_SESSION_REFUSAL,
      action: 'Pick a conversation session, not a mission report turn.',
    });
  }

  if (turnWasShared(session)) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: 'session is a shared room; drafts are private sessions only',
      action: 'Pick a private session, or skip it.',
    });
  }

  const bound = session.personalityId;
  if (bound !== undefined && bound !== opts.personality) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: `session personality "${bound}" does not match draft personality "${opts.personality}"`,
      action:
        'Pass the session’s personality id, or use a session bound to the requested personality.',
    });
  }

  const slug = sessionIdToDraftSlug(opts.sessionId);
  const taskDir = join(opts.outDir, slug);
  try {
    await access(taskDir);
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: `draft directory already exists: ${taskDir}`,
      action: 'Remove the existing draft directory or pick a different session id.',
    });
  } catch (err) {
    if (err instanceof EthosError) throw err;
  }

  const messages = await store.getMessages(opts.sessionId);
  const rawPrompt = buildDraftPromptFromMessages(messages);
  const prompt = redactDraftPrompt(rawPrompt);
  const yaml = buildDraftTaskYaml(opts.personality, slug, prompt);
  const parsed = parseEvalTaskDocument(yaml);
  if (!parsed.success) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: `generated task.yaml failed schema: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
      action: 'Report this as a bug — the draft generator should always emit valid task documents.',
    });
  }

  await mkdir(taskDir, { recursive: true });
  const taskPath = join(taskDir, 'task.yaml');
  await writeFile(taskPath, yaml, 'utf-8');

  return { taskPath, slug, taskId: parsed.data.id };
}

export function parseDraftArgs(args: string[]): { personality: string; sessionId: string } {
  let personality = '';
  let sessionId = '';
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (arg === '--from-session') {
      sessionId = args[++i] ?? '';
    } else if (arg.startsWith('-')) {
      throw new EthosError({
        code: 'INVALID_INPUT',
        cause: `Unknown option: ${arg}`,
        action: 'Usage: ethos eval draft <personality> --from-session <id> [--json]',
      });
    } else if (personality.length === 0) {
      personality = arg;
    } else {
      throw new EthosError({
        code: 'INVALID_INPUT',
        cause: `Unexpected argument: ${arg}`,
        action: 'Usage: ethos eval draft <personality> --from-session <id>',
      });
    }
  }
  if (personality.length === 0) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: 'ethos eval draft requires a personality id',
      action: 'Usage: ethos eval draft <personality> --from-session <id>',
    });
  }
  if (sessionId.length === 0) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: 'ethos eval draft requires --from-session <id>',
      action: 'Usage: ethos eval draft <personality> --from-session <id>',
    });
  }
  return { personality, sessionId };
}

export interface RunEvalDraftOpts {
  outDir?: string;
  cwd?: string;
}

export async function runEvalDraft(args: string[], opts: RunEvalDraftOpts = {}): Promise<void> {
  const filtered = args.filter((a) => a !== '--json');
  const { personality, sessionId } = parseDraftArgs(filtered);

  const repoRoot = opts.outDir ? undefined : await findEvalRepoRoot(opts.cwd ?? process.cwd());
  const outDir = opts.outDir ?? join(repoRoot ?? '', 'evals', 'drafts');

  const sessionStore = createSessionStore({ dataDir: ethosDir() });
  try {
    await draftEvalFromSession(sessionStore, { personality, sessionId, outDir });
  } finally {
    sessionStore.close();
  }
}
