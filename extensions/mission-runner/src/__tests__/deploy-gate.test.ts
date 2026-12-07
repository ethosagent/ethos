// Tasks 3.2 / 3.2b: `deploy` and `rollback` through the grant gate. Enforcers: `LEVEL_ACTION_CLASSES`
// (`above_level` below level 3) and the `deploy` branch of `grantCovers`, which matches a local
// target `deploy:local:<port>:<compose>` on BOTH the port and the compose file. Level 3 is reached
// through the gate's own charter, not `MAX_AVAILABLE_LEVEL` (3). mission-runner may not
// import tools-missions, so the tools' declaration is a stand-in that passes the target through;
// the real `DEPLOY_META` / `ROLLBACK_META` are pinned by tools-missions deploy.test.ts.
import type {
  BeforeToolCallPayload,
  MissionCharter,
  MissionGrant,
  MissionLevel,
  MissionToolEffect,
} from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { normalizeComposePath } from '../act/compose-path';
import { createMissionGrantGate, grantCovers } from '../act/grant-gate';
import { STATIC_TOOL_META } from '../act/tool-meta';
import { charterDoc } from './fixtures';

const GRANT: MissionGrant = {
  deploy: [
    { local: { compose: './docker-compose.yml', port: 3000 } },
    { vercel: { projects: ['habit-*'] } },
  ],
};
const standIn = (cls: 'deploy' | 'rollback'): MissionToolEffect => ({
  effect: 'class',
  classOf: (args) => ({ class: cls, target: String(args.t) }),
});
const META = { ...STATIC_TOOL_META, deploy: standIn('deploy'), rollback: standIn('rollback') };

function gateOf(level: MissionLevel) {
  const appended: Array<{ kind: string; payload: unknown }> = [];
  const charter = charterDoc({
    level,
    mode: 'standard',
    grant: GRANT,
  }) as unknown as MissionCharter;
  const gate = createMissionGrantGate({
    sessionMission: () => 'auth-flow',
    guard: {
      check: async () => ({
        ok: true,
        charter,
        mission: { id: 'auth-flow', level, mode: 'standard' } as never,
      }),
    },
    meta: META,
    contained: () => true,
    audit: {
      append: (i) => {
        appended.push({ kind: i.kind, payload: i.payload });
        return {} as never;
      },
    },
  });
  const call = (toolName: string, t: string) =>
    gate({ sessionId: 's1', toolCallId: 'c1', toolName, args: { t } } as BeforeToolCallPayload);
  return { call, appended };
}

const LOCAL = 'deploy:local:3000:docker-compose.yml';

describe('deploy and rollback through the gate', () => {
  it('refuses both at level 2 as above_level, logged tool_blocked', async () => {
    const { call, appended } = gateOf(2);
    expect(await call('deploy', LOCAL)).toEqual({ error: 'out of mission grant: above_level' });
    expect(await call('rollback', LOCAL)).toEqual({ error: 'out of mission grant: above_level' });
    expect(appended.map((e) => e.kind)).toEqual(['tool_blocked', 'tool_blocked']);
    expect(appended[0]?.payload).toMatchObject({ tool: 'deploy', class: 'deploy', target: LOCAL });
    expect(appended[1]?.payload).toMatchObject({ tool: 'rollback', class: 'rollback' });
  });

  it('lets the granted compose file and port, and a granted vercel project, through at level 3', async () => {
    const { call, appended } = gateOf(3);
    expect(await call('deploy', LOCAL)).toEqual({});
    expect(await call('rollback', LOCAL)).toEqual({});
    expect(
      await call('deploy', 'deploy:local:3000:./docker-compose.yml'.replace('./', '')),
    ).toEqual({});
    expect(await call('deploy', 'deploy:vercel:habit-web')).toEqual({});
    expect(appended).toEqual([]);
  });

  it.each([
    ['another port, the granted compose file', 'deploy:local:3001:docker-compose.yml'],
    ['the granted port, another compose file', 'deploy:local:3000:other.yml'],
    [
      'the granted port, a compose file in another directory',
      'deploy:local:3000:sub/docker-compose.yml',
    ],
    ['the pre-3.2b form with no compose file', 'deploy:local:3000'],
    ['a compose path that is not in normal form', 'deploy:local:3000:./docker-compose.yml'],
    ['a compose path that climbs out', 'deploy:local:3000:../docker-compose.yml'],
    ['an absolute compose path', 'deploy:local:3000:/docker-compose.yml'],
    ['another vercel project', 'deploy:vercel:other'],
  ])('refuses %s as out_of_grant, logged, never asked', async (_n, target) => {
    const { call, appended } = gateOf(3);
    expect(await call('deploy', target)).toEqual({ error: 'out of mission grant: out_of_grant' });
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({ kind: 'tool_blocked', payload: { gate: 'grant' } });
  });

  it('a local target is matched by grantCovers on the compose file as normalized', () => {
    const g: MissionGrant = {
      deploy: [{ local: { compose: 'deploy/../docker-compose.yml', port: 3000 } }],
    };
    expect(grantCovers(g, 3, { class: 'deploy', target: LOCAL })).toEqual({ ok: true });
    expect(grantCovers(g, 3, { class: 'rollback', target: LOCAL })).toEqual({ ok: true });
    const wrong: MissionGrant = {
      deploy: [{ local: { compose: '/etc/compose.yml', port: 3000 } }],
    };
    expect(grantCovers(wrong, 3, { class: 'deploy', target: LOCAL }).ok).toBe(false);
  });
});

describe('normalizeComposePath (the grant gate copy)', () => {
  // The same table runs against the tools-missions copy in deploy-local.test.ts.
  it.each([
    ['docker-compose.yml', 'docker-compose.yml'],
    ['./docker-compose.yml', 'docker-compose.yml'],
    ['deploy/../compose.yaml', 'compose.yaml'],
    ['deploy//compose.yaml', 'deploy/compose.yaml'],
  ])('%s -> %s', (raw, want) => expect(normalizeComposePath(raw)).toBe(want));

  it.each([
    '/abs.yml',
    '../x.yml',
    'a/../../x.yml',
    '.',
    '',
    'a b.yml',
    'a:b',
    '-f',
    'a\\b',
    7,
    null,
  ])('refuses %j', (raw) => expect(normalizeComposePath(raw)).toBeNull());
});
