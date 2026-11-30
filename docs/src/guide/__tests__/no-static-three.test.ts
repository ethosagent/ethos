import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Structural guards for the client bundle (plan D1, D3, T4):
//  1. `three` and `3d-force-graph` appear only in Scene3D.tsx and scene-objects.ts,
//     and only through `import(` or `import type`.
//  3. A client file may not import anything that resolves outside docs/src, or
//     `../../scripts/guide/build` would leak zod. node_modules packages are fine.
//  2. zod never reaches the browser: nothing under docs/src may import `zod`
//     except guide/schema.ts, and nothing may import guide/schema except as
//     `import type` (the generator under docs/scripts is outside docs/src).
// Test files are not bundled, so rule 2 skips `__tests__`; rule 1 covers them
// too, except this file, which holds the fixtures as strings.

const here = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(here, '../..'); // docs/src
const SCHEMA = join(SRC, 'guide', 'schema');
const THREE_OWNERS = [
  join('components', 'Guide', 'Scene3D.tsx'),
  join('components', 'Guide', 'scene-objects.ts'),
];

interface ImportRef {
  spec: string;
  typeOnly: boolean;
  dynamic: boolean;
}

/** Every module specifier in a source file. Comments are stripped first. */
export function findImports(source: string): ImportRef[] {
  const src = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const out: ImportRef[] = [];
  const statement = /\b(import|export)\s+(type\s+)?(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  for (const m of src.matchAll(statement)) {
    out.push({ spec: m[3] ?? '', typeOnly: m[2] !== undefined, dynamic: false });
  }
  for (const m of src.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    out.push({ spec: m[1] ?? '', typeOnly: false, dynamic: true });
  }
  for (const m of src.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    out.push({ spec: m[1] ?? '', typeOnly: false, dynamic: false });
  }
  return out;
}

const isThree = (spec: string) =>
  /^(three|3d-force-graph)(\/|$)/.test(spec) || spec.startsWith('three-');

/** A bare 'three' / '3d-force-graph' string anywhere (a require shim, a variable specifier). */
const THREE_STRING = /['"`](three|3d-force-graph)(\/[^'"`]*)?['"`]/;

/**
 * Where a specifier points on disk, extension stripped: relative paths and Docusaurus's `@site/`
 * alias. null for a bare package name (node_modules). `./schema.ts` and `./schema` are the same.
 */
function resolveSpec(file: string, spec: string): string | null {
  const bare = spec.replace(/\.(tsx?|jsx?|mjs|cjs)$/, '');
  if (bare.startsWith('.')) return resolve(dirname(file), bare);
  if (bare.startsWith('@site/')) return resolve(SRC, '..', bare.slice('@site/'.length));
  return null;
}

/** Violations for one file. `rel` is the path relative to docs/src. */
export function violations(rel: string, source: string): string[] {
  const out: string[] = [];
  const isTest = rel.split(sep).includes('__tests__');
  const file = resolve(SRC, rel);
  const imports = findImports(source);

  // Rule 1: three
  const owner = THREE_OWNERS.includes(rel);
  for (const i of imports.filter((x) => isThree(x.spec))) {
    if (!owner) out.push(`${rel}: imports '${i.spec}' (only Scene3D.tsx and scene-objects.ts may)`);
    else if (!i.typeOnly && !i.dynamic)
      out.push(`${rel}: static import of '${i.spec}' (use import() or import type)`);
  }
  if (!owner && THREE_STRING.test(source) && !imports.some((x) => isThree(x.spec))) {
    out.push(`${rel}: mentions 'three' or '3d-force-graph' as a string`);
  }

  // Rule 2: zod
  if (!isTest) {
    for (const i of imports) {
      if (/^zod(\/|$)/.test(i.spec) && file !== `${SCHEMA}.ts`) {
        out.push(
          `${rel}: imports '${i.spec}' (zod belongs to guide/schema.ts and docs/scripts only)`,
        );
      }
      const target = resolveSpec(file, i.spec);
      if (target === null) continue; // a node_modules package
      if (target !== SRC && !target.startsWith(`${SRC}${sep}`)) {
        out.push(
          `${rel}: imports '${i.spec}', which resolves outside docs/src (a client must not reach docs/scripts or zod through it)`,
        );
      } else if (target === SCHEMA && !i.typeOnly) {
        out.push(
          `${rel}: non-type import of guide/schema (use "import type", or ./kinds for the const tables)`,
        );
      }
    }
  }
  return out;
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === 'node_modules' ? [] : walk(p);
    return /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
}

describe('docs/src keeps three.js and zod out of the shared bundle', () => {
  const files = walk(SRC)
    .map((f) => relative(SRC, f))
    .filter((f) => f !== join('guide', '__tests__', 'no-static-three.test.ts'));

  it('scans the real tree (guards against a path typo making the walk empty)', () => {
    expect(files).toContain(join('guide', 'schema.ts'));
    expect(files).toContain(join('guide', 'kinds.ts'));
    expect(files.length).toBeGreaterThan(10);
  });

  it('has no violations in docs/src', () => {
    const found = files.flatMap((rel) => violations(rel, readFileSync(join(SRC, rel), 'utf8')));
    expect(found).toEqual([]);
  });
});

describe('the scanner itself (it must fail on what it forbids)', () => {
  const guide = join('components', 'Guide');

  it('fails on a static three import anywhere', () => {
    expect(violations(join(guide, 'GuideApp.tsx'), "import * as THREE from 'three';")).toHaveLength(
      1,
    );
    expect(
      violations(join('pages', 'x.tsx'), "import { y } from 'three/examples/jsm/z.js';"),
    ).toHaveLength(1);
    expect(violations(join(guide, 'GuideApp.tsx'), "import G from '3d-force-graph';")).toHaveLength(
      1,
    );
    expect(
      violations(join(guide, 'GuideApp.tsx'), "import x from 'three-forcegraph';"),
    ).toHaveLength(1);
  });

  it('fails on a dynamic or type import of three outside the two owner files', () => {
    expect(
      violations(join(guide, 'GuideApp.tsx'), "const m = await import('three');"),
    ).toHaveLength(1);
    expect(
      violations(join(guide, 'GuideApp.tsx'), "import type { Scene } from 'three';"),
    ).toHaveLength(1);
  });

  it('fails on three smuggled in as a string or a require', () => {
    expect(violations(join(guide, 'x.ts'), "const name = 'three'; load(name);")).toHaveLength(1);
    expect(violations(join(guide, 'x.ts'), "const t = require('three');")).toHaveLength(1);
  });

  it('allows import() and import type of three in the two owner files only', () => {
    for (const owner of ['Scene3D.tsx', 'scene-objects.ts']) {
      const rel = join(guide, owner);
      expect(violations(rel, "const THREE = await import('three');")).toEqual([]);
      expect(violations(rel, "const { default: G } = await import('3d-force-graph');")).toEqual([]);
      expect(violations(rel, "import type { Object3D } from 'three';")).toEqual([]);
      expect(violations(rel, "import * as THREE from 'three';")).toHaveLength(1);
      expect(violations(rel, "import G from '3d-force-graph';")).toHaveLength(1);
    }
  });

  it('ignores a comment that names three', () => {
    expect(
      violations(
        join(guide, 'GuideApp.tsx'),
        '// loads three lazily, see Scene3D\nexport const a = 1;',
      ),
    ).toEqual([]);
  });

  it('fails on a non-type import of guide/schema from the client (zod leak)', () => {
    expect(
      violations(
        join(guide, 'DetailPanel.tsx'),
        "import { GraphSchema } from '../../guide/schema';",
      ),
    ).toHaveLength(1);
    expect(
      violations(join('guide', 'state.ts'), "import { EDGE_LABELS } from './schema';"),
    ).toHaveLength(1);
    expect(violations(join('guide', 'state.ts'), "export * from './schema';")).toHaveLength(1);
    expect(
      violations(join('pages', 'guide.tsx'), "import { GraphSchema } from '../guide/schema';"),
    ).toHaveLength(1);
  });

  it('fails on importing zod from the client', () => {
    expect(violations(join('guide', 'state.ts'), "import { z } from 'zod';")).toHaveLength(1);
    expect(violations(join(guide, 'GuideApp.tsx'), "import { z } from 'zod/v4';")).toHaveLength(1);
  });

  it('allows import type of guide/schema and the zod-free ./kinds tables', () => {
    expect(
      violations(
        join(guide, 'DetailPanel.tsx'),
        "import type { Graph } from '../../guide/schema';",
      ),
    ).toEqual([]);
    expect(
      violations(join('guide', 'state.ts'), "import type { Graph, GraphNode } from './schema';"),
    ).toEqual([]);
    expect(violations(join('guide', 'state.ts'), "import { EDGE_LABELS } from './kinds';")).toEqual(
      [],
    );
    expect(
      violations(join('guide', 'generated', 'graph.ts'), "import type { Graph } from '../schema';"),
    ).toEqual([]);
  });

  it('fails on an import that resolves outside docs/src (zod leak through the generator)', () => {
    expect(
      violations(
        join(guide, 'GuideApp.tsx'),
        "import { build } from '../../../scripts/guide/build';",
      ),
    ).toHaveLength(1);
    expect(
      violations(join('pages', 'guide.tsx'), "import { x } from '@site/scripts/guide/build';"),
    ).toHaveLength(1);
    expect(
      violations(join('guide', 'state.ts'), "import { x } from '../../static/data.json';"),
    ).toHaveLength(1);
    expect(violations(join('guide', 'state.ts'), "import { x } from './kinds';")).toEqual([]);
    expect(violations(join(guide, 'GuideApp.tsx'), "import { y } from 'react';")).toEqual([]);
    expect(
      violations(join(guide, 'GuideApp.tsx'), "import { y } from '@docusaurus/Link';"),
    ).toEqual([]);
    expect(
      violations(join(guide, 'GuideApp.tsx'), "import { y } from '@site/src/guide/kinds';"),
    ).toEqual([]);
  });

  it('strips .ts/.tsx/.js before comparing to the schema path', () => {
    expect(violations(join('guide', 'state.ts'), "import { X } from './schema.ts';")).toHaveLength(
      1,
    );
    expect(violations(join('guide', 'state.ts'), "import { X } from './schema.js';")).toHaveLength(
      1,
    );
    expect(
      violations(join(guide, 'GuideApp.tsx'), "import { X } from '@site/src/guide/schema.ts';"),
    ).toHaveLength(1);
    expect(
      violations(join(guide, 'GuideApp.tsx'), "import { X } from '@site/src/guide/schema';"),
    ).toHaveLength(1);
    expect(
      violations(
        join(guide, 'GuideApp.tsx'),
        "import type { X } from '@site/src/guide/schema.ts';",
      ),
    ).toEqual([]);
  });

  it('allows schema.ts itself to import zod, and a test to import schema', () => {
    expect(
      violations(join('guide', 'schema.ts'), "import { z } from 'zod';\nexport * from './kinds';"),
    ).toEqual([]);
    expect(
      violations(
        join('guide', '__tests__', 'schema.test.ts'),
        "import { GraphSchema } from '../schema';",
      ),
    ).toEqual([]);
  });
});
