import { createHash } from 'node:crypto';
import { redactPii, redactString } from '@ethosagent/safety-redact';
import { tokenSet } from './similarity';

export interface TextSignalMatch {
  confidence: number;
  evidence: string;
}

export const CORRECTION_CONFIDENCE = 0.7;
export const APPROVAL_CONFIDENCE = 0.7;
export const REVERSAL_CONFIDENCE = 0.8;

const EVIDENCE_MAX = 200;

/** Courtesy idioms that start with "no" but are not corrections (preflight M1). */
const NO_IDIOMS: readonly string[] = ['no problem', 'no worries', 'no thanks', 'no rush'];

const CORRECTION_CLAUSE =
  /^(no|nope|wrong|that's (not|wrong)|not quite|don't|do not|stop|i said|actually,? (use|it's|do))\b/;
const CORRECTION_ANYWHERE = [/\buse (\S+) (instead|not)\b/, /\binstead of\b/];
const APPROVAL_CLAUSE = /^(thanks|thank you|perfect|great|works|that worked|lgtm|nice)\b/;
const REVERSAL_PATTERNS = [
  /\b(actually )?(you were|that was) right\b/,
  /\bignore (my|that) (last|correction)\b/,
  /\bmy (bad|mistake)\b/,
];

/** Message start, plus each clause that follows a comma. */
function clauses(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .split(',')
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
}

function startsWithIdiom(clause: string): boolean {
  return NO_IDIOMS.some(
    (i) => clause === i || clause.startsWith(`${i} `) || clause.startsWith(`${i}!`),
  );
}

function evidenceOf(text: string): string {
  return redactPii(redactString(text)).slice(0, EVIDENCE_MAX);
}

export function detectReversal(userText: string): TextSignalMatch | null {
  const lower = userText.toLowerCase();
  if (!REVERSAL_PATTERNS.some((p) => p.test(lower))) return null;
  return { confidence: REVERSAL_CONFIDENCE, evidence: evidenceOf(userText) };
}

export function detectCorrection(userText: string): (TextSignalMatch & { key: string }) | null {
  if (detectReversal(userText)) return null;
  const lower = userText.toLowerCase().replace(/[’‘]/g, "'");
  const hit =
    clauses(userText).some((c) => !startsWithIdiom(c) && CORRECTION_CLAUSE.test(c)) ||
    CORRECTION_ANYWHERE.some((p) => p.test(lower));
  if (!hit) return null;
  return {
    confidence: CORRECTION_CONFIDENCE,
    evidence: evidenceOf(userText),
    key: correctionKey(userText),
  };
}

export function detectApproval(userText: string): TextSignalMatch | null {
  if (!clauses(userText).some((c) => APPROVAL_CLAUSE.test(c))) return null;
  return { confidence: APPROVAL_CONFIDENCE, evidence: evidenceOf(userText) };
}

/** Lowercase, strip punctuation and stopwords, sort unique tokens, join by ' '; sha256[:12]. */
export function correctionKey(userText: string): string {
  const canonical = [...tokenSet(userText)].sort().join(' ');
  return createHash('sha256').update(canonical).digest('hex').slice(0, 12);
}
