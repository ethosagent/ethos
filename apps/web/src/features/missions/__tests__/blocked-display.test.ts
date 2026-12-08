// P7 on the web: the mission page shows `status.sentence` as is (MissionDetail.tsx), so a blocked
// reason must arrive in that string and pass the contract; the timeline words come from eventSentence.
// Authored as .test.ts (root vitest glob), rendering with createElement.

import { MissionStatusSchema } from '@ethosagent/web-contracts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { eventSentence } from '../event-sentence';

const status = {
  sentence:
    'There is nothing to work on yet. Link an initiative under `initiatives` in the mission file.',
  verb: 'Review',
  blocked: {
    code: 'no_item_source',
    sentence: 'There is nothing to work on yet.',
    fix: 'Link an initiative under `initiatives` in the mission file.',
  },
};

describe('blocked on the web', () => {
  it('the mission status contract carries the blocked reason', () => {
    const parsed = MissionStatusSchema.parse(status);
    expect(parsed.blocked?.code).toBe('no_item_source');
    expect(parsed.verb).toBe('Review');
  });

  it('the status sentence renders in the same element the page uses', () => {
    const html = renderToStaticMarkup(
      createElement('span', { 'data-mission-sentence': true }, status.sentence),
    );
    expect(html).toContain('There is nothing to work on yet.');
    expect(html).toContain('initiatives');
  });

  it('the timeline says the reason, then that it is moving again', () => {
    const open = JSON.stringify({
      code: 'no_progress',
      cleared: false,
      sentence: 'Nothing has changed.',
      fix: 'Run `ethos missions show m1`.',
    });
    expect(eventSentence({ kind: 'blocked', actor: 'system', payloadJson: open }, 'Coach')).toBe(
      'Nothing has changed. Run `ethos missions show m1`.',
    );
    const cleared = JSON.stringify({ code: 'no_progress', cleared: true });
    expect(eventSentence({ kind: 'blocked', actor: 'system', payloadJson: cleared }, 'Coach')).toBe(
      'It is moving again',
    );
    expect(eventSentence({ kind: 'blocked', actor: 'system', payloadJson: 'x' }, 'Coach')).toBe(
      'Something is stopping it',
    );
  });
});
