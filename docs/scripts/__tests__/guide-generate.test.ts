import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { generateGuide } from '../generate-guide';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'guide-gen-'));
  dirs.push(root);
  for (const [rel, text] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, text);
  }
  return root;
}

const base = {
  'packages/core/package.json': JSON.stringify({ name: '@ethosagent/core', version: '1.0.0' }),
  '.archcheck/generated/graph.config.cjs':
    'module.exports = { layers: [{ layer: "core", match: "packages/core/src/**", mayImport: [], statement: "Core." }] };',
};

describe('B7 skeleton guard', () => {
  it('runs in skeleton mode when docs/guide/ is absent', () => {
    const out = generateGuide(repo(base));
    expect(out.skeleton).toBe(true);
    expect(out.graph.tour.chapters).toHaveLength(3);
  });
  it('fails when docs/guide/ exists but tour.yaml does not', () => {
    const root = repo({ ...base, 'docs/guide/guide.config.yaml': 'docs: []\n' });
    expect(() => generateGuide(root)).toThrow(/docs\/guide\/tour\.yaml/);
  });
});
