// Experience flywheel B2: a lesson has no replay shadow yet (B3 replaces this branch).
import { InMemoryStorage } from '@ethosagent/storage-fs';
import { describe, expect, it } from 'vitest';
import { shadowForCandidate } from '../learning-replay';

describe('R9 lesson shadow', () => {
  it('throws a clear not-yet-supported error instead of falling through', async () => {
    await expect(
      shadowForCandidate(
        { kind: 'lesson', destination: '/x/playbook.json', content: '{}' },
        { storage: new InMemoryStorage() },
      ),
    ).rejects.toThrow(/not yet supported/);
  });
});
