import { createHash } from 'node:crypto';
import { OpError } from '../types';
import { type Args, type Ctx, intArg, isRecord } from './context';

export interface Region {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Frame {
  png: Buffer;
  width: number;
  height: number;
  sha256: string;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export async function regionArg(ctx: Ctx, args: Args): Promise<Region | undefined> {
  const raw = args.region;
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new OpError('input_invalid', 'region must be an object');
  const { width, height } = await ctx.screen();
  const x = intArg(raw, 'x', { min: 0, max: width - 1 });
  const y = intArg(raw, 'y', { min: 0, max: height - 1 });
  const w = intArg(raw, 'w', { min: 1, max: width });
  const h = intArg(raw, 'h', { min: 1, max: height });
  if (x + w > width || y + h > height) {
    throw new OpError('input_invalid', 'region extends past the screen');
  }
  return { x, y, w, h };
}

/**
 * Captures the root window with scrot into the container's tmpfs, reads it
 * back and removes it. scrot beat `import -window root` in the M0 spike
 * (40-90 ms vs 90-130 ms) but cannot stream PNG to stdout.
 */
export async function capture(ctx: Ctx, region?: Region): Promise<Frame> {
  const { run, fs, tmpDir } = ctx.deps;
  const path = `${tmpDir}/desktopd-shot.png`;
  const argv = ['-o'];
  if (region) argv.push('-a', `${region.x},${region.y},${region.w},${region.h}`);
  argv.push(path);
  const r = await run('scrot', argv);
  if (r.code !== 0) throw new OpError('exec_failed', `scrot exited ${r.code}: ${r.stderr}`);
  const png = await fs.readFile(path);
  await fs.unlink(path);
  if (png.length < 24 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new OpError('exec_failed', 'scrot did not produce a PNG');
  }
  return {
    png,
    width: png.readUInt32BE(16),
    height: png.readUInt32BE(20),
    sha256: createHash('sha256').update(png).digest('hex'),
  };
}

// Mirrors VISION_IMAGE_MAX_BYTES in packages/types/src/vision-limits.ts (desktopd is bundled
// standalone and cannot import it). Without a daemon-side cap a larger reply line makes the host
// channel shut down and kills the session.
const SCREENSHOT_MAX_BYTES = 5 * 1024 * 1024;

export async function screenshotOp(ctx: Ctx, args: Args): Promise<Record<string, unknown>> {
  const frame = await capture(ctx, await regionArg(ctx, args));
  if (frame.png.length > SCREENSHOT_MAX_BYTES) {
    throw new OpError(
      'too_large',
      `screenshot is ${frame.png.length} bytes, over the ${SCREENSHOT_MAX_BYTES} byte cap; request a smaller region`,
    );
  }
  return {
    mime: 'image/png',
    width: frame.width,
    height: frame.height,
    data: frame.png.toString('base64'),
    sha256: frame.sha256,
  };
}

export async function settleOp(ctx: Ctx, args: Args): Promise<Record<string, unknown>> {
  const pollMs = intArg(args, 'pollMs', { min: 20, max: 1000, fallback: 100 });
  const maxMs = intArg(args, 'maxMs', { min: 0, max: 10_000, fallback: 2000 });
  const { now, sleep } = ctx.deps;
  const start = now();
  let previous: string | undefined;
  let frames = 0;
  for (;;) {
    const frame = await capture(ctx);
    frames += 1;
    if (frame.sha256 === previous) {
      return { settled: true, waitedMs: now() - start, frames, sha256: frame.sha256 };
    }
    previous = frame.sha256;
    if (now() - start >= maxMs) {
      return { settled: false, waitedMs: now() - start, frames, sha256: frame.sha256 };
    }
    await sleep(pollMs);
  }
}
