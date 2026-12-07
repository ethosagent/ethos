// `missions/settings` and `missions/settingsSave` (plan missions Task 1.9). Split out of
// missions-rpc.test.ts; the harness is in missions-rpc-fixtures.ts.

import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FsStorage } from '@ethosagent/storage-fs';
import {
  MISSIONS_SETTINGS_FIELD_KEYS,
  MissionsSettingsOutputSchema,
  MissionsSettingsSaveOutputSchema,
} from '@ethosagent/web-contracts';
import { saveMissionsSettings } from '@ethosagent/wiring';
import { describe, expect, it, vi } from 'vitest';
import { SETTINGS_BLOCK, useMissionsRpc } from './missions-rpc-fixtures';

// Pass-through spy: lets one test make the settings writer answer a held constitution lock.
vi.mock('@ethosagent/wiring', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ethosagent/wiring')>();
  return { ...actual, saveMissionsSettings: vi.fn(actual.saveMissionsSettings) };
});

describe('missions RPC settings', () => {
  const h = useMissionsRpc();
  const { boot, call, as, body, bodyAs, errorOf } = h;

  it('reads the block, saves it through the one writer, and keeps the other bytes', async () => {
    await mkdir(h.dataDir, { recursive: true });
    await writeFile(
      join(h.dataDir, 'constitution.yaml'),
      '# operator ceiling\nbudget:\n  maxUsdPerSession: 5   # keep this comment\n',
    );
    await boot();
    const before = await bodyAs(
      await call('missions/settings', undefined, as()),
      MissionsSettingsOutputSchema,
    );
    expect(before.settings).toEqual({});

    const saved = await call('missions/settingsSave', { settings: SETTINGS_BLOCK }, as());
    expect(saved.status).toBe(200);
    const savedBody = await body(saved);
    expect(savedBody).toEqual({
      ok: true,
      settings: { enabled: true, allowYolo: false, maxUsdPerDay: 5, maxLevel: 2 },
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    const after = await bodyAs(
      await call('missions/settings', undefined, as()),
      MissionsSettingsOutputSchema,
    );
    expect(Object.keys(after.settings).sort()).toEqual(
      ['allowYolo', 'enabled', 'maxLevel', 'maxUsdPerDay'].sort(),
    );
    for (const key of Object.keys(after.settings)) {
      expect(MISSIONS_SETTINGS_FIELD_KEYS).toContain(key);
    }
    // The sha a save answers is the sha the next read shows, so the page can save again at once.
    expect(after.sha256).toBe(MissionsSettingsSaveOutputSchema.parse(savedBody).sha256);
    const text = await new FsStorage().read(join(h.dataDir, 'constitution.yaml'));
    expect(text).toContain('# operator ceiling');
    expect(text).toContain('maxUsdPerSession: 5   # keep this comment');
  });

  it('settingsSave while another process holds constitution.yaml.lock is a retryable 503 DB_BUSY', async () => {
    await boot();
    vi.mocked(saveMissionsSettings).mockResolvedValueOnce({
      ok: false,
      busy: true,
      error: 'Another Ethos process is saving constitution.yaml (pid 1).',
    });
    const res = await call('missions/settingsSave', { settings: SETTINGS_BLOCK }, as());
    expect(res.status).toBe(503);
    expect((await errorOf(res)).code).toBe('DB_BUSY');
  });

  it('settings returns the sha; a stale enabled:true save after a CLI disable is 409 and writes nothing', async () => {
    await mkdir(h.dataDir, { recursive: true });
    await writeFile(join(h.dataDir, 'constitution.yaml'), 'missions:\n  enabled: true\n');
    await boot();
    const shown = await bodyAs(
      await call('missions/settings', undefined, as()),
      MissionsSettingsOutputSchema,
    );
    expect(shown.sha256).toMatch(/^[0-9a-f]{64}$/);
    // `ethos missions settings set enabled false` lands after the page loaded.
    await saveMissionsSettings(new FsStorage(), h.dataDir, { enabled: false });
    const stale = await call(
      'missions/settingsSave',
      { settings: { ...SETTINGS_BLOCK, enabled: true }, expectedSha256: shown.sha256 },
      as(),
    );
    expect(stale.status).toBe(409);
    expect((await errorOf(stale)).data?.reason).toBe('settings_conflict');
    expect(await new FsStorage().read(join(h.dataDir, 'constitution.yaml'))).toBe(
      'missions:\n  enabled: false\n',
    );
    const fresh = await bodyAs(
      await call('missions/settings', undefined, as()),
      MissionsSettingsOutputSchema,
    );
    const ok = await call(
      'missions/settingsSave',
      { settings: SETTINGS_BLOCK, expectedSha256: fresh.sha256 },
      as(),
    );
    expect(ok.status).toBe(200);
  });

  it('a missions save and an initiatives save landing together lose neither block', async () => {
    await mkdir(h.dataDir, { recursive: true });
    await writeFile(
      join(h.dataDir, 'constitution.yaml'),
      '# keep\nbudget:\n  maxUsdPerSession: 5\n',
    );
    await boot();
    const [a, b] = await Promise.all([
      call('missions/settingsSave', { settings: SETTINGS_BLOCK }, as()),
      call(
        'constitution/initiativesSave',
        {
          initiatives: {
            enabled: true,
            maxUsdPerDay: 3,
            maxUsdPerDayPerPersonality: null,
            selfStartPoolUsdPerDay: 0.5,
            maxSelfStarted: 2,
          },
        },
        as(),
      ),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const text = (await new FsStorage().read(join(h.dataDir, 'constitution.yaml'))) ?? '';
    expect(text).toContain('missions:');
    expect(text).toContain('maxLevel: 2');
    expect(text).toContain('initiatives:');
    expect(text).toContain('maxUsdPerDay: 3');
    expect(text).toContain('# keep');
  });

  it('a partial body, an unknown key or an out-of-range level is 400', async () => {
    await boot();
    const { maxLevel: _drop, ...partial } = SETTINGS_BLOCK;
    for (const settings of [
      partial,
      { ...SETTINGS_BLOCK, surprise: true },
      { ...SETTINGS_BLOCK, maxLevel: 9 },
    ]) {
      expect((await call('missions/settingsSave', { settings }, as())).status).toBe(400);
    }
    expect(existsSync(join(h.dataDir, 'constitution.yaml'))).toBe(false);
  });
});
