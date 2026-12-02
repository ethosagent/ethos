/**
 * Key-format contract: correctionKey hashes tokens filtered by this list, so
 * changing it changes every stored correction key. Pinned in text-signals.test.ts.
 */
const STOPWORDS: ReadonlySet<string> = new Set([
  'a',
  'an',
  'the',
  'and',
  'or',
  'to',
  'of',
  'in',
  'on',
  'is',
  'it',
  'be',
  'for',
  'that',
  'this',
  'with',
  'you',
  'i',
  'we',
  'please',
]);

/** Lowercase, strip punctuation, drop stopwords, dedupe. */
export function tokenSet(text: string): ReadonlySet<string> {
  const tokens = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 0 && !STOPWORDS.has(t));
  return new Set(tokens);
}

/** Jaccard similarity of two token sets in [0, 1]. Two empty sets score 0. */
export function jaccardSets(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter += 1;
  return inter / (a.size + b.size - inter);
}

/** Token Jaccard similarity in [0, 1]. */
export function tokenJaccard(a: string, b: string): number {
  return jaccardSets(tokenSet(a), tokenSet(b));
}
