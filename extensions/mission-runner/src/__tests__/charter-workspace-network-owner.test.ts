// G-MSN-WSNET (ADR 0017): the mission's docker box has an open network by the owner's default; `workspace.network:
// none` is the opt-out. Only LOOSENING (none -> open) is owner-only, so a model actor may keep or set `none` but
// never reopen it. Absent reads as `open`.
import { describe, expect, it } from 'vitest';
import { changedOwnerOnlyFields, parseCharter, workspaceNetworkOf } from '../charter';
import { acceptanceWith, CHAT, charterDoc, makeService, OWNER, shaOf, yamlOf } from './fixtures';

const y = (workspace: Record<string, unknown>) => yamlOf(charterDoc({ workspace }));
const docker = { provider: 'docker', coding_agent: 'ethos' };
const parsed = (workspace: Record<string, unknown>) => {
  const r = parseCharter(y(workspace));
  if (!r.ok) throw new Error('fixture charter did not parse');
  return r.charter;
};

describe('charter: workspace.network', () => {
  it('is optional, reads as open when absent, and only none or open', () => {
    const none = parseCharter(acceptanceWith((d) => (d.workspace = docker)));
    expect(none.ok && none.charter.workspace?.network).toBeUndefined();
    expect(none.ok && workspaceNetworkOf(none.charter)).toBe('open');
    for (const v of ['none', 'open'] as const) {
      const r = parseCharter(acceptanceWith((d) => (d.workspace = { ...docker, network: v })));
      expect(r.ok && workspaceNetworkOf(r.charter)).toBe(v);
    }
    for (const bad of ['bridge', '', true, 1]) {
      const r = parseCharter(acceptanceWith((d) => (d.workspace = { ...docker, network: bad })));
      expect(r.ok).toBe(false);
    }
  });
});

describe('workspace.network: only loosening is owner-only', () => {
  it('a chat actor may draft a charter with the field absent, none or open (a new box is open by default)', async () => {
    for (const ws of [docker, { ...docker, network: 'none' }, { ...docker, network: 'open' }]) {
      const { service } = makeService();
      const r = await service.save({ yaml: y(ws), actor: CHAT });
      expect(r.ok, JSON.stringify(r)).toBe(true);
    }
  });

  it('a chat actor cannot change none -> open; it can keep none, tighten to none, and the owner can do both', async () => {
    const { service, store } = makeService();
    const chat = (workspace: Record<string, unknown>) =>
      service.save({ yaml: y(workspace), actor: CHAT, ...shaOf({ store }) });
    const made = await service.save({ yaml: y({ ...docker, network: 'none' }), actor: OWNER });
    expect(made.ok, JSON.stringify(made)).toBe(true);
    const keep = await chat({ ...docker, network: 'none' });
    expect(keep.ok, JSON.stringify(keep)).toBe(true);
    const loosen = await chat({ ...docker, network: 'open' });
    expect(!loosen.ok && loosen.code).toBe('owner_required');
    const absent = await chat(docker);
    expect(!absent.ok && absent.code).toBe('owner_required');
    // Loosening is a widening (review L2): the owner confirms it.
    const ownerOpen = await service.save({
      yaml: y({ ...docker, network: 'open' }),
      actor: OWNER,
      confirmWiden: true,
    });
    expect(ownerOpen.ok, JSON.stringify(ownerOpen)).toBe(true);
    const tighten = await chat({ ...docker, network: 'none' });
    expect(tighten.ok, JSON.stringify(tighten)).toBe(true);
  });

  it('changedOwnerOnlyFields names workspace only for none -> open, never for a new charter or a tightening', () => {
    const none = parsed({ ...docker, network: 'none' });
    const open = parsed({ ...docker, network: 'open' });
    const absent = parsed(docker);
    expect(changedOwnerOnlyFields(none, open)).toContain('workspace');
    expect(changedOwnerOnlyFields(none, absent)).toContain('workspace');
    expect(changedOwnerOnlyFields(open, none)).not.toContain('workspace');
    expect(changedOwnerOnlyFields(absent, none)).not.toContain('workspace');
    expect(changedOwnerOnlyFields(absent, open)).not.toContain('workspace');
    expect(changedOwnerOnlyFields(null, open)).not.toContain('workspace');
    expect(changedOwnerOnlyFields(null, none)).not.toContain('workspace');
  });
});
