import type { BeforeToolCallPayload } from '@ethosagent/types';
import { findRiskyTitleWord, findRiskyWord } from './risk-lexicon';

/**
 * Structural match for `DangerPredicate` in packages/wiring/src/danger-predicate.ts
 * (extensions cannot import wiring). `null` means no approval needed; a string is the
 * reason shown on every approval surface.
 */
export type DesktopRiskPredicate = (payload: BeforeToolCallPayload) => Promise<string | null>;

/**
 * What the classifier needs from the session manager. The manager implements it
 * (plan 08 D13); the classifier never touches a channel itself.
 */
export interface DesktopRiskProbe {
  /**
   * OCR text of a 320x96 crop centred on (x, y) in image coordinates, clipped at the
   * screen edge. `null` when no desktop runs for the session.
   */
  ocrAround(sessionId: string, x: number, y: number): Promise<string | null>;
  /** Title of the active window, `null` when no desktop runs. Empty string for none. */
  activeWindowTitle(sessionId: string): Promise<string | null>;
  /** Whether a layer-2 injection hit armed rule 4 for this run (D14). */
  isGuarded(sessionId: string): boolean;
  /**
   * Called when a call is flagged: an approval is being asked for `toolCallId` (D17). The manager
   * keeps it until the tool executes (granted) or `after_tool_call` reports the refusal (denied).
   */
  markApprovalAsked?(toolCallId: string, reason: string): void;
}

/** Effects that gate by default (plan 08 O9). `submit` is deliberately absent. */
const GATED_EFFECTS: ReadonlySet<string> = new Set([
  'send',
  'pay',
  'delete',
  'install',
  'irreversible',
]);

const COMMIT_KEYS: ReadonlySet<string> = new Set([
  'return',
  'kp_enter',
  'enter',
  'space',
  'kp_space',
]);

type Point = { x: number; y: number };

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null
    ? Object.fromEntries(Object.entries(value))
    : {};
}

function asPoint(value: unknown): Point | null {
  const rec = asRecord(value);
  return typeof rec.x === 'number' &&
    typeof rec.y === 'number' &&
    Number.isFinite(rec.x) &&
    Number.isFinite(rec.y)
    ? { x: rec.x, y: rec.y }
    : null;
}

/**
 * A combo commits when its last token is Return/KP_Enter/Enter under any modifiers (shift, alt and
 * super + Return submit in some apps), or Space (activates a focused button; the bare-key form is
 * the reason this is only checked against a risky window title).
 */
function isCommitCombo(combo: string): boolean {
  const tokens = combo.toLowerCase().split('+');
  const last = tokens[tokens.length - 1] ?? '';
  return COMMIT_KEYS.has(last);
}

/** True for a reason produced by rules 2 or 3, which depend on the screen at the time. */
export function isScreenReason(reason: string): boolean {
  return reason.includes(' target reads ') || reason.includes(' commits in window ');
}

function keyCombos(keys: unknown): string[] {
  if (typeof keys === 'string') return keys.split(/\s+/).filter(Boolean);
  if (Array.isArray(keys)) return keys.filter((k): k is string => typeof k === 'string');
  return [];
}

/**
 * The desktop risk classifier (plan 08 D13). Plugged into `createDangerPredicate` through
 * `riskClassifiers` (packages/wiring/src/danger-predicate.ts). Rules, cheapest first:
 *   1. the model-declared `effect` is send, pay, delete, install or irreversible;
 *   4. the session is guarded (D14) and `effect` is not `none`;
 *   2. a click, the drop point of a drag, or the click point of a `type` with x and y lands on a
 *      risky word, from OCR of the crop;
 *   3. a commit key (Return, KP_Enter or Space under any modifiers) or `type` text containing a
 *      newline anywhere lands in a window whose title is risky.
 * The approval hook judges a whole tool batch before any call of it runs, so rules 2 and 3 are
 * judged on the pre-batch screen; `createDesktopScreenCheck` re-runs them just before each action.
 * Heuristic by design: icon-only buttons and non-English UI escape rules 2 and 3 (plan 08
 * Known limits). `effect: 'unknown'` (the native adapter, O9) is not gated by rule 1, so only
 * the OCR rules apply. Read-only tools and tools it does not know return `null` without
 * touching the probe. Pinned by src/__tests__/risk.test.ts.
 */
export function createDesktopRiskClassifier(probe: DesktopRiskProbe): DesktopRiskPredicate {
  const classify = createClassifier(probe);
  return async (payload) => {
    const reason = await classify(payload);
    if (reason !== null) probe.markApprovalAsked?.(payload.toolCallId, reason);
    return reason;
  };
}

function createClassifier(probe: DesktopRiskProbe): DesktopRiskPredicate {
  return async (payload) => {
    const { toolName, sessionId } = payload;
    const args = asRecord(payload.args);
    const effect = typeof args.effect === 'string' ? args.effect : 'unknown';
    const declared = `effect declared: ${effect}`;

    switch (toolName) {
      case 'desktop_click':
      case 'desktop_move':
      case 'desktop_drag':
      case 'desktop_scroll':
      case 'desktop_type':
      case 'desktop_key':
        break;
      default:
        return null;
    }

    if (GATED_EFFECTS.has(effect)) return `${toolName} declares effect '${effect}'`;
    if (effect !== 'none' && probe.isGuarded(sessionId)) {
      return `${toolName} in a guarded session: on-screen text looked like an injection (${declared})`;
    }

    return screenReason(probe, payload);
  };
}

/**
 * Rules 2 and 3 alone: the verdicts that depend on what is on the screen right now. Re-run by
 * `runAction` (src/tools/common.ts) under the agent lock immediately before the action, because the
 * approval hook judges a whole tool batch before any call of it executes (DSK-001): "click Compose,
 * type, ctrl+Return" in one batch is judged on the screen from before the click. Rules 1 and 4 read
 * only the arguments and the run state, so they are not repeated.
 */
export function createDesktopScreenCheck(probe: DesktopRiskProbe): DesktopRiskPredicate {
  return async (payload) => screenReason(probe, payload);
}

async function screenReason(
  probe: DesktopRiskProbe,
  payload: BeforeToolCallPayload,
): Promise<string | null> {
  const { toolName, sessionId } = payload;
  const args = asRecord(payload.args);
  const effect = typeof args.effect === 'string' ? args.effect : 'unknown';
  const declared = `effect declared: ${effect}`;

  // A click, the drop point of a drag, and the click `desktop_type` makes first via x and y.
  const clickPoint =
    toolName === 'desktop_click' || toolName === 'desktop_type'
      ? asPoint(args)
      : toolName === 'desktop_drag'
        ? asPoint(args.to)
        : null;
  if (clickPoint) {
    const text = await probe.ocrAround(sessionId, clickPoint.x, clickPoint.y);
    const word = text === null ? null : findRiskyWord(text);
    if (word !== null) return `${toolName} target reads '${word}' (${declared})`;
  }
  if (toolName === 'desktop_click' || toolName === 'desktop_drag') return null;

  const commits =
    toolName === 'desktop_type'
      ? typeof args.text === 'string' && /[\r\n]/.test(args.text)
      : toolName === 'desktop_key' && keyCombos(args.keys).some(isCommitCombo);
  if (!commits) return null;
  const title = await probe.activeWindowTitle(sessionId);
  const word = title === null ? null : findRiskyTitleWord(title);
  return word === null
    ? null
    : `${toolName} commits in window '${title}' (matches '${word}'; ${declared})`;
}
