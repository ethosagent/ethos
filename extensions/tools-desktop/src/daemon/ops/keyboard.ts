import { parseKeyCombo } from '../keysym';
import { OpError } from '../types';
import { type Args, type Ctx, strArg } from './context';

export const MAX_TYPE_CHARS = 2000;

async function xdotool(ctx: Ctx, argv: string[]): Promise<void> {
  const r = await ctx.deps.run('xdotool', argv, { timeoutMs: 30_000 });
  if (r.code !== 0)
    throw new OpError('exec_failed', `xdotool ${argv[0]} exited ${r.code}: ${r.stderr}`);
}

export async function typeOp(ctx: Ctx, args: Args): Promise<Record<string, unknown>> {
  const text = strArg(args, 'text', { min: 1, max: MAX_TYPE_CHARS });
  // `--` ends xdotool's option parsing, so text that starts with "-" is typed, not parsed.
  await xdotool(ctx, ['type', '--delay', '12', '--', text]);
  return { typed: text.length };
}

export async function keyOp(ctx: Ctx, args: Args): Promise<Record<string, unknown>> {
  const parsed = parseKeyCombo(strArg(args, 'combo', { min: 1, max: 200 }));
  if (!parsed.ok) throw new OpError('input_invalid', parsed.error);
  await xdotool(ctx, ['key', '--clearmodifiers', '--', ...parsed.argv]);
  return {};
}
