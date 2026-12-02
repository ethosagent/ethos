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

// Every pattern is anchored at the start of a clause (D-7: precision over recall).
const CORRECTION_CLAUSE = [
  /^(no|nope)$/,
  /^(no|nope) (that's|that is|it's|it is|wrong|not|don't|do not|use|stop|i said)\b/,
  /^(wrong|that's (not|wrong)|not quite|don't|do not|stop|i said|actually,? (use|it's|do))\b/,
  /^use \S+ (instead|not)\b/,
  /^instead of\b/,
];
const APPROVAL_CLAUSE = /^(thanks|thank you|perfect|great|works|that worked|lgtm|nice)\b/;
const REVERSAL_CLAUSE = [
  /^(actually )?(you were|that was) right\b/,
  /^ignore (my|that) (last|correction)\b/,
  /^my (bad|mistake)\b/,
];

interface Analysis {
  reversal: boolean;
  correction: boolean;
  approval: boolean;
}

/** Normalise once, split into clauses once, test every pattern family. */
function analyse(userText: string): Analysis {
  const clauses = userText
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\bactually,\s*/g, 'actually ')
    .split(/[,.;!?\n]+/)
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
  const any = (ps: readonly RegExp[]) => clauses.some((c) => ps.some((p) => p.test(c)));
  const reversal = any(REVERSAL_CLAUSE);
  return {
    reversal,
    // A reversal neutralises a correction in the same message.
    correction: !reversal && any(CORRECTION_CLAUSE),
    approval: any([APPROVAL_CLAUSE]),
  };
}

function evidenceOf(text: string): string {
  return redactPii(redactString(text)).slice(0, EVIDENCE_MAX);
}

export function detectReversal(userText: string): TextSignalMatch | null {
  if (!analyse(userText).reversal) return null;
  return { confidence: REVERSAL_CONFIDENCE, evidence: evidenceOf(userText) };
}

export function detectCorrection(userText: string): (TextSignalMatch & { key: string }) | null {
  if (!analyse(userText).correction) return null;
  return {
    confidence: CORRECTION_CONFIDENCE,
    evidence: evidenceOf(userText),
    key: correctionKey(userText),
  };
}

export function detectApproval(userText: string): TextSignalMatch | null {
  if (!analyse(userText).approval) return null;
  return { confidence: APPROVAL_CONFIDENCE, evidence: evidenceOf(userText) };
}

/** Lowercase, strip punctuation and stopwords, sort unique tokens, join by ' '; sha256[:12]. */
export function correctionKey(userText: string): string {
  const canonical = [...tokenSet(userText)].sort().join(' ');
  return createHash('sha256').update(canonical).digest('hex').slice(0, 12);
}
