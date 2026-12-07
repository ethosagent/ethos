import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultRegistryPath, meshesDir } from '../index';
import { meshJournalPath } from '../journal';

// The mesh registry and journal follow ETHOS_STATE_DIR like every other state path
// (`@ethosagent/config` ethosDir); they used to hardcode ~/.ethos.
describe('mesh paths under ETHOS_STATE_DIR', () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.ETHOS_STATE_DIR;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.ETHOS_STATE_DIR;
    else process.env.ETHOS_STATE_DIR = saved;
  });

  it('meshesDir is <state>/meshes', () => {
    process.env.ETHOS_STATE_DIR = '/tmp/x';
    expect(meshesDir()).toBe('/tmp/x/meshes');
    expect(defaultRegistryPath()).toBe('/tmp/x/meshes/default/registry.json');
  });

  it('the journal is <state>/logs/mesh.jsonl', () => {
    process.env.ETHOS_STATE_DIR = '/tmp/x';
    expect(meshJournalPath()).toBe(join('/tmp/x', 'logs', 'mesh.jsonl'));
  });
});
