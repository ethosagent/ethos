/**
 * Aliases `three/webgpu` to a small stub so the /guide 3D chunk does not
 * pull three's WebGPU build. Safe because three-render-objects only constructs
 * `WebGPURenderer` when `useWebGPU` is passed, and the map never passes it. The stub
 * throws if it is ever constructed (stub.js).
 * The alias is exact (`$`), so other `three/*` entry points are untouched.
 *
 * Guard rails against a future upgrade:
 *   - docs/scripts/__tests__/three-webgpu-stub.test.ts asserts the pinned three-render-objects
 *     imports exactly `{ WebGPURenderer }` from `three/webgpu`.
 *   - `exportsPresence: 'error'` (below) makes the bundler fail the build if that module imports a
 *     name the stub does not export. Without it a missing export is only a warning.
 *
 * Both webpack and Rspack honour `resolve.alias` and `module.rules[].parser` from
 * `configureWebpack`.
 *
 * Remove when 3d-force-graph is bumped past 1.80.x (see the overrides in pnpm-workspace.yaml).
 */

import { join } from 'node:path';
import type { LoadContext, Plugin } from '@docusaurus/types';

export default function threeWebgpuStubPlugin(context: LoadContext): Plugin<unknown> {
  return {
    name: 'ethos-three-webgpu-stub',
    configureWebpack() {
      return {
        resolve: {
          alias: {
            'three/webgpu$': join(context.siteDir, 'plugins/three-webgpu-stub/stub.js'),
          },
        },
        module: {
          rules: [
            {
              test: /three-render-objects[\\/]dist[\\/]three-render-objects\.mjs$/,
              parser: { exportsPresence: 'error' },
            },
          ],
        },
      };
    },
  };
}
