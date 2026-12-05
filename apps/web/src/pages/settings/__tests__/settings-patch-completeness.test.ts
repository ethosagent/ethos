import { describe, expect, it } from 'vitest';
import { buildConfigPatch } from '../lib/build-config-patch';
import type { RetentionSubkey } from '../lib/config-types';
import type { FormShape } from '../lib/form-shape';
import { goalVerifierFormValues } from '../lib/verifier-form';
import { configGetFixture } from './config-get-fixture';
import { emptyRows as rows, completeStore as store } from './settings-store-fixture';

// T2 — plan/phases/settings-navigation.md §5 and §10.
//
// The BEHAVIOURAL half of the invariant T1 guards structurally. `onFinish` reads
// `form.getFieldsValue(true)` — the whole store, including fields whose panes
// are unmounted — and the builder maps ~100 of them through `values.x ?? null`.
// `null` is a CLEAR in `config.update`, so a value MISSING from the store is not
// a skipped update: it is a deletion. Saving from Memory would wipe the trunk
// credentials, silently.
//
// Two assertions, and the second is the one that matters:
//
//   1. A store carrying keys from three different categories emits all three —
//      the cross-category save works, which is what the two-pane shape needs.
//   2. A store MISSING a key emits neither the key nor an explicit `null` for
//      it — absence means "that pane never mounted", never "the user cleared
//      it". This fails even if a refactor invents a structure T1 does not
//      recognise, which is the whole reason the guard is doubled.

function build(values: FormShape) {
  const result = buildConfigPatch(values, rows(), undefined);
  if (!result.ok) throw new Error(`expected a patch, got: ${result.error}`);
  return result.patch as Record<string, unknown>;
}

describe('buildConfigPatch', () => {
  it('emits keys from every category, not just the one on screen', () => {
    const patch = build(store());
    // General · Memory · Voice — three panes, only one of which can be mounted.
    expect(patch.skin).toBe('ethos');
    expect(patch.memoryNotices).toBe(true);
    expect(patch.voiceChime).toBe(true);
  });

  // The Settings Save for the verifier block: deleting `goalVerifier: buildGoalVerifierPatch(...)` from
  // build-config-patch.ts must fail here (it would otherwise save nothing, silently).
  it('emits the goalVerifier block from the form values, without personalities', () => {
    const values = store();
    values.goalVerifier = { ...values.goalVerifier, mode: 'required', memoryMb: 4096 };
    const patch = build(values);
    expect(patch.goalVerifier).toMatchObject({
      mode: 'required',
      memoryMb: 4096,
      autoApprove: null,
    });
    expect(Object.keys(patch.goalVerifier ?? {})).not.toContain('personalities');
  });

  // F4: the goalVerifier block is sent only when it changed. A stored value the loader accepts but the wire
  // refuses (here 1e-7, which serializes in exponent form) must not turn every other Save into a 400.
  describe('goalVerifier is sent only when that block is dirty', () => {
    const saved = () => {
      const c = configGetFixture();
      c.goalVerifier = { ...c.goalVerifier, smallGoalUsd: 1e-7 };
      return c;
    };
    const run = (values: FormShape) => {
      const result = buildConfigPatch(values, rows(), saved());
      if (!result.ok) throw new Error(result.error);
      return result.patch as Record<string, unknown>;
    };

    it('an untouched block (even one the wire would refuse) is left out of the patch', () => {
      const values = store();
      values.goalVerifier = goalVerifierFormValues(saved().goalVerifier);
      values.skin = 'other';
      const patch = run(values);
      expect('goalVerifier' in patch).toBe(false);
      expect(patch.skin).toBe('other');
    });

    it('an edit in the block sends the whole block', () => {
      const values = store();
      values.goalVerifier = { ...goalVerifierFormValues(saved().goalVerifier), mode: 'required' };
      expect(run(values).goalVerifier).toMatchObject({ mode: 'required' });
    });
  });

  it('skips a key the store does not carry — it does NOT clear it', () => {
    const partial = store();
    // What an unmounted General pane looks like if `preserve` ever stops holding.
    delete (partial as Partial<FormShape>).skin;

    const patch = build(partial);
    expect('skin' in patch).toBe(false);
    expect(patch.skin).not.toBeNull();
    // The categories still in the store are untouched by the omission.
    expect(patch.memoryNotices).toBe(true);
    expect(patch.voiceChime).toBe(true);
  });

  // The narrowing T5 closed. The absent-field guard keeps a patch key only
  // while `key in values` — so `backup` survives exactly because `FormShape`
  // carries it and `SettingsShell` seeds it from `config.get`. A
  // `backup.enabled` switch added without those two would have been deleted
  // here and written nothing at all.
  it('emits the backup schedule, blanks and all', () => {
    expect(build(store()).backup).toEqual({
      enabled: true,
      cron: null,
      scope: [],
      keep: null,
      dir: null,
    });
  });

  it('keeps the rows-derived keys, which have no same-named form field', () => {
    const patch = build(store());
    expect(patch.quickCommands).toEqual({});
    expect(patch.retention).toEqual({});
  });

  // Providers save on confirm through `modelRegistry.addProvider` /
  // `updateProvider` / `moveProvider` / `setProviderFailover` /
  // `setFallbackModel` / `removeProvider`. A page Save that sent the chain it
  // loaded would undo every one of those writes made since, so it sends none
  // of it — not the chain, not its version, not the top-level primary fields.
  it('never sends providers, which the providers & models section saves on its own', () => {
    const patch = build(store());
    for (const key of ['providers', 'providersVersion', 'provider', 'model', 'apiKey', 'baseUrl']) {
      expect(key in patch, key).toBe(false);
    }
  });

  // `modelRouting` has one web writer, `modelRegistry.setRouting`, and
  // `config.update` MERGES the record — so a page Save that echoed the last
  // `config.get` back would resurrect an override the routing section removed.
  it('never sends modelRouting, which the routing section saves on its own', () => {
    expect('modelRouting' in build(store())).toBe(false);
  });
});

// `personalities.<id>.retention.channelTranscript` is a value nothing reads —
// observe-mode transcripts are one database with no personality column, pruned
// against the global key alone (`RETENTION_NO_PERSONALITY_SCOPE`,
// @ethosagent/types). `config.update` refuses it for every caller; the Settings
// page's job is to make sure the operator never has to see that refusal.
//
// The dropdowns stop a NEW row (`RETENTION_SUBKEYS_PER_PERSONALITY` in
// config-types.ts). This is the other half: a row hydrated from a line an
// EARLIER build wrote never went through a dropdown, so the builder has to
// catch it and say which row and what to do.
describe('buildConfigPatch — per-personality retention scope', () => {
  const retentionRow = (personalityId: string, subkey: RetentionSubkey) => ({
    _id: 1,
    personalityId,
    subkey,
    duration: '7d',
  });

  it('refuses a channelTranscript row scoped to a personality, naming the row', () => {
    const result = buildConfigPatch(
      store(),
      { ...rows(), retentionRows: [retentionRow('researcher', 'channelTranscript')] },
      undefined,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.error).toContain('channelTranscript');
    expect(result.error).toContain('researcher');
    expect(result.error).toMatch(/remove this row/i);
  });

  it('keeps the GLOBAL channelTranscript rule settable', () => {
    const result = buildConfigPatch(
      store(),
      { ...rows(), retentionRows: [retentionRow('', 'channelTranscript')] },
      undefined,
    );
    if (!result.ok) throw new Error(`expected a patch, got: ${result.error}`);
    expect(result.patch.retention).toEqual({ channelTranscript: '7d' });
    expect(result.patch.personalityRetention).toEqual({});
  });

  // Removing the row is how a stale value is cleared: `personalityRetention` is
  // a full replacement, so a save with the row gone deletes the config.yaml
  // line. That path must reach the server, not be refused on the way out.
  it('lets the save through once the stale row is removed, clearing the value', () => {
    const result = buildConfigPatch(store(), { ...rows(), retentionRows: [] }, undefined);
    if (!result.ok) throw new Error(`expected a patch, got: ${result.error}`);
    expect(result.patch.personalityRetention).toEqual({});
  });

  it('still allows every other subkey per personality', () => {
    const result = buildConfigPatch(
      store(),
      { ...rows(), retentionRows: [retentionRow('researcher', 'messages')] },
      undefined,
    );
    if (!result.ok) throw new Error(`expected a patch, got: ${result.error}`);
    expect(result.patch.personalityRetention).toEqual({ researcher: { messages: '7d' } });
  });
});
