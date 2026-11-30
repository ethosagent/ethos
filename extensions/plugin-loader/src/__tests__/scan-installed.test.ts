// The disk scan records the id `PluginLoader` activates each plugin under (`loaderId`): a plugin
// directory's name, or `packagePluginId` for a node_modules package (plan 08 FIX A).

import { join } from 'node:path';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import { describe, expect, it } from 'vitest';
import { packagePluginId } from '../grants';
import { scanInstalledPlugins } from '../scan-installed';

const pkg = (name: string, id?: string) =>
  JSON.stringify({ name, version: '1.0.0', ethos: { type: 'plugin', ...(id ? { id } : {}) } });

describe('packagePluginId', () => {
  it('is ethos.id, else the name without its scope', () => {
    expect(packagePluginId('@acme/sandbox-x')).toBe('sandbox-x');
    expect(packagePluginId('plain')).toBe('plain');
    expect(packagePluginId('@acme/sandbox-x', 'Acme_Cloud')).toBe('Acme_Cloud');
  });
});

describe('scanInstalledPlugins loaderId', () => {
  it('is the directory name for a directory plugin and packagePluginId for a package', async () => {
    const storage = new InMemoryStorage();
    const plugins = '/data/plugins';
    await storage.mkdir(join(plugins, 'Acme.IO_co'));
    await storage.write(join(plugins, 'Acme.IO_co', 'package.json'), pkg('ethos-plugin-acme'));
    const nm = join(plugins, 'node_modules', '@acme');
    await storage.mkdir(join(nm, 'sandbox-x'));
    await storage.write(join(nm, 'sandbox-x', 'package.json'), pkg('@acme/sandbox-x'));
    await storage.mkdir(join(nm, 'declared'));
    await storage.write(join(nm, 'declared', 'package.json'), pkg('@acme/declared', 'Acme_Cloud'));
    const found = await scanInstalledPlugins({ userDir: '/data', storage });
    expect(Object.fromEntries(found.map((m) => [m.name, m.loaderId]))).toEqual({
      'ethos-plugin-acme': 'Acme.IO_co',
      '@acme/sandbox-x': 'sandbox-x',
      '@acme/declared': 'Acme_Cloud',
    });
  });
});
