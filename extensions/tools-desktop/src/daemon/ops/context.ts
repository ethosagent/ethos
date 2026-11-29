import { type DaemonDeps, OpError } from '../types';

export interface Ctx {
  deps: DaemonDeps;
  screen(): Promise<{ width: number; height: number }>;
}

export type Args = Record<string, unknown>;

export function createCtx(deps: DaemonDeps): Ctx {
  let cached: { width: number; height: number } | undefined;
  return {
    deps,
    async screen() {
      if (cached) return cached;
      const r = await deps.run('xdotool', ['getdisplaygeometry']);
      const m = /^(\d+) (\d+)/.exec(r.stdout.toString('utf8').trim());
      if (r.code !== 0 || !m) {
        throw new OpError('exec_failed', `xdotool getdisplaygeometry failed: ${r.stderr}`);
      }
      cached = { width: Number(m[1]), height: Number(m[2]) };
      return cached;
    },
  };
}

export function isRecord(v: unknown): v is Args {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function intArg(
  args: Args,
  key: string,
  opts: { min: number; max: number; fallback?: number },
): number {
  const v = args[key] ?? opts.fallback;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < opts.min || v > opts.max) {
    throw new OpError('input_invalid', `${key} must be an integer in ${opts.min}..${opts.max}`);
  }
  return v;
}

export function strArg(args: Args, key: string, opts: { min: number; max: number }): string {
  const v = args[key];
  if (typeof v !== 'string' || v.length < opts.min || v.length > opts.max || v.includes('\0')) {
    throw new OpError(
      'input_invalid',
      `${key} must be a string of ${opts.min}..${opts.max} characters without NUL`,
    );
  }
  return v;
}

export interface Point {
  x: number;
  y: number;
}

/** Integer pixel inside the screen, or `input_invalid`. Never clamped. */
export async function pointArg(ctx: Ctx, args: Args, xKey = 'x', yKey = 'y'): Promise<Point> {
  const { width, height } = await ctx.screen();
  return {
    x: intArg(args, xKey, { min: 0, max: width - 1 }),
    y: intArg(args, yKey, { min: 0, max: height - 1 }),
  };
}

const B64 = /^[A-Za-z0-9+/]*={0,2}$/;

export function decodeBase64(value: unknown, maxBytes: number): Buffer {
  if (typeof value !== 'string' || value.length % 4 !== 0 || !B64.test(value)) {
    throw new OpError('input_invalid', 'data must be base64');
  }
  const buf = Buffer.from(value, 'base64');
  if (buf.length > maxBytes) throw new OpError('too_large', `chunk exceeds ${maxBytes} bytes`);
  return buf;
}
