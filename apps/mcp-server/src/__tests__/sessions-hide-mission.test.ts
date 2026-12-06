// Mission report turns are runner-written, not conversations (isMissionSessionKey,
// packages/core/src/chat-audience.ts): the MCP server never lists or searches them.
import type { SearchResult, Session, SessionStore } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { listSessions } from '../tools/list-sessions';
import { searchSessions } from '../tools/search-sessions';

const USAGE = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  estimatedCostUsd: 0,
  apiCallCount: 0,
  compactionCount: 0,
};

function session(id: string, key: string): Session {
  return {
    id,
    key,
    platform: 'cli',
    model: 'm',
    provider: 'p',
    usage: USAGE,
    createdAt: new Date('2025-01-01T00:00:00Z'),
    updatedAt: new Date('2025-01-01T00:00:00Z'),
  };
}

const sessions = [session('plain', 'cli:plain'), session('report', 'mission:m1:report:r1:a1')];

function hit(sessionId: string): SearchResult {
  return { sessionId, messageId: 'm1', snippet: 's', score: 1, timestamp: new Date() };
}

const store = {
  listSessions: async () => sessions,
  getSession: async (id: string) => sessions.find((s) => s.id === id) ?? null,
  search: async () => [hit('plain'), hit('report')],
} as unknown as SessionStore;

describe('mcp-server hides mission report sessions', () => {
  it('list_sessions omits mission: keys', async () => {
    const out = (await listSessions(store, 20)) as { id: string }[];
    expect(out.map((s) => s.id)).toEqual(['plain']);
  });

  it('search_sessions omits hits in mission: sessions', async () => {
    const out = (await searchSessions(store, 'q', 10)) as { sessionId: string }[];
    expect(out.map((r) => r.sessionId)).toEqual(['plain']);
  });
});
