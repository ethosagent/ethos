// Stand-in for `three/webgpu`. 3d-force-graph imports WebGPURenderer
// statically but only constructs it when `useWebGPU` is set, which the map
// never does. Aliasing the import to this class keeps ~175 KB gzip out of the
// map's 3D chunk (plan 09-graph-guide D2).
export class WebGPURenderer {}
