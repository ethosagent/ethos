import type { ExecutionPosture, PersonalityConfig } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { renderCharacterSheet } from '../character-sheet';

// `sandboxNotRouted` (set by `buildExecutionPosture`, packages/wiring) is printed verbatim, so
// `ethos personality show` and the web sheet name the key that routes the personality into the
// configured cloud sandbox. Kept out of character-sheet.test.ts for the size gate.

const config: PersonalityConfig = { id: 'engineer', name: 'Engineer', toolset: ['terminal'] };
const posture = (extra: Partial<ExecutionPosture> = {}): ExecutionPosture => ({
  backend: 'docker',
  networkMode: 'none',
  memoryMb: 256,
  containerized: false,
  mounts: [],
  scratchPaths: ['/tmp'],
  dockerImageMissing: { message: 'Docker sandbox has no image configured.' },
  ...extra,
});

describe('character sheet — not routed to the configured sandbox', () => {
  it('prints the hint when the posture carries one', () => {
    const message =
      "personality 'engineer' is not routed to it; set execution.sandbox.for.engineer";
    const sheet = renderCharacterSheet(config, '# Engineer\n', {
      posture: posture({ sandboxNotRouted: { message } }),
      platform: 'linux',
    });
    expect(sheet).toContain(`- Sandbox:    ${message}`);
  });

  it('prints nothing about it otherwise', () => {
    const sheet = renderCharacterSheet(config, '# Engineer\n', {
      posture: posture(),
      platform: 'linux',
    });
    expect(sheet).not.toContain('- Sandbox:');
  });
});
