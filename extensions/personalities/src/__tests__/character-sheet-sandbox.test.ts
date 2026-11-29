// The `## Execution` section for a cloud `sandbox` posture (plan 08 Task 0.2).
// Kept in its own file: character-sheet.test.ts is at its size ceiling.

import type { ExecutionPosture, PersonalityConfig } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { renderCharacterSheet } from '../character-sheet';

const config: PersonalityConfig = {
  id: 'engineer',
  name: 'Engineer',
  description: 'Writes code.',
  model: 'claude-sonnet-4-6',
  provider: 'anthropic',
  toolset: ['terminal'],
};

function sandboxPosture(extra: Partial<ExecutionPosture> = {}): ExecutionPosture {
  return {
    backend: 'sandbox',
    networkMode: 'none',
    memoryMb: 2048,
    containerized: false,
    mounts: [],
    scratchPaths: [],
    sandboxProvider: 'fake',
    ...extra,
  };
}

const render = (posture: ExecutionPosture): string =>
  renderCharacterSheet(config, '# Engineer\n', { posture, platform: 'linux' });

describe('character sheet: sandbox posture', () => {
  it('renders the posture, the provider and the region', () => {
    const sheet = render(sandboxPosture({ sandboxRegion: 'eu' }));
    expect(sheet).toMatch(/Posture:\s+sandbox \(cloud workspace\)/);
    expect(sheet).toContain('- Sandbox provider: fake');
    expect(sheet).toContain('- Sandbox region:   eu');
    expect(sheet).toContain('isolation is the provider’s, not Ethos’s');
  });

  it('says egress is not honoured, with the reason', () => {
    const sheet = render(
      sandboxPosture({
        egress: { mode: 'block', honoured: false, reason: 'fake cannot allow hostnames' },
      }),
    );
    expect(sheet).toContain('- Egress:     block (not honoured: fake cannot allow hostnames)');
  });

  it('renders the refusal verbatim, and the boundary row says exec tools are unavailable', () => {
    const sheet = render(
      sandboxPosture({
        sandboxRefused: { reason: 'unconfigured', message: 'No sandbox provider is configured.' },
      }),
    );
    expect(sheet).toContain('- No sandbox provider is configured.');
    expect(sheet).toContain('sandbox refused (unconfigured) — exec tools unavailable');
  });

  it('prints no region line when none is pinned', () => {
    expect(render(sandboxPosture())).not.toContain('Sandbox region');
  });
});
