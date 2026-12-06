import { InMemoryStorage } from '@ethosagent/storage-fs';
import { CONSTITUTION_MISSIONS_KEYS } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { loadConstitution } from '../index';

async function load(yaml: string) {
  const storage = new InMemoryStorage();
  await storage.mkdir('/home');
  await storage.write('/home/constitution.yaml', yaml);
  return loadConstitution(storage, '/home');
}

describe('constitution missions block', () => {
  it('missions block validates', async () => {
    const r = await load(
      [
        'missions:',
        '  enabled: true',
        '  allowYolo: false',
        '  maxUsdPerDay: 25',
        '  maxConcurrent: 3',
        '  maxLevel: 2',
      ].join('\n'),
    );
    expect(r).toEqual({
      status: 'loaded',
      constitution: {
        missions: {
          enabled: true,
          allowYolo: false,
          maxUsdPerDay: 25,
          maxConcurrent: 3,
          maxLevel: 2,
        },
      },
    });
    expect(CONSTITUTION_MISSIONS_KEYS).toEqual([
      'enabled',
      'allowYolo',
      'maxUsdPerDay',
      'maxConcurrent',
      'maxLevel',
    ]);
  });

  it('missions.foo is not a known key', async () => {
    const r = await load('missions:\n  foo: true\n');
    expect(r.status).toBe('malformed');
    expect(r.status === 'malformed' && r.error).toContain('missions.foo is not a known key');
  });

  it('a wrong type or range fails', async () => {
    for (const bad of [
      'enabled: yes-please',
      'allowYolo: 1',
      'maxUsdPerDay: -1',
      'maxUsdPerDay: .inf',
      'maxUsdPerDay: "5"',
      'maxConcurrent: 1.5',
      'maxConcurrent: -1',
      'maxLevel: 5',
      'maxLevel: -1',
      'maxLevel: 1.5',
      'maxLevel: "2"',
    ]) {
      const r = await load(`missions:\n  ${bad}\n`);
      expect(r.status, bad).toBe('malformed');
    }
    expect((await load('missions: []\n')).status).toBe('malformed');
  });

  it('an absent block stays absent', async () => {
    expect(await load('initiatives:\n  enabled: true\n')).toEqual({
      status: 'loaded',
      constitution: { initiatives: { enabled: true } },
    });
  });
});
