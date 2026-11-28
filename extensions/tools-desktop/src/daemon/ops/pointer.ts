import { OpError } from '../types';
import { type Args, type Ctx, intArg, isRecord, pointArg } from './context';

// Map, not a plain object: `toString` / `__proto__` must not resolve through the prototype chain.
const BUTTONS = new Map<string, number>([
  ['left', 1],
  ['middle', 2],
  ['right', 3],
]);

const MODIFIERS = ['ctrl', 'alt', 'shift', 'super'];

/** Keys held around a click (`modifiers: ['ctrl']`); only these four, so no arbitrary keysym is typed. */
function modifiersArg(args: Args): string[] {
  const v = args.modifiers;
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > MODIFIERS.length) {
    throw new OpError('input_invalid', 'modifiers must be a list of ctrl, alt, shift, super');
  }
  return v.map((m) => {
    if (typeof m !== 'string' || !MODIFIERS.includes(m)) {
      throw new OpError('input_invalid', 'modifiers must be a list of ctrl, alt, shift, super');
    }
    return m;
  });
}

function buttonArg(args: Args): number {
  const v = args.button ?? 'left';
  if (typeof v === 'string') {
    const named = BUTTONS.get(v);
    if (named !== undefined) return named;
  }
  if (v === 1 || v === 2 || v === 3) return v;
  throw new OpError('input_invalid', 'button must be left, middle, right, 1, 2 or 3');
}

async function xdotool(ctx: Ctx, argv: string[]): Promise<void> {
  const r = await ctx.deps.run('xdotool', argv);
  if (r.code !== 0)
    throw new OpError('exec_failed', `xdotool ${argv[0]} exited ${r.code}: ${r.stderr}`);
}

// No `--sync`: xdotool's `mousemove --sync` waits for the pointer to move and hangs until the op
// timeout when it is already at the target (found in the M1 docker IT). Commands in one xdotool
// invocation run in order without it.
export async function pointerOp(ctx: Ctx, args: Args): Promise<Record<string, unknown>> {
  const action = args.action;
  if (action === 'move') {
    const p = await pointArg(ctx, args);
    await xdotool(ctx, ['mousemove', String(p.x), String(p.y)]);
  } else if (action === 'click') {
    const p = await pointArg(ctx, args);
    const count = intArg(args, 'count', { min: 1, max: 3, fallback: 1 });
    const button = buttonArg(args);
    const mods = modifiersArg(args);
    await xdotool(ctx, [
      ...mods.flatMap((m) => ['keydown', m]),
      'mousemove',
      String(p.x),
      String(p.y),
      'click',
      '--repeat',
      String(count),
      String(button),
      ...[...mods].reverse().flatMap((m) => ['keyup', m]),
    ]);
  } else if (action === 'down' || action === 'up') {
    await xdotool(ctx, [action === 'down' ? 'mousedown' : 'mouseup', String(buttonArg(args))]);
  } else {
    throw new OpError('input_invalid', 'action must be move, click, down or up');
  }
  return {};
}

export async function dragOp(ctx: Ctx, args: Args): Promise<Record<string, unknown>> {
  if (!isRecord(args.from) || !isRecord(args.to)) {
    throw new OpError('input_invalid', 'from and to must be {x,y} objects');
  }
  const from = await pointArg(ctx, args.from);
  const to = await pointArg(ctx, args.to);
  const mid = { x: Math.round((from.x + to.x) / 2), y: Math.round((from.y + to.y) / 2) };
  const at = (p: { x: number; y: number }) => ['mousemove', String(p.x), String(p.y)];
  // One xdotool process so the press, the intermediate motion and the release
  // stay in one X event stream. The midpoint wakes toolkits that ignore a
  // press-then-teleport drag.
  await xdotool(ctx, [
    ...at(from),
    'mousedown',
    '1',
    'sleep',
    '0.1',
    ...at(mid),
    'sleep',
    '0.05',
    ...at(to),
    'sleep',
    '0.1',
    'mouseup',
    '1',
  ]);
  return {};
}

export async function scrollOp(ctx: Ctx, args: Args): Promise<Record<string, unknown>> {
  const dy = intArg(args, 'dy', { min: -50, max: 50, fallback: 0 });
  const dx = intArg(args, 'dx', { min: -50, max: 50, fallback: 0 });
  if (dx === 0 && dy === 0) throw new OpError('input_invalid', 'scroll needs a non-zero dx or dy');
  if ((args.x === undefined) !== (args.y === undefined)) {
    throw new OpError('input_invalid', 'scroll position needs both x and y');
  }
  const argv: string[] = [];
  if (args.x !== undefined) {
    const p = await pointArg(ctx, args);
    argv.push('mousemove', String(p.x), String(p.y));
  }
  // X11 wheel buttons: 4 up, 5 down, 6 left, 7 right.
  if (dy !== 0) argv.push('click', '--repeat', String(Math.abs(dy)), dy > 0 ? '5' : '4');
  if (dx !== 0) argv.push('click', '--repeat', String(Math.abs(dx)), dx > 0 ? '7' : '6');
  await xdotool(ctx, argv);
  return {};
}
