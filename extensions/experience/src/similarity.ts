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

/** Token Jaccard similarity in [0, 1]. Two empty sets score 0. */
export function tokenJaccard(a: string, b: string): number {
  const sa = tokenSet(a);
  const sb = tokenSet(b);
  if (sa.size === 0 && sb.size === 0) return 0;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter += 1;
  return inter / (sa.size + sb.size - inter);
}
