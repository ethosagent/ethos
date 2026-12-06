import type { SessionStore } from '@ethosagent/types';
import { isIncognitoSession, isMissionSessionKey } from '@ethosagent/wiring';

export async function searchSessions(
  sessionStore: SessionStore,
  query: string,
  limit: number,
  since?: string,
  until?: string,
): Promise<unknown[]> {
  const sinceBound = since ? new Date(since) : undefined;
  const untilBound = until ? new Date(until) : undefined;
  const sinceDate = sinceBound && !Number.isNaN(sinceBound.getTime()) ? sinceBound : undefined;
  const untilDate = untilBound && !Number.isNaN(untilBound.getTime()) ? untilBound : undefined;
  const results = await sessionStore.search(query, { limit, since: sinceDate, until: untilDate });
  // D11 (plan incognito-sessions): drop hits from incognito sessions. A hit whose
  // session row is gone or unreadable is dropped too (fail closed).
  const visible = new Set<string>();
  await Promise.all(
    [...new Set(results.map((r) => r.sessionId))].map(async (id) => {
      const session = await sessionStore.getSession(id).catch(() => null);
      // Mission report turns are not conversations (isMissionSessionKey,
      // packages/core/src/chat-audience.ts); pinned by
      // apps/mcp-server/src/__tests__/sessions-hide-mission.test.ts.
      if (session && !isIncognitoSession(session) && !isMissionSessionKey(session.key)) {
        visible.add(id);
      }
    }),
  );
  return results
    .filter((r) => visible.has(r.sessionId))
    .map((r) => ({
      sessionId: r.sessionId,
      messageId: r.messageId,
      snippet: r.snippet,
      score: r.score,
      timestamp: r.timestamp.toISOString(),
    }));
}

export const searchSessionsToolDef = {
  name: 'search_sessions',
  description: 'Full-text search across session messages',
  inputSchema: {
    type: 'object' as const,
    properties: {
      query: {
        type: 'string',
        description: 'Search query string',
      },
      limit: {
        type: 'number',
        description: 'Max results to return (default 10)',
      },
      since: {
        type: 'string',
        description: 'ISO-8601 lower bound (inclusive), e.g. "2026-05-01"',
      },
      until: {
        type: 'string',
        description: 'ISO-8601 upper bound (inclusive), e.g. "2026-05-20"',
      },
    },
    required: ['query'],
  },
};
