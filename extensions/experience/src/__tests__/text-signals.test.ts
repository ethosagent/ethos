import { describe, expect, it } from 'vitest';
import { tokenJaccard, tokenSet } from '../similarity';
import {
  APPROVAL_CONFIDENCE,
  CORRECTION_CONFIDENCE,
  correctionKey,
  detectAll,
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

  it('"No problem, thanks!" is approval and not a correction', () => {
    expect(detectCorrection('No problem, thanks!')).toBeNull();
    expect(detectApproval('No problem, thanks!')?.confidence).toBe(APPROVAL_CONFIDENCE);
  });

  it.each([
    'No problem.',
    'No worries.',
    'no thanks.',
    'No problem, thanks!',
    'no idea what happened',
    'no big deal',
    'is there no way to do this?',
    'there is no spoon',
    'please use pnpm not npm',
    'write it with a loop instead of recursion',
    "no that's fine",
    'no-op is fine',
    'No-brainer, thanks',
    "No that's great",
    "no it's fine, thanks",
    'fix my mistake in the config',
  ])('not a correction: %s', (text) => {
    expect(detectCorrection(text)).toBeNull();
  });

  it.each([
    'No, use pnpm',
    'nope',
    "no it's not right",
    'No - use pnpm',
    "No \u2014 that's wrong",
    'no: use pnpm',
    'No - wrong file',
    'no it should be pnpm',
    'pre-commit, no it should be pnpm',
    "no that's wrong",
    'ok, no, use pnpm',
    'use yarn instead of npm',
    'use pnpm instead',
    'instead of that, run the tests',
    'actually, use pnpm',
    'Thanks. No, use pnpm',
  ])('correction: %s', (text) => {
    expect(detectCorrection(text)?.confidence).toBe(0.7);
  });

  it('a sentence with both approval and correction yields both', () => {
    expect(detectApproval('Thanks. No, use pnpm')).not.toBeNull();
    expect(detectCorrection('Thanks. No, use pnpm')).not.toBeNull();
  });

  it('reversal wins over correction', () => {
    const r = detectReversal('actually you were right, use npm');
    expect(r?.confidence).toBe(REVERSAL_CONFIDENCE);
    expect(REVERSAL_CONFIDENCE).toBe(0.8);
    expect(detectCorrection('actually you were right, use npm')).toBeNull();
  });

  it.each(['ignore my last correction', 'my bad', 'my mistake, use npm', 'that was right'])(
    'reversal: %s',
    (text) => {
      expect(detectReversal(text)).not.toBeNull();
    },
  );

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

describe('detectAll', () => {
  it('returns all three signals from one pass', () => {
    const all = detectAll('Thanks. No, use pnpm');
    expect(all.approval).not.toBeNull();
    expect(all.correction?.key).toBe(correctionKey('Thanks. No, use pnpm'));
    expect(all.reversal).toBeNull();
  });
});

describe('correctionKey', () => {
  it('is order/punctuation insensitive', () => {
    expect(correctionKey('No, use pnpm!')).toBe(correctionKey('use pnpm no'));
    expect(correctionKey('No, use pnpm!')).toMatch(/^[0-9a-f]{12}$/);
    expect(correctionKey('no, use pnpm')).not.toBe(correctionKey('no, use npm'));
  });

  it('key format is stable (stopword list is a storage contract)', () => {
    expect(correctionKey('no, use pnpm')).toBe('97b3983ea9f8');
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
