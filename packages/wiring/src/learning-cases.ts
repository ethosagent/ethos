// The learning pipeline's case builders (plan `trust-before-reach.md` Part 4,
// L-T2): freeze real session turns, kanban tickets and eval tasks into
// regression cases. Split out of `./learning-pipeline.ts`, which re-exports
// every public symbol here, so callers keep importing from that path.

import type { EthosConfig } from '@ethosagent/config';
import { type PrivateChatSet, turnWasShared } from '@ethosagent/core';
import { KanbanStore } from '@ethosagent/kanban-store';
import {
  CASE_CONTEXT_MESSAGES,
  type CaptureCasesResult,
  captureCases,
  caseFromSessionTurn,
  freezeCase,
  type KanbanCaseTask,
  LEARNING_EXCLUDED_KEY_PREFIXES,
  type SessionCaseTurn,
} from '@ethosagent/learning-inbox';
import { parseLivingSoul } from '@ethosagent/personalities';
import type {
  PersonalityRegistry,
  Session,
  SessionFilter,
  SessionStore,
  Storage,
  StoredMessage,
  TurnAudience,
} from '@ethosagent/types';
import { type EvalSuiteCache, evalLearningSuites, evalTasksForLearning } from './eval-learning';

/** Structurally the same as `LearningContext` in `./learning-pipeline.ts`. */
export interface CaseContext {
  storage: Storage;
  /** `~/.ethos` (or `ETHOS_STATE_DIR`). */
  dataDir: string;
}

type PersonalityLookup = Pick<PersonalityRegistry, 'get'>;

/** The session-store slice case capture reads. `SQLiteSessionStore` fits. */
export interface CaseSessionSource {
  listSessions(filter?: SessionFilter & { excludeKeyPrefixes?: string[] }): Promise<Session[]>;
  getMessages(sessionId: string, options?: { limit?: number }): Promise<StoredMessage[]>;
}

/** The personality's Core, for the session-turn assertion. Empty when there is no SOUL.md. */
export async function personalityCore(
  ctx: CaseContext & { personalities: PersonalityLookup },
  personalityId: string,
): Promise<string> {
  const soulFile = ctx.personalities.get(personalityId)?.soulFile;
  if (!soulFile) return '';
  const body = await ctx.storage.read(soulFile);
  return body === null ? '' : parseLivingSoul(body).core;
}

function isPlainText(m: StoredMessage): boolean {
  return (m.role === 'user' || m.role === 'assistant') && m.content.trim().length > 0;
}

/**
 * Each user message with up to 4 preceding plain-text messages. Oldest first.
 * `shared` marks every turn of a shared session, which `caseFromSessionTurn`
 * refuses.
 */
function turnsOf(
  sessionKey: string,
  messages: readonly StoredMessage[],
  shared = false,
): SessionCaseTurn[] {
  const plain = messages.filter(isPlainText);
  const turns: SessionCaseTurn[] = [];
  plain.forEach((m, i) => {
    if (m.role !== 'user') return;
    turns.push({
      sessionKey,
      messageId: m.id,
      prompt: m.content,
      context: plain.slice(Math.max(0, i - CASE_CONTEXT_MESSAGES), i).map((c) => c.content),
      ...(shared ? { shared: true } : {}),
    });
  });
  return turns;
}

/**
 * Freeze the latest user turn of a session as a case and return its id — the
 * triggering turn for a fork or chat proposal. Null when the session key is one
 * of `LEARNING_EXCLUDED_KEY_PREFIXES` (X-D7) or there is no user turn.
 *
 * Null too for a shared turn (plan personality-memory-boundary G1-8): the
 * calling turn ran `roomAudience: 'shared'`, or its session is shared by
 * `turnWasShared` (packages/core/src/chat-audience.ts — the sticky stamp, a
 * pre-upgrade group lane key, or a non-owner DM's D8 marker). A session the store no longer has is judged
 * by its key. The turn is marked `shared` and `caseFromSessionTurn`
 * (extensions/learning-inbox/src/cases.ts) refuses it. Pinned by the 'shared
 * turns' cases in `packages/wiring/src/__tests__/learning-pipeline.test.ts`.
 */
export async function freezeLatestUserTurnCase(
  ctx: CaseContext & { personalities: PersonalityLookup },
  sessions: Pick<CaseSessionSource, 'getMessages'> & Pick<SessionStore, 'getSession'>,
  turn: {
    sessionId: string;
    sessionKey: string;
    personalityId: string;
    roomAudience?: TurnAudience;
    privateChats?: PrivateChatSet;
  },
): Promise<string | null> {
  const source = await sessions.getSession(turn.sessionId);
  const shared =
    turn.roomAudience === 'shared' ||
    turnWasShared(source ?? { key: turn.sessionKey }, turn.privateChats);
  const turns = turnsOf(
    turn.sessionKey,
    await sessions.getMessages(turn.sessionId, { limit: 20 }),
    shared,
  );
  const latest = turns.at(-1);
  if (!latest) return null;
  const core = await personalityCore(ctx, turn.personalityId);
  const frozenAt = new Date().toISOString();
  const learningCase = caseFromSessionTurn(turn.personalityId, latest, core, frozenAt);
  if (!learningCase) return null;
  await freezeCase(ctx.storage, ctx.dataDir, learningCase);
  return learningCase.id;
}

/**
 * Recent real user turns for a personality, newest sessions first, excluded
 * keys filtered at the query. Shared sessions (`turnWasShared`, G1-8) are
 * dropped before the `maxSessions` cut, so a busy group cannot crowd out the
 * private sessions the cases should come from.
 */
export async function recentSessionTurns(
  sessions: CaseSessionSource,
  personalityId: string,
  privateChats?: PrivateChatSet,
  maxSessions = 10,
): Promise<SessionCaseTurn[]> {
  const listed = (
    await sessions.listSessions({
      personalityId,
      excludeKeyPrefixes: [...LEARNING_EXCLUDED_KEY_PREFIXES],
    })
  ).filter((s) => !turnWasShared(s, privateChats));
  listed.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  const turns: SessionCaseTurn[] = [];
  for (const s of listed.slice(0, maxSessions)) {
    turns.push(...turnsOf(s.key, await sessions.getMessages(s.id, { limit: 20 })).reverse());
  }
  return turns;
}

/**
 * Freeze (or find) cases for the most recent user turns of a personality and
 * return their ids — the target cases for a nightly draft built from those
 * sessions. At most `limit`.
 */
export async function freezeRecentSessionCases(
  ctx: CaseContext & { personalities: PersonalityLookup },
  sessions: CaseSessionSource,
  personalityId: string,
  limit = 3,
  privateChats?: PrivateChatSet,
): Promise<string[]> {
  const core = await personalityCore(ctx, personalityId);
  const frozenAt = new Date().toISOString();
  const ids: string[] = [];
  for (const turn of await recentSessionTurns(sessions, personalityId, privateChats)) {
    if (ids.length >= limit) break;
    const learningCase = caseFromSessionTurn(personalityId, turn, core, frozenAt);
    if (!learningCase) continue;
    await freezeCase(ctx.storage, ctx.dataDir, learningCase);
    ids.push(learningCase.id);
  }
  return ids;
}

/**
 * The nightly freeze pass for one personality (Design section 2): done kanban
 * tickets assigned to it first, then eval train tasks, then recent session
 * turns. At most 10 new cases; the pool is trimmed to 40 (`captureCases`).
 *
 * Eval tasks (plan 02 F4) join only through the U11 gate: `opts.config` given,
 * `evalSuite.nightly.enabled` or `evalSuite.weekly.enabled` on
 * (`evalLearningSuites`), and only the listed suites read
 * (`evalTasksForLearning`, train split only). Otherwise no `evalTasks` is
 * passed and the pass is what it was before F4. A listed suite that does not
 * load is skipped with `opts.onWarn` and never fails the pass (U12).
 *
 * The board is opened only when its file already exists — `new KanbanStore`
 * creates the database, and a freeze pass must not leave a `board.db` on every
 * machine that never used kanban.
 */
export async function freezeNightlyCases(
  ctx: CaseContext & { personalities: PersonalityLookup },
  opts: {
    personalityId: string;
    sessions?: CaseSessionSource;
    kanbanDbPath?: string;
    /** `gateway.private_chats`: a listed room's sessions are not shared (G1-8). */
    privateChats?: PrivateChatSet;
    /** The operator config, read only for the U11 eval gate. Absent → no eval tasks. */
    config?: Pick<EthosConfig, 'evalSuite'>;
    /** One per nightly run, so each eval suite loads once across personalities. */
    evalSuiteCache?: EvalSuiteCache;
    /** Told about an eval suite skipped because it does not load (U12). */
    onWarn?: (message: string) => void;
  },
): Promise<CaptureCasesResult> {
  const { personalityId } = opts;
  const evalSuites = opts.config ? evalLearningSuites(opts.config) : null;
  return captureCases({
    storage: ctx.storage,
    dataDir: ctx.dataDir,
    personalityId,
    core: await personalityCore(ctx, personalityId),
    kanbanTasks: async (): Promise<KanbanCaseTask[]> => {
      if (!opts.kanbanDbPath || !(await ctx.storage.exists(opts.kanbanDbPath))) return [];
      const board = new KanbanStore(opts.kanbanDbPath);
      try {
        return board
          .listTasks({ assignee: personalityId, status: 'done' })
          .filter((t) => t.acceptanceCriteria)
          .map((t) => ({
            id: t.id,
            title: t.title,
            body: t.body,
            acceptanceCriteria: t.acceptanceCriteria,
          }));
      } finally {
        board.close();
      }
    },
    ...(evalSuites !== null
      ? {
          evalTasks: evalTasksForLearning(personalityId, {
            storage: ctx.storage,
            dataDir: ctx.dataDir,
            suites: evalSuites,
            ...(opts.evalSuiteCache ? { cache: opts.evalSuiteCache } : {}),
            ...(opts.onWarn ? { onWarn: opts.onWarn } : {}),
          }),
        }
      : {}),
    sessionTurns: async () =>
      opts.sessions ? recentSessionTurns(opts.sessions, personalityId, opts.privateChats) : [],
  });
}
