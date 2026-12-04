// The canonical plugin id `plugins.list` reports for the Settings trust pickers (plan 08 FIX A):
// the id the plugin loader ACTIVATES a plugin under, canonicalised. That id prefixes its
// `<pluginId>/<name>` sandbox providers and execution backends (`qualifyCanonicalPluginName`,
// packages/plugin-sdk), so it is the one a trust list must name. The disk scan's `id`
// (`ethos.id` ?? package name) can differ from it, so this reads the loader's own id: the live
// manifest's when this process loaded the plugin, else the disk scan's `loaderId`
// (extensions/plugin-loader/src/scan-installed.ts). Pinned by
// `__tests__/services/plugin-canonical-id.test.ts`.

import type { InstalledPluginManifest } from '@ethosagent/plugin-loader';
import { canonicalPluginId } from '@ethosagent/types';

/** The canonical id a plugin's providers and backends register under; `''` when it has none. */
export function pluginCanonicalId(
  disk: Pick<InstalledPluginManifest, 'id' | 'loaderId'>,
  live?: Pick<InstalledPluginManifest, 'id'>,
): string {
  return canonicalPluginId(live?.id ?? disk.loaderId ?? disk.id);
}
