// Plan 05 D1: `shadowForCandidate` for a `variant` candidate (R10).

import { join } from 'node:path';
import { serializeVariantContent } from '@ethosagent/learning-inbox';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import { describe, expect, it } from 'vitest';
import { shadowForCandidate } from '../learning-replay';

const DIR = '/ethos/personalities/scout';

describe('R10 variant shadow', () => {
  it('shadowForCandidate builds every file, hidden (null) for remove', async () => {
    const content = serializeVariantContent({
      variantId: 'v1',
      runId: null,
      baseVariantId: null,
      heldout: null,
      op: null,
      files: [
        { rel: 'toolset.yaml', action: 'write', content: 'tools:\n  - read_file\n', baseHash: 'x' },
        { rel: 'skills/old.md', action: 'remove', baseHash: 'y' },
        { rel: 'SOUL.md', action: 'write', content: '# Core\nc\n', baseHash: 'z' },
      ],
    });
    const shadows = await shadowForCandidate(
      { kind: 'variant', destination: DIR, content },
      { storage: new InMemoryStorage() },
    );
    expect(shadows).toEqual([
      { path: join(DIR, 'SOUL.md'), content: '# Core\nc\n' },
      { path: join(DIR, 'skills/old.md'), content: null },
      { path: join(DIR, 'toolset.yaml'), content: 'tools:\n  - read_file\n' },
    ]);
  });

  it('refuses malformed variant content', async () => {
    await expect(
      shadowForCandidate(
        { kind: 'variant', destination: DIR, content: '{' },
        { storage: new InMemoryStorage() },
      ),
    ).rejects.toThrow(/variant/);
  });
});
