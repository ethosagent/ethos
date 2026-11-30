// The one plugin-id rule (plan 08, FIX A): `canonicalPluginId` maps every raw id the plugin loader
// produces to the form provider names, trust lists and the Settings picker all use.

import { describe, expect, it } from 'vitest';
import {
  canonicalPluginId,
  PLUGIN_ID_RE,
  PLUGIN_PROVIDER_NAME_RE,
  pluginIdError,
} from '../plugin-id';

describe('canonicalPluginId', () => {
  it.each([
    // Already canonical: unchanged.
    ['acme', 'acme'],
    ['sandbox-example', 'sandbox-example'],
    ['tools-zerodha', 'tools-zerodha'],
    ['a--b', 'a--b'],
    ['acme-', 'acme-'],
    ['0day', '0day'],
    // Raw ids the loader can produce: directory names, ethos.id, npm names.
    ['Acme.IO_co', 'acme-io-co'],
    ['Acme', 'acme'],
    ['acme.io', 'acme-io'],
    ['acme_co', 'acme-co'],
    ['@acme/sandbox-x', 'acme-sandbox-x'],
    ['ethos-plugin-sandbox-example', 'ethos-plugin-sandbox-example'],
    ['my plugin', 'my-plugin'],
    ['__init__', 'init-'],
    ['-lead', 'lead'],
    ['café', 'caf-'],
    // Nothing canonical left.
    ['', ''],
    ['___', ''],
    ['@/', ''],
  ])('%j -> %j', (raw, canonical) => {
    expect(canonicalPluginId(raw)).toBe(canonical);
  });

  it('caps at 64 and always yields a PLUGIN_ID_RE match or empty', () => {
    expect(canonicalPluginId('x'.repeat(100))).toBe('x'.repeat(64));
    for (const raw of ['Acme.IO_co', '@a/b', 'A'.repeat(80), '.x', 'x.']) {
      const id = canonicalPluginId(raw);
      expect(PLUGIN_ID_RE.test(id)).toBe(true);
      expect(canonicalPluginId(id)).toBe(id);
    }
  });
});

describe('pluginIdError', () => {
  it('accepts a canonical id and names the canonical form of a raw one', () => {
    expect(pluginIdError('acme-io-co')).toBeNull();
    expect(pluginIdError('Acme.IO_co')).toBe(
      "must be a plugin id like 'acme' (lowercase, digits, '-'); its canonical form is 'acme-io-co'",
    );
    expect(pluginIdError('___')).toBe("must be a plugin id like 'acme' (lowercase, digits, '-')");
  });
});

describe('PLUGIN_PROVIDER_NAME_RE', () => {
  it('accepts a bare built-in or <canonical plugin id>/<name>, nothing else', () => {
    for (const ok of ['e2b', 'fly-machines', 'acme/cloud', 'acme-io-co/cloud']) {
      expect(PLUGIN_PROVIDER_NAME_RE.test(ok)).toBe(true);
    }
    for (const bad of ['Acme/cloud', 'acme.io/cloud', 'acme_co/cloud', 'acme/Cloud', 'a/b/c']) {
      expect(PLUGIN_PROVIDER_NAME_RE.test(bad)).toBe(false);
    }
    expect(PLUGIN_PROVIDER_NAME_RE.test(`${'a'.repeat(65)}/cloud`)).toBe(false);
  });
});
