import { createHash } from 'node:crypto';
import type { Mission, MissionActor, MissionEvent, MissionPauseCode } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { isOwnerActor } from '../actor';
import { parseCharter } from '../charter';
import { charterDoc, yamlOf } from './fixtures';
import { realSetup } from './real-fixtures';
import { runnerSetup } from './runner-fixtures';

const sha = (t: string) => createHash('sha256').update(t).digest('hex');

/** Mulberry32: a tiny seeded PRNG. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CODES: MissionPauseCode[] = [
  'owner_paused',
  'reassign_pending',
  'charter_changed_outside_service',
  'charter_row_mismatch',
  'charter_invalid',
  'yolo_not_allowed',
  'missions_disabled',
];
const OWNERS: MissionActor[] = ['web:admin', 'cli', 'owner:slack:U1'];
const NON_OWNERS: MissionActor[] = ['mission:m1', 'reviewer', 'system'];

/** What the property needs from either stack: the same machine, service and runner over a different store. */
interface Stack {
  machine: ReturnType<typeof runnerSetup>['machine'];
  charterPort: ReturnType<typeof runnerSetup>['charterPort'];
  service: ReturnType<typeof runnerSetup>['service'];
  runner: ReturnType<typeof runnerSetup>['runner'];
  storage: ReturnType<typeof runnerSetup>['storage'];
  row(): Mission;
  events(): MissionEvent[];
}

function fakeStack(): Stack {
  const s = runnerSetup();
  return {
    ...s,
    row: () => {
      const m = s.store.getMission('m1');
      if (m === null) throw new Error('missing');
      return m;
    },
    events: () => s.store.events.filter((e) => e.missionId === 'm1'),
  };
}

function sqliteStack(): Stack {
  const s = realSetup();
  // The real stack's runner is built over the real store; the shapes match what the property uses.
  return {
    machine: s.machine,
    charterPort: s.charterPort,
    service: s.service,
    runner: s.runner,
    storage: s.storage,
    row: () => s.row('m1'),
    events: () => s.store.listEvents('m1'),
  };
}

/** Refusals the machine and the service throw on purpose; anything else (a TypeError, say) is a bug. */
const REFUSAL =
  /^(mission_not_found|illegal_transition|owner_required|charter_conflict|reason_required|invalid_[a-z_]+):/;

/** The row without its timestamp, as a comparable string. */
const snapshot = (m: Mission): string => JSON.stringify({ ...m, updatedAt: '' });

async function run(makeStack: () => Stack, sequences: number, seed: number): Promise<void> {
  const rnd = prng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
  for (let seq = 0; seq < sequences; seq++) {
    const st = makeStack();
    const doc = (over: Record<string, unknown> = {}) =>
      yamlOf(
        charterDoc({
          id: 'm1',
          level: pick([0, 1, 2, 3] as const),
          mode: pick(['standard', 'yolo'] as const),
          title: pick(['A', 'B']),
          grant: {
            spend: { usd_per_day: pick([1, 2, 5, 9]) },
            ...(rnd() < 0.5 ? { services: [pick(['a', 'b'])] } : {}),
          },
          workspace: { provider: 'e2b' },
          ...over,
        }),
      );
    const first = await st.service.save({ yaml: doc(), actor: { id: 'web:admin' } });
    if (!first.ok) continue;
    st.machine.transition(
      'm1',
      { state: 'active', expectedCharterSha256: st.row().charterSha256 },
      'web:admin',
    );
    for (let step = 0; step < 12; step++) {
      const owner = rnd() < 0.35;
      const actor = pick(owner ? OWNERS : NON_OWNERS);
      const before = st.row();
      const evBefore = st.events().length;
      try {
        switch (Math.floor(rnd() * 9)) {
          case 0: {
            const file = (await st.storage.read(before.charterPath)) ?? '';
            const saved = await st.service.save({
              yaml: doc(),
              actor: { id: actor },
              ...(rnd() < 0.8 ? { expectedCharterSha256: sha(file) } : {}),
            });
            if (saved.ok) {
              // An accepted save leaves the row at the charter it wrote: never above the file,
              // and the file's sha is the row's.
              const written = (await st.storage.read(st.row().charterPath)) ?? '';
              const parsed = parseCharter(written);
              expect(parsed.ok).toBe(true);
              if (parsed.ok) {
                expect(st.row().level).toBeLessThanOrEqual(parsed.charter.level);
                if (parsed.charter.mode === 'standard') expect(st.row().mode).toBe('standard');
              }
              expect(sha(written)).toBe(st.row().charterSha256);
            }
            break;
          }
          case 1:
            st.machine.transition(
              'm1',
              { state: 'active', expectedCharterSha256: before.charterSha256 },
              actor,
            );
            break;
          case 2:
            st.machine.transition(
              'm1',
              { state: 'paused', pausedReason: { code: pick(CODES), message: 'm' } },
              actor,
            );
            break;
          case 3:
            st.machine.transition(
              'm1',
              { level: pick([0, 1, 2, 3, 4] as const), mode: pick(['standard', 'yolo'] as const) },
              actor,
            );
            break;
          case 4:
            await st.runner.tick();
            break;
          case 5:
            st.machine.transition('m1', { pausedReason: null }, actor);
            break;
          case 6:
            st.charterPort.applyCharter('m1', {
              actor,
              level: pick([0, 1, 2, 3, 4] as const),
              mode: pick(['standard', 'yolo'] as const),
              expectedRowSha: rnd() < 0.8 ? before.charterSha256 : 'stale',
              columns: {
                personalityId: pick(['engineer', 'writer']),
                title: pick(['A', 'B', 'C']),
                charterSha256: pick([before.charterSha256, 'x1', 'x2']),
                ...(rnd() < 0.3 ? { grantVersion: before.grantVersion + 1 } : {}),
              },
              resume: rnd() < 0.3,
            });
            break;
          case 7:
            if (rnd() < 0.1) {
              st.machine.transition(
                'm1',
                { state: 'stopped', stopReason: { code: 'owner_stopped', message: 's' } },
                actor,
              );
            }
            break;
          default:
            st.machine.transition(
              'm1',
              { state: 'paused', pausedReason: { code: pick(CODES), message: 'again' } },
              actor,
            );
        }
      } catch (err) {
        // Refusals are expected; the invariants below are what matter. Anything else is a bug.
        if (!(err instanceof Error) || !REFUSAL.test(err.message)) throw err;
      }
      const after = st.row();
      const fresh = st.events().slice(evBefore);
      // 1. no row change without an event
      if (snapshot(before) !== snapshot(after)) expect(fresh.length).toBeGreaterThan(0);
      // 2. a raise, a personality move or a resume out of an owner pause carries an owner actor event
      const byOwner = fresh.some((e) => isOwnerActor({ id: e.actor }));
      if (after.level > before.level) expect(byOwner).toBe(true);
      if (before.mode === 'standard' && after.mode === 'yolo') expect(byOwner).toBe(true);
      if (after.personalityId !== before.personalityId) expect(byOwner).toBe(true);
      if (before.pausedReasonCode === 'owner_paused' && after.state === 'active') {
        expect(byOwner).toBe(true);
      }
      // 2b. a draft is activated by an owner actor only
      if (before.state === 'draft' && after.state === 'active') expect(byOwner).toBe(true);
      // 3. a charter column change is always in an event; a grant version bump is a grant_changed
      if (after.charterSha256 !== before.charterSha256) {
        expect(fresh.some((e) => e.kind === 'grant_changed' || e.kind === 'fyi')).toBe(true);
      }
      if (after.grantVersion !== before.grantVersion) {
        expect(fresh.some((e) => e.kind === 'grant_changed')).toBe(true);
      }
      // 4. terminal rows never change
      if (before.state === 'stopped' || before.state === 'ended') {
        expect(snapshot(after)).toBe(snapshot(before));
      }
    }
  }
}

describe('N4 property: no row change without an event, owner steps interleaved', () => {
  it('300 seeded sequences on the in-memory store', async () => {
    await run(fakeStack, 300, 0xbeef);
  });

  it('80 seeded sequences on the real SQLite store', async () => {
    await run(sqliteStack, 80, 0xf00d);
  });
});

describe('N-13: owner-class codes and drafts, on both stores', () => {
  const OWNER_CLASS = CODES.filter((c) => c !== 'missions_disabled');
  for (const [name, makeStack] of [
    ['in-memory', fakeStack],
    ['sqlite', sqliteStack],
  ] as const) {
    it(`${name}: a non-owner cannot resume any owner-class pause, by transition or port`, async () => {
      for (const code of OWNER_CLASS) {
        const st = makeStack();
        const doc = yamlOf(charterDoc({ id: 'm1', workspace: { provider: 'e2b' } }));
        const first = await st.service.save({ yaml: doc, actor: { id: 'web:admin' } });
        expect(first.ok).toBe(true);
        st.machine.transition(
          'm1',
          { state: 'active', expectedCharterSha256: st.row().charterSha256 },
          'web:admin',
        );
        st.machine.transition(
          'm1',
          { state: 'paused', pausedReason: { code, message: 'm' } },
          'web:admin',
        );
        for (const actor of NON_OWNERS) {
          expect(() => st.machine.transition('m1', { state: 'active' }, actor), code).toThrow(
            /owner_required/,
          );
          expect(
            () =>
              st.charterPort.applyCharter('m1', {
                actor,
                level: st.row().level,
                mode: st.row().mode,
                expectedRowSha: st.row().charterSha256,
                columns: {
                  personalityId: st.row().personalityId,
                  title: st.row().title,
                  charterSha256: st.row().charterSha256,
                },
                resume: true,
              }),
            code,
          ).toThrow(/owner_required/);
          expect(st.row()).toMatchObject({ state: 'paused', pausedReasonCode: code });
        }
      }
    });

    it(`${name}: only an owner actor activates a draft, and only against the row's sha`, async () => {
      const st = makeStack();
      const first = await st.service.save({
        yaml: yamlOf(charterDoc({ id: 'm1', workspace: { provider: 'e2b' } })),
        actor: { id: 'web:admin' },
      });
      expect(first.ok).toBe(true);
      const good = st.row().charterSha256;
      for (const actor of NON_OWNERS) {
        expect(() =>
          st.machine.transition('m1', { state: 'active', expectedCharterSha256: good }, actor),
        ).toThrow(/illegal_transition/);
      }
      expect(() =>
        st.machine.transition('m1', { state: 'active', expectedCharterSha256: 'stale' }, 'cli'),
      ).toThrow(/charter_conflict/);
      expect(st.row().state).toBe('draft');
      st.machine.transition('m1', { state: 'active', expectedCharterSha256: good }, 'cli');
      expect(st.row().state).toBe('active');
    });
  }
});
