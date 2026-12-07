// composeMissions (plan missions Task 1.7), initiative side: link reconciliation, terminal release,
// the single writer of links, and Think intake. Harness: compose-missions-fixtures.ts.

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { MissionsRuntime } from '../compose-missions';
import {
  build,
  charter,
  dataDir,
  ENABLED,
  lazy,
  savedActive,
  seedInitiative,
  setConstitution,
} from './compose-missions-fixtures';

describe('link reconciliation', () => {
  const linked = async (_rt: MissionsRuntime, id: string) => lazy.missionLinks.linkedTo(id);

  it('save links the listed initiatives and unlinks the removed ones, one fyi each', async () => {
    setConstitution(ENABLED);
    seedInitiative('ini-a');
    seedInitiative('ini-b');
    const rt = build();
    const first = await rt.save({
      yaml: charter('habit', ['ini-a', 'ini-b']),
      actor: { id: 'cli' },
    });
    expect(first.ok && first.links.linked.sort()).toEqual(['ini-a', 'ini-b']);
    expect((await linked(rt, 'habit')).sort()).toEqual(['ini-a', 'ini-b']);
    const { view } = await rt.open();
    const fyis = () =>
      view
        .listEvents('habit')
        .filter((e) => e.kind === 'fyi' && e.payloadJson.includes('initiative_link'));
    expect(fyis()).toHaveLength(2);
    const second = await rt.save({
      yaml: charter('habit', ['ini-a']),
      actor: { id: 'cli' },
    });
    expect(second.ok && second.links.unlinked).toEqual(['ini-b']);
    expect(await linked(rt, 'habit')).toEqual(['ini-a']);
    expect(lazy.missionLinks.linkOf('ini-b')).toBeNull();
    expect(fyis()).toHaveLength(3);
  });

  it('a passing revalidate heals drifted links', async () => {
    setConstitution(ENABLED);
    seedInitiative('ini-a');
    seedInitiative('ini-c');
    const rt = build();
    await savedActive(rt, 'habit', ['ini-a']);
    // Drift: the link is lost and a stale one appears.
    lazy.store.setMissionLink('ini-a', null);
    lazy.store.setMissionLink('ini-c', 'habit');
    const checked = await rt.revalidate('habit');
    expect(checked.ok).toBe(true);
    expect(await linked(rt, 'habit')).toEqual(['ini-a']);
    // The tick revalidates every active mission, so it heals the same drift.
    lazy.store.setMissionLink('ini-a', null);
    lazy.store.setMissionLink('ini-c', 'habit');
    await build().tick();
    expect(await linked(rt, 'habit')).toEqual(['ini-a']);
  });

  it('a charter edited outside the service is not trusted to drive links', async () => {
    setConstitution(ENABLED);
    seedInitiative('ini-a');
    seedInitiative('ini-evil');
    const rt = build();
    await savedActive(rt, 'habit', ['ini-a']);
    const file = join(dataDir, 'missions', 'habit', 'charter.yaml');
    writeFileSync(file, charter('habit', ['ini-a', 'ini-evil']));
    const checked = await rt.revalidate('habit');
    expect(checked.ok).toBe(false);
    expect(await linked(rt, 'habit')).toEqual(['ini-a']);
    expect(lazy.missionLinks.linkOf('ini-evil')).toBeNull();
    const { view } = await rt.open();
    expect(view.getMission('habit')).toMatchObject({
      state: 'paused',
      pausedReasonCode: 'charter_changed_outside_service',
    });
    await build().tick();
    expect(lazy.missionLinks.linkOf('ini-evil')).toBeNull();
  });

  it('an initiative linked elsewhere is refused without owner confirmation', async () => {
    setConstitution(ENABLED);
    seedInitiative('ini-a');
    const rt = build();
    await rt.save({ yaml: charter('first', ['ini-a']), actor: { id: 'cli' } });
    const refused = await rt.save({ yaml: charter('second', ['ini-a']), actor: { id: 'cli' } });
    expect(refused).toMatchObject({ ok: false, code: 'initiative_linked_elsewhere' });
    const { view } = await rt.open();
    expect(view.getMission('second')).toBeNull();
    const notOwner = await rt.save({
      yaml: charter('second', ['ini-a']),
      actor: { id: 'reviewer' },
      confirmLinkElsewhere: true,
    });
    expect(notOwner).toMatchObject({ ok: false, code: 'initiative_linked_elsewhere' });
    expect(lazy.missionLinks.linkOf('ini-a')).toBe('first');
    const confirmed = await rt.save({
      yaml: charter('second', ['ini-a']),
      actor: { id: 'cli' },
      confirmLinkElsewhere: true,
    });
    expect(confirmed.ok).toBe(true);
    expect(lazy.missionLinks.linkOf('ini-a')).toBe('second');
    expect(await linked(rt, 'first')).toEqual([]);
    // The old holder's timeline says where the initiative went.
    const unlinked = view
      .listEvents('first')
      .filter((e) => e.kind === 'fyi' && e.payloadJson.includes('"change":"unlinked"'));
    expect(unlinked).toHaveLength(1);
    expect(JSON.parse(unlinked[0]?.payloadJson ?? '{}')).toMatchObject({
      initiative_id: 'ini-a',
      to_mission: 'second',
    });
  });

  it('refuses to link an initiative of another personality (initiative_wrong_personality)', async () => {
    setConstitution(ENABLED);
    seedInitiative('ini-ok');
    seedInitiative('ini-other', 'researcher');
    const rt = build();
    const res = await rt.save({
      yaml: charter('habit', ['ini-ok', 'ini-other']),
      actor: { id: 'cli' },
    });
    expect(res.ok && res.links.linked).toEqual(['ini-ok']);
    expect(res.ok && res.links.refused).toEqual([
      { initiativeId: 'ini-other', code: 'initiative_wrong_personality' },
    ]);
    expect(lazy.missionLinks.linkOf('ini-other')).toBeNull();
  });

  it('a holder that is missing does not block a link', async () => {
    setConstitution(ENABLED);
    seedInitiative('ini-b');
    const rt = build();
    // `ini-b` is linked to a mission that does not exist (a crash left it behind).
    lazy.store.setMissionLink('ini-b', 'ghost');
    const ok = await rt.save({ yaml: charter('second', ['ini-b']), actor: { id: 'cli' } });
    expect(ok.ok).toBe(true);
    expect(lazy.missionLinks.linkOf('ini-b')).toBe('second');
  });

  it('a holder that is stopped does not block a link', async () => {
    setConstitution(ENABLED);
    seedInitiative('ini-a');
    const rt = build();
    await savedActive(rt, 'first', ['ini-a']);
    // Another process stopped it and crashed before releasing the link.
    await rt.transition(
      'first',
      { state: 'stopped', stopReason: { code: 'owner_stopped', message: 'x' } },
      'cli',
    );
    lazy.store.setMissionLink('ini-a', 'first');
    const ok = await rt.save({ yaml: charter('second', ['ini-a']), actor: { id: 'cli' } });
    expect(ok.ok).toBe(true);
    expect(lazy.missionLinks.linkOf('ini-a')).toBe('second');
  });

  it('logs initiative_linked_elsewhere once per mission and initiative', async () => {
    setConstitution(ENABLED);
    seedInitiative('ini-a');
    const rt = build();
    await rt.save({ yaml: charter('first', ['ini-a']), actor: { id: 'cli' } });
    await rt.save({
      yaml: charter('second', ['ini-a']),
      actor: { id: 'cli' },
      confirmLinkElsewhere: true,
    });
    await rt.save({
      yaml: charter('first', ['ini-a']),
      actor: { id: 'cli' },
      confirmLinkElsewhere: true,
    });
    // `second` still lists ini-a, `first` holds it: every revalidate of `second` is refused.
    await rt.revalidate('second');
    await rt.revalidate('second');
    await rt.revalidate('second');
    expect(rt.log.warns.filter((w) => w.includes('ini-a is linked to first'))).toHaveLength(1);
    expect(lazy.missionLinks.linkOf('ini-a')).toBe('first');
  });
});

describe('terminal missions release their initiatives', () => {
  for (const [state, stopReason] of [
    ['stopped', { code: 'owner_stopped', message: 'done' }],
    ['ended', undefined],
  ] as const) {
    it(`a ${state} mission unlinks every initiative, one fyi each`, async () => {
      setConstitution(ENABLED);
      seedInitiative('ini-a');
      seedInitiative('ini-b');
      const rt = build();
      await savedActive(rt, 'habit', ['ini-a', 'ini-b']);
      expect(lazy.missionLinks.linkedTo('habit').sort()).toEqual(['ini-a', 'ini-b']);
      const { view } = await rt.open();
      const fyis = () =>
        view
          .listEvents('habit')
          .filter((e) => e.kind === 'fyi' && e.payloadJson.includes('"change":"unlinked"'));
      expect(fyis()).toHaveLength(0);
      const moved = await rt.transition(
        'habit',
        { state, ...(stopReason ? { stopReason } : {}) },
        'cli',
      );
      expect(moved?.state).toBe(state);
      expect(lazy.missionLinks.linkedTo('habit')).toEqual([]);
      expect(fyis()).toHaveLength(2);
    });
  }
});

describe('N6: initiative links are written from one place', () => {
  it('setMissionLink is called only from compose-missions.ts (and the lazy facade that forwards it)', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (['node_modules', 'dist', '__tests__', '.git', '.claude'].includes(e.name)) continue;
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) {
          if (/\.setMissionLink\(/.test(readFileSync(p, 'utf8')))
            hits.push(p.slice(root.length + 1));
        }
      }
    };
    for (const group of ['extensions', 'packages', 'apps']) walk(join(root, group));
    expect(hits).toEqual([
      'packages/wiring/src/compose-missions.ts',
      'packages/wiring/src/initiatives.ts',
    ]);
  });
});

describe('Think intake (review B1)', () => {
  const BRIEF = '# Brief\n\n## Options\n\n- Add a streak counter\n- Send a weekly recap\n';

  function seedThink(): void {
    seedInitiative('scan');
    const e = lazy.store.propose({
      initiativeId: 'scan',
      ideaId: null,
      question: 'what do users want',
      estimateUsd: 1,
      days: 1,
    });
    lazy.store.addFinding({
      explorationId: e.id,
      claim: 'Users ask for streaks',
      sourceRef: 'issue:12',
      confidence: 0.8,
    });
    lazy.store.submitBrief({
      explorationId: e.id,
      bodyMd: BRIEF,
      recommendedOption: 'Add a streak counter',
      partial: false,
    });
  }

  it('a tick turns a linked initiative brief into suggestions and its findings into backlog items, once', async () => {
    setConstitution(ENABLED);
    seedThink();
    const rt = build();
    await savedActive(rt, 'habit', ['scan']);
    expect((await rt.tick()).result?.missions[0]?.outcome).toBe('shadow');
    const { view } = await rt.open();
    const kinds = () => view.listEvents('habit').map((e) => e.kind);
    expect(kinds().filter((k) => k === 'suggestion')).toHaveLength(2);
    expect(kinds().filter((k) => k === 'backlog_item')).toHaveLength(1);
    const items = view.listBacklog('habit');
    expect(items).toMatchObject([
      { sourceKind: 'discovery', title: 'Users ask for streaks', state: 'proposed' },
    ]);
    // Idempotent: another tick adds nothing.
    await rt.tick();
    expect(kinds().filter((k) => k === 'suggestion')).toHaveLength(2);
    expect(kinds().filter((k) => k === 'backlog_item')).toHaveLength(1);
    expect(view.listBacklog('habit')).toHaveLength(1);
  });

  it('an existing cross-personality link carries no ideas and no briefs into Think', async () => {
    setConstitution(ENABLED);
    seedThink();
    seedInitiative('foreign', 'researcher');
    const e = lazy.store.propose({
      initiativeId: 'foreign',
      ideaId: null,
      question: 'q',
      estimateUsd: 1,
      days: 1,
    });
    lazy.store.addFinding({
      explorationId: e.id,
      claim: 'Foreign finding',
      sourceRef: 'issue:99',
      confidence: 0.5,
    });
    lazy.store.submitBrief({
      explorationId: e.id,
      bodyMd: '# B\n\n## Options\n\n- Foreign option\n',
      recommendedOption: null,
      partial: false,
    });
    const rt = build();
    await savedActive(rt, 'habit', ['scan']);
    // A link written around the service (older data, a hand edit).
    lazy.store.setMissionLink('foreign', 'habit');
    await rt.tick();
    const { view } = await rt.open();
    expect(view.listBacklog('habit').map((i) => i.title)).toEqual(['Users ask for streaks']);
    const options = view
      .listEvents('habit')
      .filter((ev) => ev.kind === 'suggestion')
      .map((ev) => JSON.parse(ev.payloadJson).option);
    expect(options.sort()).toEqual(['Add a streak counter', 'Send a weekly recap']);
  });

  it('a tick never creates the initiative ledger', async () => {
    setConstitution(ENABLED);
    const rt = build();
    await savedActive(rt, 'habit');
    await rt.tick();
    expect(existsSync(join(dataDir, 'initiatives.db'))).toBe(false);
  });

  it('the owner adopts an idea: one decision event, the item adopted, and would_build has a parent', async () => {
    setConstitution(ENABLED);
    seedThink();
    const rt = build();
    await savedActive(rt, 'habit', ['scan']);
    await rt.tick();
    const { view } = await rt.open();
    const item = view.listBacklog('habit')[0];
    if (item === undefined) throw new Error('no backlog item');
    await expect(rt.decideIdea('habit', item.id, 'adopt', 'mission:habit')).rejects.toThrow(
      /^owner_required/,
    );
    const adopted = await rt.decideIdea('habit', item.id, 'adopt', 'cli', 'fits the outcome');
    expect(adopted).toMatchObject({ state: 'adopted' });
    await rt.tick();
    const events = view.listEvents('habit');
    const decision = events.find((e) => e.kind === 'decision');
    expect(decision?.id).toBe(adopted?.decisionEventId);
    expect(events.find((e) => e.kind === 'would_build')?.parentId).toBe(decision?.id);
  });
});
