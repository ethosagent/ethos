import type { Message } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  estimateMessagesChars,
  estimateMessageTokens,
  IMAGE_TOKEN_ESTIMATE,
} from '../context-engines/token-estimator';

function userMessage(content: Message['content']): Message {
  return { role: 'user', content } as Message;
}

describe('token estimator — image blocks', () => {
  it('counts an image block as the fixed per-image estimate', () => {
    const text = userMessage([{ type: 'text', text: 'abcd' }]);
    const withImage = userMessage([
      { type: 'text', text: 'abcd' },
      { type: 'image', mediaType: 'image/png', data: 'AAAA' },
    ]);
    expect(estimateMessageTokens(withImage) - estimateMessageTokens(text)).toBe(
      IMAGE_TOKEN_ESTIMATE,
    );
  });

  it('ignores the base64 length', () => {
    const small = userMessage([{ type: 'image', mediaType: 'image/png', data: 'AA' }]);
    const huge = userMessage([
      { type: 'image', mediaType: 'image/png', data: 'A'.repeat(2_000_000) },
    ]);
    expect(estimateMessageTokens(huge)).toBe(estimateMessageTokens(small));
    expect(estimateMessagesChars(huge)).toBe(estimateMessagesChars(small));
  });

  it('counts each image separately', () => {
    const two = userMessage([
      { type: 'image', mediaType: 'image/png', data: 'A' },
      { type: 'image', mediaType: 'image/jpeg', data: 'B' },
    ]);
    expect(estimateMessageTokens(two)).toBe(2 * IMAGE_TOKEN_ESTIMATE);
  });
});
