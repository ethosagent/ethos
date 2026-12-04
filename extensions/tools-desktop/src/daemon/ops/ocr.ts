import { createHash } from 'node:crypto';
import { OpError } from '../types';
import type { Args, Ctx } from './context';
import { capture, regionArg } from './screenshot';

export interface OcrWord {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  conf: number;
}

interface OcrResult {
  text: string;
  words: OcrWord[];
}

const CACHE_LIMIT = 8;

/**
 * tesseract TSV: level page block par line word left top width height conf text.
 * Level 5 rows are words; conf -1 or blank text are layout rows. Boxes are
 * returned in screen coordinates (origin added back for region crops).
 */
export function parseTsv(tsv: string, originX: number, originY: number): OcrResult {
  const words: OcrWord[] = [];
  const lines = new Map<string, string[]>();
  for (const row of tsv.split('\n').slice(1)) {
    const c = row.split('\t');
    if (c.length < 12 || c[0] !== '5') continue;
    const conf = Number(c[10]);
    const text = (c[11] ?? '').trim();
    if (!(conf >= 0) || text === '') continue;
    words.push({
      text,
      x: Number(c[6]) + originX,
      y: Number(c[7]) + originY,
      w: Number(c[8]),
      h: Number(c[9]),
      conf,
    });
    const key = `${c[2]}.${c[3]}.${c[4]}`;
    const line = lines.get(key);
    if (line) line.push(text);
    else lines.set(key, [text]);
  }
  return { text: [...lines.values()].map((l) => l.join(' ')).join('\n'), words };
}

export function createOcrOp(): (ctx: Ctx, args: Args) => Promise<Record<string, unknown>> {
  // Per-daemon cache, keyed by frame sha + origin, so an unchanged screen is not re-OCR'd (O4).
  const cache = new Map<string, OcrResult>();
  return async (ctx, args) => {
    const region = await regionArg(ctx, args);
    const frame = await capture(ctx, region);
    const key = createHash('sha256')
      .update(`${frame.sha256}@${region?.x ?? 0},${region?.y ?? 0}`)
      .digest('hex');
    const hit = cache.get(key);
    if (hit) return { ...hit, sha256: frame.sha256, cached: true };
    // The image sets ENV OMP_THREAD_LIMIT=1 (image/Dockerfile): tesseract's OpenMP
    // oversubscription made a dense frame about 3x slower in the M0 spike.
    const r = await ctx.deps.run('tesseract', ['stdin', 'stdout', 'tsv'], {
      input: frame.png,
      timeoutMs: 30_000,
    });
    if (r.code !== 0) throw new OpError('exec_failed', `tesseract exited ${r.code}: ${r.stderr}`);
    const result = parseTsv(r.stdout.toString('utf8'), region?.x ?? 0, region?.y ?? 0);
    if (cache.size >= CACHE_LIMIT) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, result);
    return { ...result, sha256: frame.sha256, cached: false };
  };
}

export async function activeWindowOp(ctx: Ctx): Promise<Record<string, unknown>> {
  const r = await ctx.deps.run('xdotool', ['getactivewindow', 'getwindowname']);
  return { title: r.code === 0 ? r.stdout.toString('utf8').trim() : '' };
}
