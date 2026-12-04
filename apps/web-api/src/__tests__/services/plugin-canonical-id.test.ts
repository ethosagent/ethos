// Plan 08 FIX A: `plugins.list` reports each plugin's canonical id, the one its providers and
// backends register under and the trust lists name, even when it differs from the disk `id`.

import { join } from 'node:path';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import { describe, expect, it } from 'vitest';
import { pluginCanonicalId } from '../../services/plugin-canonical-id';
import { PluginsService } from '../../services/plugins.service';

const dataDir = '/data';

describe('pluginCanonicalId', () => {
  it('canonicalises the live id, else the disk scan loaderId', () => {
    const disk = { id: 'ethos-plugin-x', loaderId: 'Acme.IO_co' };
    expect(pluginCanonicalId(disk, { id: 'Live_Id' })).toBe('live-id');
    expect(pluginCanonicalId(disk)).toBe('acme-io-co');
  });
});

describe('PluginsService.list — canonicalId', () => {
  it('is the canonical form of the install directory name, not the package name', async () => {
    const storage = new InMemoryStorage();
    const dir = join(dataDir, 'plugins', 'Acme.IO_co');
    await storage.mkdir(dir);
    await storage.write(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'ethos-plugin-acme', version: '1.0.0', ethos: { type: 'plugin' } }),
    );
    const { plugins } = await new PluginsService({ storage, dataDir }).list();
    expect(plugins.map((p) => [p.id, p.canonicalId])).toEqual([
      ['ethos-plugin-acme', 'acme-io-co'],
    ]);
  });
});
