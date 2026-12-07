// MSN-004: Unicode format characters (bidi overrides, zero-width) cannot reach an owner-approval
// text or model text unmarked. Enforcers: `approvalText` (act/approval-text.ts), `Text` and
// `oneLine` (think/model-text.ts), `flat` (tell/question-rows.ts).
import { describe, expect, it } from 'vitest';
import { approvalText } from '../act/approval-text';
import { flat } from '../tell/question-rows';
import { oneLine, Text } from '../think/model-text';

const RLO = '‮';
const ZWSP = '​';

describe('format characters (MSN-004)', () => {
  it.each([RLO, ZWSP])('approvalText quotes and escapes U+%s in an argument', (ch) => {
    const text = approvalText({
      toolName: 'terminal',
      reason: 'why',
      args: { command: `rm ${ch}-rf build` },
      argsSha: 'abcdef0123456789',
    });
    expect(text).not.toContain(ch);
    expect(text).toContain(`\\u{${ch.codePointAt(0)?.toString(16)}}`);
  });

  it('approvalText turns a format character in the reason into a space', () => {
    const text = approvalText({
      toolName: 'terminal',
      reason: `a${RLO}b`,
      args: {},
      argsSha: 'abcdef0123456789',
    });
    expect(text).not.toContain(RLO);
  });

  it.each([RLO, ZWSP])('model Text refuses and oneLine replaces U+%s', (ch) => {
    expect(Text(50).safeParse(`ab${ch}cd`).success).toBe(false);
    expect(oneLine(`ab${ch}cd`, 50)).toBe('ab cd');
  });

  it.each([RLO, ZWSP])('a card line flattens U+%s', (ch) => {
    expect(flat(`ab${ch}cd`)).toBe('ab cd');
  });
});
