// Stand-in for `three/webgpu`. three-render-objects imports WebGPURenderer
// statically but only constructs it when `useWebGPU` is set, which the map
// never does. Aliasing the import to this class keeps ~175 KB gzip out of the
// map's 3D chunk (plan 09-graph-guide D2).
//
// It fails loudly: if a future upgrade constructs the renderer, or imports any other name from
// `three/webgpu`, nothing is silently wrong. A new import is caught at build time by the plugin's
// `exportsPresence: 'error'` and by docs/scripts/__tests__/three-webgpu-stub.test.ts.
//
// Remove this stub (and the plugin) when 3d-force-graph is bumped past 1.80.x and the map either
// needs WebGPU or the new three-render-objects no longer imports `three/webgpu`.
export class WebGPURenderer {
  constructor() {
    throw new Error(
      'three/webgpu is stubbed for the Ethos map: see docs/plugins/three-webgpu-stub',
    );
  }
}
