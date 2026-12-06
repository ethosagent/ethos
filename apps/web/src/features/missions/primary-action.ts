import type { MissionStatus } from '@ethosagent/web-contracts';

/**
 * What the one primary button on a mission does, from the server's verb (`renderMissionStatus`).
 * The page never composes its own verb: it maps the server's. `activate`, `pause` and `resume` are
 * the same RPCs the secondary controls call. Pinned by `pages/__tests__/missions-page.test.ts`.
 */
export type PrimaryAction =
  | { kind: 'activate' | 'pause' | 'resume' }
  | { kind: 'tab'; tab: 'ideas' | 'reports' | 'timeline' | 'charter' }
  | { kind: 'link'; to: string };

export function primaryAction(
  verb: NonNullable<MissionStatus['verb']>,
  personalityId: string,
): PrimaryAction {
  switch (verb) {
    case 'Start':
      return { kind: 'activate' };
    case 'Pause':
      return { kind: 'pause' };
    case 'Resume':
      return { kind: 'resume' };
    case 'Review ideas':
      return { kind: 'tab', tab: 'ideas' };
    case 'Review':
    case 'Pick a personality':
      return { kind: 'tab', tab: 'charter' };
    case 'Undo last':
      return { kind: 'tab', tab: 'timeline' };
    case 'Open settings':
      return { kind: 'link', to: '/settings/automation/missions' };
    case 'Answer':
      return { kind: 'link', to: `/p/${personalityId}/chat` };
    case 'New mission':
      return { kind: 'link', to: `/p/${personalityId}/missions` };
  }
}

/** The `data-mission-verb` the control carries: the CLI verb name for the three state changes. */
export function primaryVerbAttr(action: PrimaryAction): string {
  return action.kind === 'activate' || action.kind === 'pause' || action.kind === 'resume'
    ? action.kind
    : 'status';
}
