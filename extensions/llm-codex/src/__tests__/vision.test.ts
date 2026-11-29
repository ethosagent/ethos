import { describe, expect, it } from 'vitest';
import { CodexProvider } from '../index';
import { toResponsesInput } from '../responses-adapter';

const make = (model: string) => new CodexProvider({ model, getAccessToken: async () => 'tok' });

describe('CodexProvider vision', () => {
  it('reports image vision for gpt-5.6-luna (verified live 2026-11-28)', () => {
    const p = make('gpt-5.6-luna');
    expect(p.supportsVision).toEqual({ images: true, documents: false });
    expect(p.capabilities.visionImages).toBe(true);
  });

  it('leaves unverified models without image vision', () => {
    const p = make('gpt-6-sol');
    expect(p.supportsVision).toEqual({ images: false, documents: false });
    expect(p.capabilities.visionImages).toBe(false);
  });

  it('serializes an image block to the Responses input_image shape', () => {
    expect(
      toResponsesInput([
        {
          role: 'user',
          content: [
            { type: 'text', text: 'What color?' },
            { type: 'image', mediaType: 'image/png', data: 'AAAA' },
          ],
        },
      ]),
    ).toEqual([
      { role: 'user', content: 'What color?' },
      { role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] },
    ]);
  });
});
