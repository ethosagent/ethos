import { describe, expect, it } from 'vitest';
import { tokenJaccard, tokenSet } from '../similarity';
import {
  APPROVAL_CONFIDENCE,
  CORRECTION_CONFIDENCE,
  correctionKey,
  detectApproval,
  detectCorrection,
  detectReversal,
  REVERSAL_CONFIDENCE,
} from '../text-signals';

describe('detectors', () => {
  it('"no, use pnpm" is a correction at 0.7', () => {
    const c = detectCorrection('no, use pnpm');
    expect(c?.confidence).toBe(CORRECTION_CONFIDENCE);
    expect(CORRECTION_CONFIDENCE).toBe(0.7);
    expect(c?.key).toBe(correctionKey('no, use pnpm'));
    expect(detectReversal('no, use pnpm')).toBeNull();
  });

  it('"No problem, thanks!" is approval, not correction', () => {
    expect(detectCorrection('No problem, thanks!')).toBeNull();
    expect(detectApproval('thanks!')?.confidence).toBe(APPROVAL_CONFIDENCE);
  });

  it('"No problem, thanks!" approval via allowlisted idiom', () => {
    // The idiom is skipped, then the remaining clause is checked for approval.
    expect(detectApproval('No problem, thanks!')).not.toBeNull();
  });

  it('prose that merely mentions "no" does not match', () => {
    expect(detectCorrection('is there no way to do this?')).toBeNull();
    expect(detectCorrection('there is no spoon')).toBeNull();
  });

  it('matches a correction clause after a comma, and "instead of" forms', () => {
    expect(detectCorrection('ok, no, use pnpm')).not.toBeNull();
    expect(detectCorrection('use yarn instead of npm')).not.toBeNull();
    expect(detectCorrection('please use pnpm not npm')).not.toBeNull();
    expect(detectCorrection('use pnpm instead')).not.toBeNull();
  });

  it('reversal wins over correction', () => {
    const r = detectReversal('actually you were right, use npm');
    expect(r?.confidence).toBe(REVERSAL_CONFIDENCE);
    expect(REVERSAL_CONFIDENCE).toBe(0.8);
    expect(detectCorrection('actually you were right, use npm')).toBeNull();
    expect(detectReversal('ignore my last correction')).not.toBeNull();
    expect(detectReversal('my bad')).not.toBeNull();
  });

  it('"perfect, that worked" is approval', () => {
    expect(detectApproval('perfect, that worked')?.confidence).toBe(0.7);
    expect(detectCorrection('perfect, that worked')).toBeNull();
  });

  it('evidence is redacted and capped at 200 chars', () => {
    const c = detectCorrection(
      `no, use this key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 ${'x'.repeat(300)}`,
    );
    expect(c?.evidence).not.toContain('sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789');
    expect(c?.evidence.length).toBeLessThanOrEqual(200);
    expect(detectApproval('thanks, mail me at bob@example.com')?.evidence).not.toContain(
      'bob@example.com',
    );
  });
});

describe('correctionKey', () => {
  it('is order/punctuation insensitive', () => {
    expect(correctionKey('No, use pnpm!')).toBe(correctionKey('use pnpm no'));
    expect(correctionKey('No, use pnpm!')).toMatch(/^[0-9a-f]{12}$/);
    expect(correctionKey('no, use pnpm')).not.toBe(correctionKey('no, use npm'));
  });
});

describe('tokenJaccard', () => {
  it('identical is 1, disjoint is 0, empty is 0', () => {
    expect(tokenJaccard('use pnpm here', 'use pnpm here')).toBe(1);
    expect(tokenJaccard('alpha beta', 'gamma delta')).toBe(0);
    expect(tokenJaccard('', '')).toBe(0);
    expect(tokenJaccard('alpha beta', 'beta gamma')).toBeCloseTo(1 / 3);
    expect(tokenSet('Use PNPM, use pnpm!').size).toBe(2);
  });
});
