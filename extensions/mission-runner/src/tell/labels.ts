import type { MissionLevel, MissionMode } from '@ethosagent/types';

/**
 * How level and mode read to a person (plan missions, "One status sentence": the control never
 * shows `L0`–`L4` or the word YOLO). The CLI `show`, the web detail and the web charter editor
 * render these strings; the stored values stay numbers and `standard | yolo`. Task 1.10's
 * `renderMissionStatus` reads the same table. Pinned by `__tests__/mission-runtime-view.test.ts`
 * ("level and mode labels").
 */
export const LEVEL_LABELS: Readonly<Record<MissionLevel, { label: string; means: string }>> = {
  0: { label: 'Plans only', means: 'Nothing is shipped.' },
  1: { label: 'Opens pull requests', means: 'You merge.' },
  2: { label: 'Merges when checks are green', means: 'A revert is kept.' },
  3: { label: 'Deploys, and rolls back', means: 'A bad deploy rolls back.' },
  4: {
    label: 'Can create and spend, inside the cap',
    means: 'Every irreversible class is still listed.',
  },
};

export const MODE_LABELS: Readonly<Record<MissionMode, { label: string; means: string }>> = {
  standard: { label: 'Asks you', means: 'A question parks one item. The rest continues.' },
  yolo: { label: 'Decides without asking', means: 'You can undo afterwards. Limits still refuse.' },
};
