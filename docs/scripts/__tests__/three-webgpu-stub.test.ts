import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

// docs/plugins/three-webgpu-stub aliases `three/webgpu` to a class that only exports WebGPURenderer.
// This pins the other side: the installed three-render-objects (the version pnpm-workspace.yaml
// overrides to) must import exactly that name. An upgrade that imports more fails here.

function findDist(): string {
  // pnpm puts 3d-force-graph's dependencies next to its real directory.
  const gf = realpathSync(join(__dirname, '..', '..', 'node_modules', '3d-force-graph'));
  return join(realpathSync(join(dirname(gf), 'three-render-objects')), 'dist');
}

/** Names imported from `three/webgpu`, plus any namespace, default or dynamic use. */
function webgpuImports(source: string): { named: Set<string>; other: string[] } {
  const named = new Set<string>();
  const other: string[] = [];
  const re = /(?:import|export)\s*([^;'"]*?)\s*from\s*['"]three\/webgpu['"]/g;
  for (const m of source.matchAll(re)) {
    const clause = (m[1] ?? '').trim();
    const braces = /\{([^}]*)\}/.exec(clause);
    if (braces) {
      for (const part of (braces[1] ?? '').split(',')) {
        const name = part
          .trim()
          .split(/\s+as\s+/)[0]
          ?.trim();
        if (name) named.add(name);
      }
    }
    const rest = clause
      .replace(/\{[^}]*\}/, '')
      .replace(/,/g, '')
      .trim();
    if (rest) other.push(rest); // `* as X` or a default import
  }
  if (/import\(\s*['"]three\/webgpu['"]\s*\)|require\(\s*['"]three\/webgpu['"]\s*\)/.test(source)) {
    other.push('dynamic');
  }
  if (/import\s*['"]three\/webgpu['"]/.test(source)) other.push('side-effect');
  return { named, other };
}

describe('three/webgpu stub', () => {
  const dist = findDist();

  it('three-render-objects imports exactly { WebGPURenderer } from three/webgpu', () => {
    const files = ['three-render-objects.mjs', 'three-render-objects.js'].map((f) => join(dist, f));
    const present = files.filter((f) => existsSync(f));
    expect(present.length).toBeGreaterThan(0);
    const all = { named: new Set<string>(), other: [] as string[] };
    for (const f of present) {
      const r = webgpuImports(readFileSync(f, 'utf8'));
      for (const n of r.named) all.named.add(n);
      all.other.push(...r.other);
    }
    expect([...all.named]).toEqual(['WebGPURenderer']);
    expect(all.other).toEqual([]);
  });

  it('the mjs entry (the one the bundler resolves) does import three/webgpu', () => {
    const src = readFileSync(join(dist, 'three-render-objects.mjs'), 'utf8');
    expect(webgpuImports(src).named.has('WebGPURenderer')).toBe(true);
  });

  it('the stub exports WebGPURenderer and its constructor throws', async () => {
    const stub = await import('../../plugins/three-webgpu-stub/stub.js');
    expect(Object.keys(stub)).toEqual(['WebGPURenderer']);
    expect(() => new stub.WebGPURenderer()).toThrow(
      'three/webgpu is stubbed for the Ethos map: see docs/plugins/three-webgpu-stub',
    );
  });

  it('the importer detector sees extra names, namespaces and dynamic imports', () => {
    const r = webgpuImports(
      "import { WebGPURenderer, NodeMaterial as M } from 'three/webgpu';\nimport * as W from 'three/webgpu';\nawait import('three/webgpu');",
    );
    expect([...r.named].sort()).toEqual(['NodeMaterial', 'WebGPURenderer']);
    expect(r.other).toEqual(['* as W', 'dynamic']);
  });
});
