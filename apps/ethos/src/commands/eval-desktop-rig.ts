// The real rig behind `ethos eval desktop` (plan 08 Task 8.2): builds an agent loop with wiring's own desktop
// composition switched off (that manager has no `--eval`), then hands it to `createDesktopEvalRig`
// (packages/wiring/src/eval-desktop.ts), which owns the eval-mode manager, the tools and the step store.
// Not unit-tested here (it needs Docker and a model): the command core is covered by eval-desktop.test.ts and
// the container path by extensions/eval-harness/src/desktop/__tests__/it/environment.it.test.ts.

import { execFile } from 'node:child_process';
import { type EthosConfig, ethosDir, resolveDesktop } from '@ethosagent/config';
import { EthosError } from '@ethosagent/types';
import { createDesktopEvalRig } from '@ethosagent/wiring';
import { releaseCommandRuntime } from '../lib/release-command-runtime';
import { logger } from '../logger';
import { createAgentLoop, getStorage } from '../wiring';
import type { DesktopEvalOptions, DesktopEvalRig } from './eval-desktop';

export async function makeDesktopEvalRig(
  options: DesktopEvalOptions,
  config: EthosConfig,
  readFixture: (src: string) => Promise<Uint8Array>,
): Promise<DesktopEvalRig> {
  const image = options.image ?? resolveDesktop(config.desktop).image;
  if (!image) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: 'ethos eval desktop needs the eval image ref',
      action:
        'Run `ethos desktop build-image --variant eval` and pass the printed ref with --image <ref>.',
    });
  }
  if (!(await dockerUp())) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: 'Docker is not available: the desktop evals run in containers',
      action: 'Start Docker and run the command again.',
    });
  }

  const runtime = await createAgentLoop({
    ...config,
    desktop: { ...config.desktop, enabled: false },
  });
  try {
    const rig = await createDesktopEvalRig({
      loop: runtime.loop,
      tools: runtime.toolRegistry,
      desktop: config.desktop,
      image,
      dataDir: ethosDir(),
      storage: getStorage(),
      log: logger,
      readFixture,
      personalityId: options.personality ?? config.personality,
    });
    return {
      runner: rig.runner,
      async close() {
        await rig.close();
        await releaseCommandRuntime(runtime, { label: 'eval desktop agent loop' });
      },
    };
  } catch (err) {
    await releaseCommandRuntime(runtime, { label: 'eval desktop agent loop' });
    throw err;
  }
}

function dockerUp(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile('docker', ['info'], { timeout: 10_000 }, (err) => resolve(err === null));
  });
}
