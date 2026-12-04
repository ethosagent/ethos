import type { Session, StoredMessage } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { FEEDBACK_NOTE_MAX, findLastAssistantMessage, recordSessionFeedback } from '../experience';

// A5 fix round 1: the refusals owned by `recordSessionFeedback` and the last-assistant lookup.

const session = (extra: Partial<Session> = {}): Session =>
  ({ id: 's1', key: 'k', personalityId: 'engineer', ...extra }) as Session;
const msg = (id: string, role: StoredMessage['role']): StoredMessage =>
  ({ id, role, sessionId: 's1', content: '' }) as StoredMessage;

function deps(s: Session | null, messages: StoredMessage[]) {
  const recordFeedback = vi.fn(() => ({ id: 'f1' }));
  return {
    recordFeedback,
    req: {
      store: { recordFeedback },
      sessions: { getSession: async () => s, getMessages: async () => messages },
    },
  };
}

describe('recordSessionFeedback refusals', () => {
  it('refuses an incognito session before writing anything', async () => {
    const d = deps(session({ metadata: { incognito: true } }), [msg('m1', 'assistant')]);
    const r = await recordSessionFeedback({
      ...d.req,
      sessionId: 's1',
      messageId: 'm1',
      rating: 'down',
      note: 'private',
      surface: 'cli',
    });
    expect(r).toMatchObject({ ok: false, code: 'incognito_session' });
    expect(d.recordFeedback).not.toHaveBeenCalled();
  });

  it('refuses a resolved pair that does not belong together or to sessionId', async () => {
    const d = deps(session(), []);
    const base = { ...d.req, rating: 'up' as const, surface: 'cli' as const };
    const foreignMessage = { ...msg('m1', 'assistant'), sessionId: 'other' };
    const mismatched = await recordSessionFeedback({
      ...base,
      sessionId: 's1',
      messageId: 'm1',
      resolved: { session: session(), message: foreignMessage },
    });
    expect(mismatched).toMatchObject({ ok: false, code: 'session_not_found' });
    const wrongId = await recordSessionFeedback({
      ...base,
      sessionId: 'someone-else',
      messageId: 'm1',
      resolved: { session: session(), message: msg('m1', 'assistant') },
    });
    expect(wrongId).toMatchObject({ ok: false, code: 'session_not_found' });
    expect(d.recordFeedback).not.toHaveBeenCalled();
  });

  it('refuses a note over the limit', async () => {
    const d = deps(session(), [msg('m1', 'assistant')]);
    const r = await recordSessionFeedback({
      ...d.req,
      sessionId: 's1',
      messageId: 'm1',
      rating: 'down',
      note: 'x'.repeat(FEEDBACK_NOTE_MAX + 1),
      surface: 'cli',
    });
    expect(r).toMatchObject({ ok: false, code: 'note_too_long' });
    expect(d.recordFeedback).not.toHaveBeenCalled();
  });
});

describe('findLastAssistantMessage', () => {
  it('returns the newest assistant row, skipping tool results', async () => {
    const sessions = {
      getMessages: async () => [
        msg('a', 'assistant'),
        msg('b', 'assistant'),
        msg('t', 'tool_result'),
      ],
    };
    expect((await findLastAssistantMessage(sessions, 's1'))?.id).toBe('b');
  });
  it('returns null when there is none', async () => {
    expect(
      await findLastAssistantMessage({ getMessages: async () => [msg('u', 'user')] }, 's1'),
    ).toBeNull();
  });
});
