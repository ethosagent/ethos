// Task 2.5 review F5: `ethos missions` composes its standalone runtime WITH the loaded config, which
// is what makes the sandbox posture and the coding-agent check real for a level 1 mission
// (createStandaloneMissions' `config`, pinned by packages/wiring/src/__tests__/mission-surface-ports.test.ts).
// This census pins that the CLI passes it.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('runMissions', () => {
  it('passes the loaded config to createStandaloneMissions', () => {
    const src = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '..', 'missions.ts'),
      'utf8',
    );
    const call = /createStandaloneMissions\(\{([\s\S]*?)\n {2}\}\);/.exec(src)?.[1] ?? '';
    expect(call).toMatch(/^\s*config,\s*$/m);
  });
});
