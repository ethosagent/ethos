import { describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import { charterDoc, makeService, OWNER, yamlOf } from './fixtures';

const FILE = '/home/.ethos/missions/habit-coach/charter.yaml';

// D19 / U2: the personality is the actor, it is required, and there is no default one. Enforcers:
// `MissionCharterSchema` (`personality_required`, charter.ts) and `preflightMission`'s personality
// check (`personality_unknown`, preflight.ts), both run by `MissionCharterService.save`.
describe('a mission needs a personality that exists', () => {
  it('a charter with no personality is refused and nothing is written', async () => {
    const { service, storage, store } = makeService();
    const doc = charterDoc();
    delete doc.personality;
    const r = await service.save({ yaml: yamlOf(doc), actor: OWNER });
    expect(!r.ok && r.code).toBe('personality_required');
    expect(await storage.exists(FILE)).toBe(false);
    expect(store.getMission('habit-coach')).toBeNull();
  });

  it('an empty personality is refused the same way', async () => {
    const { service } = makeService();
    const r = await service.save({
      yaml: yamlOf(charterDoc({ personality: '' })),
      actor: OWNER,
    });
    expect(!r.ok && r.code).toBe('personality_required');
  });

  it('an unknown personality id is refused and nothing is written', async () => {
    const { service, storage, store } = makeService();
    const r = await service.save({
      yaml: yamlOf(charterDoc({ personality: 'ghost' })),
      actor: OWNER,
    });
    expect(!r.ok && r.code).toBe('personality_unknown');
    expect(await storage.exists(FILE)).toBe(false);
    expect(store.getMission('habit-coach')).toBeNull();
  });

  it('an installed personality saves, and the row carries it as the actor', async () => {
    const { service, store } = makeService();
    const r = await service.save({ yaml: yamlOf(charterDoc()), actor: OWNER });
    expect(r.ok).toBe(true);
    expect(store.getMission('habit-coach')?.personalityId).toBe('engineer');
    expect(parse(stringify(charterDoc())).personality).toBe('engineer');
  });
});
