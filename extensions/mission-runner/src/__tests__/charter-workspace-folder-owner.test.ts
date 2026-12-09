// G-MSN-WSFOLDER (ADR 0016, review 6 H1): `workspace.folder` is owner-only even when a mission is created, so a
// model/chat actor (`mission_define`) can never aim the live mount at a folder of its choosing. The rest of
// `workspace` (provider, coding_agent) stays free on creation, as before.
import { describe, expect, it } from 'vitest';
import { changedOwnerOnlyFields, parseCharter } from '../charter';
import { CHAT, charterDoc, makeService, OWNER, yamlOf } from './fixtures';

const y = (workspace: Record<string, unknown>) => yamlOf(charterDoc({ workspace }));

describe('workspace.folder is owner-only at creation', () => {
  it('a chat actor creating a draft with a folder is refused (owner_required)', async () => {
    const { service } = makeService();
    const r = await service.save({
      yaml: y({ provider: 'docker', folder: '~/ethos-work/habit-coach' }),
      actor: CHAT,
    });
    expect(!r.ok && r.code).toBe('owner_required');
  });

  it('a chat actor creating a draft with a provider but no folder is still allowed', async () => {
    const { service } = makeService();
    const r = await service.save({ yaml: y({ provider: 'docker' }), actor: CHAT });
    expect(r.ok, JSON.stringify(r)).toBe(true);
  });

  it('the owner creating a draft with a folder is accepted', async () => {
    const { service } = makeService();
    const r = await service.save({
      yaml: y({ provider: 'docker', folder: '~/ethos-work/habit-coach' }),
      actor: OWNER,
    });
    expect(r.ok, JSON.stringify(r)).toBe(true);
  });

  it('changedOwnerOnlyFields names workspace for a new charter that sets a folder, not for one that does not', () => {
    const withFolder = parseCharter(y({ provider: 'docker', folder: '/a/b' }));
    const without = parseCharter(y({ provider: 'docker' }));
    if (!withFolder.ok || !without.ok) throw new Error('fixture charter did not parse');
    expect(changedOwnerOnlyFields(null, withFolder.charter)).toContain('workspace');
    expect(changedOwnerOnlyFields(null, without.charter)).not.toContain('workspace');
  });
});
