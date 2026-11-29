import { describe, expect, it } from 'vitest';
import { DESKTOP_NATIVE_DISABLED_MEMBERS, DESKTOP_NATIVE_MAP } from '../native-map';

const member = (name: string) => {
  const m = DESKTOP_NATIVE_MAP[name];
  if (!m) throw new Error(`no member ${name}`);
  return m;
};

describe('DESKTOP_NATIVE_MAP (plan 08 Task 7.1)', () => {
  it('maps clicks, with modifiers from text, and always declares effect unknown', () => {
    expect(member('left_click').tool).toBe('desktop_click');
    expect(member('left_click').mapArgs({ coordinate: [500, 300], text: 'ctrl+shift' })).toEqual({
      x: 500,
      y: 300,
      button: 'left',
      clicks: 1,
      modifiers: ['ctrl', 'shift'],
      effect: 'unknown',
    });
    expect(member('right_click').mapArgs({ coordinate: [1, 2] })).toMatchObject({
      button: 'right',
      clicks: 1,
    });
    expect(member('middle_click').mapArgs({ coordinate: [1, 2] })).toMatchObject({
      button: 'middle',
    });
    expect(member('double_click').mapArgs({ coordinate: [1, 2] })).toMatchObject({
      button: 'left',
      clicks: 2,
    });
    expect(member('triple_click').mapArgs({ coordinate: [1, 2] })).toMatchObject({ clicks: 3 });
  });

  it('leaves x and y out when a click has no coordinate, so the tool reports input_invalid', () => {
    const args = member('left_click').mapArgs({});
    expect(args).not.toHaveProperty('x');
    expect(args).not.toHaveProperty('y');
  });

  it('maps drag, move, scroll, type, key and wait', () => {
    expect(
      member('left_click_drag').mapArgs({ start_coordinate: [200, 300], coordinate: [600, 300] }),
    ).toEqual({ from: { x: 200, y: 300 }, to: { x: 600, y: 300 }, effect: 'unknown' });
    expect(member('mouse_move').mapArgs({ coordinate: [5, 6] })).toEqual({
      x: 5,
      y: 6,
      effect: 'unknown',
    });
    expect(
      member('scroll').mapArgs({
        coordinate: [500, 400],
        scroll_direction: 'down',
        scroll_amount: 3,
      }),
    ).toEqual({ x: 500, y: 400, direction: 'down', amount: 3, effect: 'unknown' });
    expect(member('type').mapArgs({ text: 'hi\n' })).toEqual({ text: 'hi\n', effect: 'unknown' });
    expect(member('key').mapArgs({ text: 'Tab', repeat: 4 })).toEqual({
      keys: 'Tab',
      repeat: 4,
      effect: 'unknown',
    });
    expect(member('key').mapArgs({ text: 'ctrl+s' })).toEqual({
      keys: 'ctrl+s',
      effect: 'unknown',
    });
    expect(member('wait').mapArgs({ duration: 2 })).toEqual({ seconds: 2, effect: 'unknown' });
  });

  it('maps the read-only members without an effect', () => {
    expect(member('screenshot')).toMatchObject({ tool: 'desktop_screenshot' });
    expect(member('screenshot').mapArgs({})).toEqual({});
    expect(member('zoom').mapArgs({ region: [0, 0, 10, 10] })).toEqual({ region: [0, 0, 10, 10] });
  });

  it('documents the members with no generic tool as disabled, not mapped', () => {
    expect([...DESKTOP_NATIVE_DISABLED_MEMBERS].sort()).toEqual([
      'cursor_position',
      'hold_key',
      'left_mouse_down',
      'left_mouse_up',
    ]);
    for (const m of DESKTOP_NATIVE_DISABLED_MEMBERS) expect(DESKTOP_NATIVE_MAP[m]).toBeUndefined();
  });

  it('inverts a generic call to the member that would have produced it (history replay)', () => {
    const pick = (tool: string, args: Record<string, unknown>) => {
      for (const [name, m] of Object.entries(DESKTOP_NATIVE_MAP)) {
        if (m.tool === tool && (m.matches?.(args) ?? true))
          return { name, input: m.unmapArgs(args) };
      }
      return null;
    };
    expect(pick('desktop_click', { x: 1, y: 2, button: 'right', effect: 'none' })).toEqual({
      name: 'right_click',
      input: { coordinate: [1, 2] },
    });
    expect(pick('desktop_click', { x: 1, y: 2, clicks: 2, modifiers: ['ctrl'] })).toEqual({
      name: 'double_click',
      input: { coordinate: [1, 2], text: 'ctrl' },
    });
    expect(pick('desktop_click', { x: 1, y: 2, effect: 'edit' })).toEqual({
      name: 'left_click',
      input: { coordinate: [1, 2] },
    });
    expect(
      pick('desktop_scroll', { x: 1, y: 2, direction: 'up', amount: 2, effect: 'none' }),
    ).toEqual({
      name: 'scroll',
      input: { coordinate: [1, 2], scroll_direction: 'up', scroll_amount: 2 },
    });
    expect(pick('desktop_key', { keys: 'Return', repeat: 1, effect: 'none' })).toEqual({
      name: 'key',
      input: { text: 'Return', repeat: 1 },
    });
    expect(
      pick('desktop_drag', { from: { x: 1, y: 2 }, to: { x: 3, y: 4 }, effect: 'none' }),
    ).toEqual({
      name: 'left_click_drag',
      input: { start_coordinate: [1, 2], coordinate: [3, 4] },
    });
    expect(pick('desktop_wait', { until: 'stable', effect: 'none' })).toMatchObject({
      name: 'wait',
    });
  });
});
