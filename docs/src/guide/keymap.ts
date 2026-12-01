// Global keys for /guide (D5 "Keyboard"). One table, one listener in GuideApp.

export type KeyAction =
  | 'focusSearch'
  | 'startTour'
  | 'tourNext'
  | 'tourBack'
  | 'zoomIn'
  | 'zoomOut'
  | 'fit'
  | 'reset'
  | 'toggleDepth'
  | 'showHints'
  | 'esc';

export interface KeyEventLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  /** `KeyboardEvent.target`; narrowed here, so callers pass the event as is. */
  target?: unknown;
}

/** True when keystrokes belong to a text field. */
export function isTypingTarget(target: unknown): boolean {
  if (typeof target !== 'object' || target === null) return false;
  const tag =
    'tagName' in target && typeof target.tagName === 'string' ? target.tagName.toLowerCase() : '';
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  return 'isContentEditable' in target && target.isContentEditable === true;
}

export function keyAction(event: KeyEventLike, ctx: { tourRunning: boolean }): KeyAction | null {
  const { key } = event;
  const command = event.ctrlKey === true || event.metaKey === true;
  const typing = isTypingTarget(event.target);

  if (key === 'Escape') return 'esc'; // Esc clears the search box from inside it.
  if (command && key.toLowerCase() === 'k' && event.altKey !== true) return 'focusSearch';
  if (typing || command || event.altKey === true) return null;

  switch (key) {
    case '/':
      return 'focusSearch';
    case 't':
    case 'T':
      return ctx.tourRunning ? null : 'startTour';
    case 'ArrowRight':
    case ']':
      return ctx.tourRunning ? 'tourNext' : null;
    case 'ArrowLeft':
    case '[':
      return ctx.tourRunning ? 'tourBack' : null;
    case '+':
    case '=':
      return 'zoomIn';
    case '-':
    case '_':
      return 'zoomOut';
    case '0':
      return 'fit';
    case 'r':
    case 'R':
      return 'reset';
    case 'd':
    case 'D':
      return 'toggleDepth';
    case '?':
      return 'showHints';
    default:
      return null;
  }
}
