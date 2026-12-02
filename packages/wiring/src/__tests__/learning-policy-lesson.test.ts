// Experience flywheel B4 (H8): `learningPolicyFor` feeds `experience.promotion` to the resolver as
// `lessonPromotion`, only for an enabled flywheel and a listed personality. The resolver's rules
// are pinned by `extensions/learning-inbox/src/__tests__/auto-promotion-lesson.test.ts`.

import { InMemoryStorage } from '@ethosagent/storage-fs';
import type { PersonalityConfig } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import type { WiringConfig } from '../index';
import { learningPolicyFor } from '../learning-pipeline';

const configs: Record<string, PersonalityConfig> = {
  scout: { id: 'scout', name: 'Scout', evolution_approval_mode: 'auto' } as PersonalityConfig,
};
const personalities = { get: (id: string) => configs[id] };

async function lessonKnob(experience: WiringConfig['experience'], personalityId = 'scout') {
  const policy = learningPolicyFor({
    storage: new InMemoryStorage(),
    dataDir: '/ethos',
    personalities,
    autoApproveOverride: false,
    experience,
  });
  const out = await policy({ personalityId } as Parameters<typeof policy>[0]);
  return out.knobs.lessonPromotion;
}

describe('learningPolicyFor — lessonPromotion (D-4)', () => {
  it('absent experience block → the knob is unset, which resolves to review', async () => {
    expect(await lessonKnob(undefined)).toBeUndefined();
  });

  it('enabled and listed: carries experience.promotion', async () => {
    const base = { enabled: true, personalities: ['scout'] };
    expect(await lessonKnob({ ...base, promotion: 'auto' })).toBe('auto');
    expect(await lessonKnob({ ...base, promotion: 'review' })).toBe('review');
    expect(await lessonKnob(base)).toBe('review');
  });

  it('disabled flywheel or unlisted personality → review even when promotion is auto', async () => {
    expect(await lessonKnob({ enabled: false, personalities: ['scout'], promotion: 'auto' })).toBe(
      'review',
    );
    expect(await lessonKnob({ enabled: true, personalities: ['sage'], promotion: 'auto' })).toBe(
      'review',
    );
    expect(await lessonKnob({ enabled: true, promotion: 'auto' })).toBe('review');
  });
});
