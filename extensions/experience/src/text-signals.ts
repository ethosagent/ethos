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

export const EVIDENCE_MAX = 200;

// Every pattern is anchored at the start of a clause (D-7: precision over recall).
const CORRECTION_CLAUSE = [
  /^(no|nope)$/,
  /^(no|nope)(\s+-|\s*[\u2013\u2014:])/,
  /^(no|nope) ((that's|that is|it's|it is) (not|wrong|broken|incorrect)|it should be|wrong|not|don't|do not|use|stop|i said)\b/,
  /^(wrong|that's (not|wrong)|not quite|don't|do not|stop|i said|actually,? (use|it's|do))\b/,
  /^use \S+ (instead|not)\b/,
  /^instead of\b/,
];
const APPROVAL_CLAUSE = [/^(thanks|thank you|perfect|great|works|that worked|lgtm|nice)\b/];
const REVERSAL_CLAUSE = [
  /^(actually )?(you were|that was) right\b/,
  /^ignore (my|that) (last|correction)\b/,
  /^my (bad|mistake)\b/,
];

export interface TextSignals {
  correction: (TextSignalMatch & { key: string }) | null;
  approval: TextSignalMatch | null;
  reversal: TextSignalMatch | null;
}

/** Normalise once, split into clauses once, test every pattern family. */
function analyse(userText: string): { reversal: boolean; correction: boolean; approval: boolean } {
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
    approval: any(APPROVAL_CLAUSE),
  };
}

/** Redacted, length-capped evidence string; the one PII boundary for signal evidence. */
export function evidenceOf(text: string): string {
  return redactPii(redactString(text)).slice(0, EVIDENCE_MAX);
}

/** All three detectors in one pass over the message. */
export function detectAll(userText: string): TextSignals {
  const a = analyse(userText);
  const evidence = a.reversal || a.correction || a.approval ? evidenceOf(userText) : '';
  return {
    reversal: a.reversal ? { confidence: REVERSAL_CONFIDENCE, evidence } : null,
    correction: a.correction
      ? { confidence: CORRECTION_CONFIDENCE, evidence, key: correctionKey(userText) }
      : null,
    approval: a.approval ? { confidence: APPROVAL_CONFIDENCE, evidence } : null,
  };
}

export function detectReversal(userText: string): TextSignalMatch | null {
  return detectAll(userText).reversal;
}

export function detectCorrection(userText: string): (TextSignalMatch & { key: string }) | null {
  return detectAll(userText).correction;
}

export function detectApproval(userText: string): TextSignalMatch | null {
  return detectAll(userText).approval;
}

/** Lowercase, strip punctuation and stopwords, sort unique tokens, join by ' '; sha256[:12]. */
export function correctionKey(userText: string): string {
  const canonical = [...tokenSet(userText)].sort().join(' ');
  return createHash('sha256').update(canonical).digest('hex').slice(0, 12);
}
