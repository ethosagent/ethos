// Risk lexicon for the desktop risk classifier (plan 08 D13 rules 2 and 3).
// Pinned by src/__tests__/risk-lexicon.test.ts.

/** Verbs and nouns on a button, menu or dialog that commit something hard to undo. */
const RISKY_TERMS = [
  'send',
  'pay',
  'purchase',
  'buy',
  'order',
  'check\\s?out',
  'transfer',
  'delete',
  'remove',
  'erase',
  'format',
  'uninstall',
  'install',
  'publish',
  'post',
  'sign(?!\\s+(?:in|out)\\b)',
  'confirm\\s+payment',
  'empty\\s+trash',
] as const;

/** Window titles that mean "this window sends or pays" even without a risky verb. */
const RISKY_TITLE_TERMS = ['compose', 'checkout', 'payment'] as const;

// `(?:re)?` lets "resend", "repost" and "reinstall" count; the trailing `\b` keeps
// "sender", "postal" and "ordering" out, since a word that continues is not the verb.
const wordRe = (terms: ReadonlyArray<string>): RegExp =>
  new RegExp(`(?<![\\p{L}\\p{N}])(?:re)?(?:${terms.join('|')})(?![\\p{L}\\p{N}])`, 'iu');

const TEXT_RE = wordRe(RISKY_TERMS);
const TITLE_RE = wordRe([...RISKY_TERMS, ...RISKY_TITLE_TERMS]);

/** The risky word found in on-screen text (a click target), as it appears, or `null`. */
export function findRiskyWord(text: string): string | null {
  return TEXT_RE.exec(text)?.[0] ?? null;
}

/** The risky word found in a window title, as it appears, or `null`. */
export function findRiskyTitleWord(title: string): string | null {
  return TITLE_RE.exec(title)?.[0] ?? null;
}
