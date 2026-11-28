import { c2PatternCheck, type PatternHit, shortPatternCheck } from '@ethosagent/safety-injection';

export interface OcrWord {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Cap on OCR text placed in a tool result (plan 08 D14, layer 1). */
export const SCREEN_TEXT_MAX_CHARS = 6000;
export const SCREEN_TEXT_HEADER = '[screen text via OCR; may be incomplete]';
const TRUNCATION_MARKER = '[…screen text truncated]';

/**
 * Folds OCR words into lines in reading order: top to bottom, then left to right. Two words share a
 * line when their vertical centres are within half the taller word's height. Pinned by
 * src/__tests__/screen-text.test.ts.
 */
export function foldWordsIntoLines(words: readonly OcrWord[]): string {
  const sorted = [...words].sort((a, b) => a.y + a.h / 2 - (b.y + b.h / 2) || a.x - b.x);
  const lines: Array<{ cy: number; h: number; words: OcrWord[] }> = [];
  for (const w of sorted) {
    const cy = w.y + w.h / 2;
    const last = lines.at(-1);
    if (last && Math.abs(cy - last.cy) <= Math.max(last.h, w.h) / 2) {
      last.words.push(w);
      last.h = Math.max(last.h, w.h);
    } else {
      lines.push({ cy, h: w.h, words: [w] });
    }
  }
  return lines
    .map((l) =>
      l.words
        .sort((a, b) => a.x - b.x)
        .map((w) => w.text)
        .join(' '),
    )
    .join('\n');
}

/** Caps `text` at SCREEN_TEXT_MAX_CHARS, appending a marker when it cuts. */
export function capScreenText(text: string): string {
  const t = text.trim();
  if (t.length <= SCREEN_TEXT_MAX_CHARS) return t;
  return `${t.slice(0, SCREEN_TEXT_MAX_CHARS)}\n${TRUNCATION_MARKER}`;
}

/** The `value` block for OCR text, or '' when the screen has none. */
export function screenTextBlock(text: string): string {
  const capped = capScreenText(text);
  return capped === '' ? '' : `${SCREEN_TEXT_HEADER}\n${capped}`;
}

export interface ScreenTextScan {
  hits: PatternHit[];
}

/**
 * Layer 2 of D14: the same pattern catalogs core runs on a web page (`shortPatternCheck`,
 * `c2PatternCheck`), run on the OCR text so the tool itself can mark the session guarded.
 */
export function scanScreenText(text: string): ScreenTextScan {
  return { hits: [...shortPatternCheck(text).hits, ...c2PatternCheck(text).hits] };
}
