// One workspace root for the seed, the fake provider and `sandbox_inspect`
// (plan 08 Task 1.5.2, open question 5): workspace-root.ts.
import { describe, expect, it } from 'vitest';
import { createSeedEngine } from '../seed';
import { collectExec, createFakeSandboxProvider } from '../testing';
import { SANDBOX_WORKSPACE_ROOT } from '../workspace-root';

describe('SANDBOX_WORKSPACE_ROOT', () => {
  it('is /workspace, the seed clones under it and the fake starts in it', async () => {
    expect(SANDBOX_WORKSPACE_ROOT).toBe('/workspace');
    const seed = createSeedEngine({ url: 'https://git.example/r.git', ref: 'main' });
    expect(seed.options.dir).toBe(`${SANDBOX_WORKSPACE_ROOT}/repo`);
    const fake = createFakeSandboxProvider({ mode: 'filesystem' });
    const h = await fake.create({
      workspaceKey: 'goal:g',
      template: 't',
      cpu: 1,
      memoryMb: 512,
      egress: { mode: 'block', honoured: true },
      tags: {},
      backstopIdleMs: 1,
    });
    expect((await collectExec(fake.exec(h, 'pwd', { env: {} }))).stdout).toBe(
      `${SANDBOX_WORKSPACE_ROOT}\n`,
    );
  });
});
