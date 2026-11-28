import { describe, expect, it } from 'vitest';
import { type AssistantTurn, applyEvent, type ChatState, initialChatState } from '../chat-reducer';

const NOW = 1000;

function afterToolEnd(structured: Record<string, unknown> | undefined): ChatState {
  let s = applyEvent(initialChatState, { type: 'text_delta', text: 'looking' }, NOW);
  s = applyEvent(
    s,
    { type: 'tool_start', toolCallId: 'tc1', toolName: 'desktop_click', args: {} },
    NOW,
  );
  s = applyEvent(
    s,
    {
      type: 'tool_end',
      toolCallId: 'tc1',
      toolName: 'desktop_click',
      ok: true,
      durationMs: 3,
      ...(structured ? { structured } : {}),
    },
    NOW,
  );
  return s;
}

describe('tool_end with structured._uiType "desktop_frame"', () => {
  it('appends a desktop_frame block that names the recorded frame', () => {
    const s = afterToolEnd({ _uiType: 'desktop_frame', sessionId: 's_1', runSeq: 3, step: 14 });
    expect(s.currentTurn?.blocks.at(-1)).toEqual({
      kind: 'desktop_frame',
      toolCallId: 'tc1',
      sessionId: 's_1',
      runSeq: 3,
      step: 14,
    });
    const done = applyEvent(s, { type: 'done', text: 'looking', turnCount: 1 }, NOW);
    expect((done.messages[0] as AssistantTurn).blocks.map((b) => b.kind)).toContain(
      'desktop_frame',
    );
  });

  it('adds nothing for a malformed payload — it is parsed, never cast', () => {
    const s = afterToolEnd({
      _uiType: 'desktop_frame',
      sessionId: 's_1',
      runSeq: 'three',
      step: 14,
    });
    expect(s.currentTurn?.blocks.map((b) => b.kind)).toEqual(['text']);
  });

  it('adds nothing when the tool carried no structured payload', () => {
    expect(afterToolEnd(undefined).currentTurn?.blocks.map((b) => b.kind)).toEqual(['text']);
  });
});
