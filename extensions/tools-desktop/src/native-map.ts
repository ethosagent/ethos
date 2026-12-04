// ---------------------------------------------------------------------------
// Anthropic computer toolset (`computer_toolset_20260801`) member -> generic desktop tool map
// (plan 08 Task 7.1, D1). Pure data: llm-anthropic receives it from wiring
// (packages/wiring/src/index.ts) and never imports this package, so neither extension imports
// the other. Pinned by src/__tests__/native-map.test.ts.
//
// Every mapped action call carries `effect: 'unknown'`: the member schemas have no effect field,
// so the model never declares one. The danger predicate then applies only the OCR rules (risk.ts,
// `createDesktopRiskClassifier`) and the guarded-session rule; see plan 08 Known limits.
// A mapped call is run by the generic tool, so the tool validates the args: a click without a
// `coordinate` (Anthropic: "click at the cursor") has no x/y and comes back as `input_invalid`,
// as does a `wait` longer than the generic tool's 30 s.
// ---------------------------------------------------------------------------

export interface DesktopNativeMember {
  /** The generic desktop tool a call of this member runs. */
  tool: string;
  /** Member input -> generic tool args. */
  mapArgs(input: Record<string, unknown>): Record<string, unknown>;
  /** History replay: whether this member is the one that would produce `args`. Absent means always. */
  matches?(args: Record<string, unknown>): boolean;
  /** History replay: generic args -> member input. Lossy where the member has no field. */
  unmapArgs(args: Record<string, unknown>): Record<string, unknown>;
}

/** Members with no generic tool. The provider sends them `enabled: false`, so the model cannot call them. */
export const DESKTOP_NATIVE_DISABLED_MEMBERS: readonly string[] = [
  'cursor_position',
  'hold_key',
  'left_mouse_down',
  'left_mouse_up',
];

const UNKNOWN = { effect: 'unknown' } as const;

function coord(v: unknown): { x?: number; y?: number } {
  if (!Array.isArray(v) || v.length !== 2) return {};
  const [x, y] = v;
  return typeof x === 'number' && typeof y === 'number' ? { x, y } : {};
}

function pair(args: Record<string, unknown>): { coordinate?: [number, number] } {
  const { x, y } = args;
  return typeof x === 'number' && typeof y === 'number' ? { coordinate: [x, y] } : {};
}

function modifiers(text: unknown): { modifiers?: string[] } {
  if (typeof text !== 'string') return {};
  const list = text.split('+').filter((m) => m !== '');
  return list.length > 0 ? { modifiers: list } : {};
}

function modifierText(args: Record<string, unknown>): { text?: string } {
  const m = args.modifiers;
  return Array.isArray(m) && m.length > 0 ? { text: m.join('+') } : {};
}

function click(button: 'left' | 'middle' | 'right', clicks: 1 | 2 | 3): DesktopNativeMember {
  return {
    tool: 'desktop_click',
    mapArgs: (i) => ({
      ...coord(i.coordinate),
      button,
      clicks,
      ...modifiers(i.text),
      ...UNKNOWN,
    }),
    matches: (a) =>
      clicks === 1
        ? (a.button ?? 'left') === button && (a.clicks ?? 1) === 1
        : a.clicks === clicks && (a.button ?? 'left') === 'left',
    unmapArgs: (a) => ({ ...pair(a), ...modifierText(a) }),
  };
}

/**
 * Insertion order is the replay order: the first member whose `matches` accepts a stored generic
 * call wins, so the catch-all `left_click` is last among the click members.
 */
export const DESKTOP_NATIVE_MAP: Readonly<Record<string, DesktopNativeMember>> = {
  screenshot: { tool: 'desktop_screenshot', mapArgs: () => ({}), unmapArgs: () => ({}) },
  zoom: {
    tool: 'desktop_zoom',
    mapArgs: (i) => ({ region: i.region }),
    unmapArgs: (a) => ({ region: a.region }),
  },
  double_click: click('left', 2),
  triple_click: click('left', 3),
  right_click: { ...click('right', 1), matches: (a) => a.button === 'right' },
  middle_click: { ...click('middle', 1), matches: (a) => a.button === 'middle' },
  left_click: { ...click('left', 1), matches: () => true },
  left_click_drag: {
    tool: 'desktop_drag',
    mapArgs: (i) => {
      const from = coord(i.start_coordinate);
      const to = coord(i.coordinate);
      return { from, to, ...UNKNOWN };
    },
    unmapArgs: (a) => {
      const point = (v: unknown): [number, number] | undefined => {
        if (typeof v !== 'object' || v === null) return undefined;
        const { x, y } = Object.fromEntries(Object.entries(v));
        return typeof x === 'number' && typeof y === 'number' ? [x, y] : undefined;
      };
      return { start_coordinate: point(a.from), coordinate: point(a.to) };
    },
  },
  mouse_move: {
    tool: 'desktop_move',
    mapArgs: (i) => ({ ...coord(i.coordinate), ...UNKNOWN }),
    unmapArgs: (a) => pair(a),
  },
  scroll: {
    tool: 'desktop_scroll',
    mapArgs: (i) => ({
      ...coord(i.coordinate),
      direction: i.scroll_direction,
      amount: i.scroll_amount,
      ...UNKNOWN,
    }),
    unmapArgs: (a) => ({
      ...pair(a),
      scroll_direction: a.direction,
      scroll_amount: a.amount,
    }),
  },
  type: {
    tool: 'desktop_type',
    mapArgs: (i) => ({ text: i.text, ...UNKNOWN }),
    // A generic `desktop_type` with x/y also clicked first; the member has no coordinate.
    unmapArgs: (a) => ({ text: a.text }),
  },
  key: {
    tool: 'desktop_key',
    mapArgs: (i) => ({
      keys: i.text,
      ...(i.repeat !== undefined ? { repeat: i.repeat } : {}),
      ...UNKNOWN,
    }),
    unmapArgs: (a) => ({ text: a.keys, ...(a.repeat !== undefined ? { repeat: a.repeat } : {}) }),
  },
  wait: {
    tool: 'desktop_wait',
    mapArgs: (i) => ({ seconds: i.duration, ...UNKNOWN }),
    // `until: 'stable'` has no member field; replay it as a short wait.
    unmapArgs: (a) => ({ duration: typeof a.seconds === 'number' ? a.seconds : 1 }),
  },
};
