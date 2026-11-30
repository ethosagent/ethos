/**
 * Aliases `three/webgpu` to a one-line stub so the /guide 3D chunk does not
 * pull three's WebGPU build. Safe because 3d-force-graph only constructs
 * `WebGPURenderer` when `useWebGPU` is passed, and the map never passes it.
 * The alias is exact (`$`), so other `three/*` entry points are untouched.
 *
 * Both webpack and Rspack honour `resolve.alias` from `configureWebpack`.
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
      };
    },
  };
}
