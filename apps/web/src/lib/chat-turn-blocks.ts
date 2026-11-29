import type {
  AssistantTurn,
  CardBlock,
  ChatState,
  DesktopFrameBlock,
  HtmlBlock,
  ImageBlock,
  PdfBlock,
} from './chat-reducer';

// The reducer's turn-block helpers (sibling-block append, the `done` replay-defense comparison),
// pulled out of `chat-reducer.ts`, which is at its source-size baseline. Type-only import: no cycle at runtime.

/**
 * Append a sibling block to the last turn (currentTurn first, else last
 * assistant message) — where the tool that produced it was running.
 */
export function appendSiblingBlock(
  state: ChatState,
  sibling: ImageBlock | HtmlBlock | PdfBlock | CardBlock | DesktopFrameBlock,
): ChatState {
  if (state.currentTurn) {
    return {
      ...state,
      currentTurn: {
        ...state.currentTurn,
        blocks: [...state.currentTurn.blocks, sibling],
      },
    };
  }
  const lastIdx = state.messages.length - 1;
  const last = state.messages[lastIdx];
  if (last?.role === 'assistant') {
    const newMessages = [...state.messages];
    newMessages[lastIdx] = { ...last, blocks: [...last.blocks, sibling] };
    return { ...state, messages: newMessages };
  }
  return state;
}

/** Two turns match when they hold the same blocks — same kinds in order, same
 *  text, same artifact ids. Used by the `done` replay defense. Tool calls are
 *  deliberately absent: they are not blocks any more, and the live turn and its
 *  persisted twin must still match. */
export function turnsMatch(a: AssistantTurn, b: AssistantTurn): boolean {
  if (a.blocks.length !== b.blocks.length) return false;
  for (let i = 0; i < a.blocks.length; i++) {
    const x = a.blocks[i];
    const y = b.blocks[i];
    if (!x || !y) return false;
    if (x.kind !== y.kind) return false;
    if (x.kind === 'text' && y.kind === 'text' && x.content !== y.content) return false;
    if (x.kind === 'image' && y.kind === 'image' && x.toolCallId !== y.toolCallId) return false;
    if (x.kind === 'html' && y.kind === 'html' && x.toolCallId !== y.toolCallId) return false;
    if (x.kind === 'pdf' && y.kind === 'pdf' && x.toolCallId !== y.toolCallId) return false;
    if (x.kind === 'card' && y.kind === 'card' && x.toolCallId !== y.toolCallId) return false;
    if (x.kind === 'desktop_frame' && y.kind === 'desktop_frame' && x.toolCallId !== y.toolCallId)
      return false;
  }
  return true;
}
