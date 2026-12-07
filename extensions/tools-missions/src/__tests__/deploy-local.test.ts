// Task 3.2b: the `local` deploy target. Enforcers: `vetCompose`, `previousImages`, `upLocal` and
// `restoreLocal` (deploy-local.ts) resolve the compose file in the box, check the result
// (compose-check.ts; its allowlist is pinned by compose-check.test.ts) and hand the CHECKED bytes to
// docker on stdin. The sandbox is a fake exec; the undo through the real ledger is
// packages/wiring/src/__tests__/mission-deploy-undo.test.ts.
import { describe, expect, it } from 'vitest';
import { normalizeComposePath } from '../compose-path';
import {
  createDeployUndoPort,
  createRollbackTool,
  type DeployActionRow,
  type DeployRecipe,
} from '../deploy';
import { projectNameOf } from '../deploy-local';
import {
  COMPOSE,
  CONFIG,
  ctx,
  dc,
  deploySetup,
  FILE,
  IMG_A,
  IMG_B,
  IMG_C,
  LOCAL_ARGS,
  LOCAL_TARGET,
  LOOP_PORT,
  OK_CONFIG,
  OK_RESOLVED,
  PORT,
  PREV,
  PROJECT,
  ROOT,
  resolvedWith,
  UP,
} from './deploy-fixtures';

const errorOf = (r: { ok: boolean; error?: string }): string => (r.ok ? '' : (r.error ?? ''));
const deployIt = (s: ReturnType<typeof deploySetup>) =>
  s.deploy.execute(LOCAL_ARGS as never, ctx());
const rollbackIt = (s: ReturnType<typeof deploySetup>, id = 'act1') =>
  s.rollback.execute({ ...LOCAL_ARGS, deploy_action_id: id } as never, ctx());

describe('normalizeComposePath', () => {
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

describe('projectNameOf: the project is fixed', () => {
  it('is derived from the mission and the target only, and is a valid compose project name', () => {
    expect(PROJECT).toMatch(/^ethos-m-m1-[0-9a-f]{8}$/);
    expect(projectNameOf('m1', PORT, COMPOSE)).toBe(PROJECT);
    expect(projectNameOf('m1', 3001, COMPOSE)).not.toBe(PROJECT);
    expect(projectNameOf('m1', PORT, 'other.yml')).not.toBe(PROJECT);
    for (const id of ['M1', 'a b', '../x', 'm.1', '-p', 'x'.repeat(80), '']) {
      expect(projectNameOf(id, PORT, COMPOSE)).toMatch(/^ethos-mh-[0-9a-f]{16}-[0-9a-f]{8}$/);
    }
    expect(projectNameOf('m.1', PORT, COMPOSE)).not.toBe(projectNameOf('m-1', PORT, COMPOSE));
  });
});

describe('deploy local: what runs', () => {
  it('runs `docker compose` in the box, argv only: `config` on the file, then ps and up on the checked config', async () => {
    const s = deploySetup({ world: { containers: [PREV] } });
    expect(await deployIt(s)).toMatchObject({ ok: true });
    expect(s.cmds()).toEqual([
      CONFIG,
      dc('ps -a -q'),
      expect.stringMatching(/^inspect --format .+ a1b2c3d4e5f6$/),
      UP,
    ]);
    for (const c of s.calls) {
      expect(c).toMatchObject({ cwd: ROOT, key: 'goal:g1', missionId: 'm1', env: {} });
      expect(c.args).not.toContain('-c');
      expect(c.args).not.toContain('sh');
      expect(c.args.some((a) => /[;&|`]/.test(a))).toBe(false);
    }
    expect(s.rows[0]?.input.target).toBe(LOCAL_TARGET);
  });

  it('`ps` and `up` get the checked config on stdin and never name the file; only `config` reads it', async () => {
    const s = deploySetup();
    await deployIt(s);
    const [config, ...rest] = s.calls.filter((c) => c.args[0] === 'compose');
    expect(config?.stdin).toBeUndefined();
    expect(rest.map((c) => c.args[9])).toEqual(['ps', 'up']);
    for (const c of rest) {
      expect(c.stdin).toBe(OK_CONFIG);
      expect(c.args.slice(0, 9)).toEqual([
        'compose',
        '-p',
        PROJECT,
        '--env-file',
        '/dev/null',
        '--project-directory',
        ROOT,
        '-f',
        '-',
      ]);
      expect(c.args).not.toContain(FILE);
    }
  });

  it('a file swapped after the check never reaches `up` (TOCTOU)', async () => {
    const evil = resolvedWith({ privileged: true, volumes: [] });
    const s = deploySetup();
    s.world.onConfig = () => {
      // the agent rewrites the file, and what compose would resolve from it, right after the check
      s.files[FILE] = 'services:\n  web:\n    image: app:1\n    privileged: true\n';
      s.world.resolved = evil;
    };
    expect(await deployIt(s)).toMatchObject({ ok: true });
    const up = s.calls.find((c) => c.args[9] === 'up');
    expect(up?.stdin).toBe(OK_CONFIG);
    expect(s.calls.some((c) => (c.stdin ?? '').includes('privileged'))).toBe(false);
    expect(s.cmds().filter((c) => c.includes(FILE))).toEqual([CONFIG]);
  });

  it('a top-level `name:` in the file is refused before docker runs (B3)', async () => {
    const s = deploySetup({ files: { [FILE]: `name: victim\nservices:\n  web:\n    image: a\n` } });
    expect(errorOf(await deployIt(s))).toContain('compose_refused: compose_name_not_allowed');
    expect(s.cmds()).toEqual([]);
    expect(s.rows).toEqual([]);
  });

  it.each([
    ['another project name (B3)', { ...OK_RESOLVED, name: 'victim' }, 'compose_project_mismatch'],
    [
      'an escaped dollar that resolved to privileged (B1)',
      resolvedWith({ privileged: true }),
      'compose_key_not_allowed:privileged',
    ],
    [
      'host network',
      resolvedWith({ network_mode: 'host' }),
      'compose_key_not_allowed:network_mode',
    ],
    [
      'a second port',
      resolvedWith({ ports: [LOOP_PORT, { ...LOOP_PORT, published: '4000' }] }),
      'port_not_declared',
    ],
    [
      'the docker socket',
      resolvedWith({
        volumes: [{ type: 'bind', source: '/var/run/docker.sock', target: '/d.sock' }],
      }),
      'docker_socket',
    ],
  ])(
    'refuses %s after `config` and before anything else, with nothing recorded',
    async (_n, resolved, want) => {
      const s = deploySetup({ world: { resolved } });
      const r = await deployIt(s);
      expect(r).toMatchObject({ ok: false, code: 'not_available' });
      expect(errorOf(r)).toBe(`compose_refused: ${want}`);
      expect(s.cmds()).toEqual([CONFIG]);
      expect(s.rows).toEqual([]);
    },
  );

  it.each([
    ['/etc', 'host_path_outside_workspace'],
    ['/work/app2/data', 'host_path_outside_workspace'],
    ['/var/run/docker.sock', 'docker_socket'],
    [null, 'bind_source_unresolvable'],
  ])('a bind whose real path is %s is refused (symlink)', async (real, want) => {
    const s = deploySetup({ world: { links: { [`${ROOT}/data`]: real } } });
    expect(errorOf(await deployIt(s))).toBe(`compose_refused: ${want}`);
    expect(s.cmds()).toEqual([CONFIG]);
  });

  it('a workspace that is itself a symlink is compared by its real path', async () => {
    const links = { [ROOT]: '/real/app', [`${ROOT}/data`]: '/real/app/data' };
    expect(await deployIt(deploySetup({ world: { links } }))).toMatchObject({ ok: true });
  });

  it('a compose file the box cannot read, or that compose rejects, is refused', async () => {
    const gone = deploySetup();
    gone.files[FILE] = undefined as never;
    expect(errorOf(await deployIt(gone))).toBe('compose_unreadable');
    expect(gone.cmds()).toEqual([]);

    const bad = deploySetup({ world: { failConfig: true } });
    expect(errorOf(await deployIt(bad))).toBe('compose_config_failed');
    expect(bad.rows).toEqual([]);

    const junk = deploySetup({ world: { resolved: undefined } });
    junk.deps.composeConfigExec = async () => ({ code: 0, stdout: 'not json', stderr: '' });
    expect(errorOf(await deployIt(junk))).toBe('compose_config_failed');
  });

  it('images that cannot be read, or a container of another project, refuse before anything is recorded', async () => {
    for (const world of [
      { containers: [PREV], failPs: true },
      { containers: [{ ...PREV, project: 'victim' }] },
    ]) {
      const s = deploySetup({ world });
      expect(await deployIt(s)).toMatchObject({
        ok: false,
        code: 'execution_failed',
        error: 'previous_images_unreadable',
      });
      expect(s.rows).toEqual([]);
      expect(s.cmds().some((c) => c.includes(' up '))).toBe(false);
    }
  });

  it('a failed `up` settles failed; the intent is recorded before `up` runs', async () => {
    const s = deploySetup({ world: { failUp: true } });
    expect(await deployIt(s)).toMatchObject({ ok: false, code: 'execution_failed' });
    expect(s.rows[0]?.state).toBe('failed');
    expect(s.stateAtEffect).toEqual(['intent']);
  });
});

describe('rollback local: restores the recorded image digests', () => {
  const two = [PREV, { id: 'b1b2c3d4e5f6', service: 'db', ref: 'postgres:16', image: IMG_B }];
  const withDb = () => {
    const doc = structuredClone(OK_RESOLVED) as { services: Record<string, unknown> };
    doc.services.db = { image: 'postgres:16', networks: { default: null } };
    return doc;
  };
  const tags = { 'app:1': IMG_C, 'postgres:16': IMG_C };
  const after = async (s: ReturnType<typeof deploySetup>) => {
    await deployIt(s);
    return s.calls.length;
  };

  it('re-tags each recorded image id onto the reference the checked config runs, then `up` without building or pulling', async () => {
    const s = deploySetup({ world: { containers: two, resolved: withDb(), tags } });
    const before = await after(s);
    expect(await rollbackIt(s)).toMatchObject({ ok: true });
    expect(s.cmds().slice(before)).toEqual([
      CONFIG,
      'image inspect --format {{.Id}} postgres:16', // recorded in service order: db, then web
      'image inspect --format {{.Id}} app:1',
      `tag ${IMG_B} postgres:16`,
      `tag ${IMG_A} app:1`,
      UP,
    ]);
    expect(s.calls.at(-1)?.stdin).toBe(JSON.stringify(withDb()));
    expect(s.rows[1]?.input).toMatchObject({ class: 'rollback', parentActionId: 'act1' });
    expect(s.rows[1]?.state).toBe('done');
  });

  it('the first deploy has nothing to restore, so rollback brings the stack down: no -v, no --remove-orphans', async () => {
    const s = deploySetup();
    const before = await after(s);
    expect(await rollbackIt(s)).toMatchObject({ ok: true });
    expect(s.cmds().slice(before)).toEqual([CONFIG, dc('down')]);
    expect(s.calls.at(-1)?.stdin).toBe(OK_CONFIG);
  });

  it('re-checks the compose file: one edited to publish a second port is refused, nothing is restored', async () => {
    const s = deploySetup({ world: { containers: [PREV], tags } });
    const before = await after(s);
    s.world.resolved = resolvedWith({ ports: [LOOP_PORT, { ...LOOP_PORT, published: '4000' }] });
    expect(await rollbackIt(s)).toMatchObject({ ok: false });
    expect(s.cmds().slice(before)).toEqual([CONFIG]);
    expect(s.rows[1]?.state).toBe('failed');
  });

  it('refuses a recipe whose image id or reference is not what docker prints', async () => {
    const s = deploySetup({ world: { containers: [PREV] } });
    const before = await after(s);
    const recipe = s.rows[0]?.input.undoRecipe as DeployRecipe;
    recipe.previousImages = [{ service: 'web', ref: '--rm', id: IMG_A }];
    expect(errorOf(await rollbackIt(s))).toContain('invalid_recipe');
    expect(s.calls.length).toBe(before);
  });

  it('restores the prior tags when `up` fails (S3)', async () => {
    const s = deploySetup({ world: { containers: two, resolved: withDb(), tags } });
    const before = await after(s);
    s.world.failUp = true;
    const r = await rollbackIt(s);
    expect(errorOf(r)).toContain('docker_up_failed');
    expect(errorOf(r)).toContain('prior tags restored');
    expect(s.cmds().slice(before).slice(-3)).toEqual([
      UP,
      `tag ${IMG_C} app:1`,
      `tag ${IMG_C} postgres:16`,
    ]);
    expect(s.rows[1]?.state).toBe('failed');
  });

  it('a failed `docker tag` fails the rollback and puts back the tags already moved', async () => {
    const s = deploySetup({ world: { containers: two, resolved: withDb(), tags } });
    const before = await after(s);
    const w = s.deps.dockerHostExec;
    s.deps.dockerHostExec = async (a, o) =>
      a[0] === 'tag' && a[2] === 'app:1' ? { code: 1, stdout: '', stderr: 'gone' } : w(a, o);
    const r = await createRollbackTool(s.deps).execute(
      { ...LOCAL_ARGS, deploy_action_id: 'act1' } as never,
      ctx(),
    );
    expect(errorOf(r)).toContain('docker_tag_failed');
    expect(s.cmds().slice(before).slice(-2)).toEqual([
      `tag ${IMG_B} postgres:16`,
      `tag ${IMG_C} postgres:16`,
    ]);
    expect(s.rows[1]?.state).toBe('failed');
  });

  it('a tag that pointed at nothing is reported as not restored; one already right is not moved', async () => {
    const s = deploySetup({
      world: { containers: two, resolved: withDb(), tags: { 'postgres:16': IMG_B } },
    });
    const before = await after(s);
    s.world.failUp = true;
    const r = await rollbackIt(s);
    expect(errorOf(r)).toContain('prior tags NOT restored: app:1');
    expect(
      s
        .cmds()
        .slice(before)
        .filter((c) => c.startsWith('tag')),
    ).toEqual([`tag ${IMG_A} app:1`]);
  });

  it('never re-tags a digest reference or one the checked config does not run (S3)', async () => {
    const digest = `repo@sha256:${'d'.repeat(64)}`;
    const containers = [
      PREV,
      { id: 'b1b2c3d4e5f6', service: 'db', ref: digest, image: IMG_B },
      { id: 'c1b2c3d4e5f6', service: 'web', ref: 'someone-elses:tag', image: IMG_B },
    ];
    const resolved = withDb();
    resolved.services.db = { image: digest, networks: { default: null } };
    const s = deploySetup({ world: { containers, resolved, tags } });
    const before = await after(s);
    expect(await rollbackIt(s)).toMatchObject({ ok: true });
    expect(
      s
        .cmds()
        .slice(before)
        .filter((c) => /^(tag|image) /.test(c)),
    ).toEqual(['image inspect --format {{.Id}} app:1', `tag ${IMG_A} app:1`]);
    expect(s.rows[1]?.result).toMatchObject({
      restored: [IMG_A],
      notRestorable: [digest, 'someone-elses:tag'],
    });

    const only = deploySetup({ world: { containers: [containers[1] as never], resolved, tags } });
    await deployIt(only);
    expect(errorOf(await rollbackIt(only))).toContain('previous_images_not_restorable');
    expect(only.cmds().some((c) => c.startsWith('tag'))).toBe(false);
  });
});

describe('deploy undo port (what `MissionActionLedger.undo` runs for a deploy row)', () => {
  const recipe: DeployRecipe = {
    kind: 'local',
    compose: COMPOSE,
    port: PORT,
    previousArtifactId: 'local:x',
    previousImages: [{ service: 'web', ref: 'app:1', id: IMG_A }],
  };
  const action = { id: 'act1', missionId: 'm1', goalId: 'g1', target: LOCAL_TARGET };
  const row = (over: Partial<DeployActionRow>): DeployActionRow => ({
    id: 'act1',
    missionId: 'm1',
    actionClass: 'deploy',
    target: LOCAL_TARGET,
    state: 'done',
    parentActionId: null,
    undoRecipeJson: null,
    ...over,
  });
  const portOf = (s: ReturnType<typeof deploySetup>, rows: DeployActionRow[] = [row({})]) =>
    createDeployUndoPort({
      composeConfigExec: s.deps.composeConfigExec,
      dockerHostExec: s.deps.dockerHostExec,
      workspaceOf: s.deps.workspaceOf,
      readFile: s.deps.readFile,
      realpath: s.deps.realpath,
      actions: () => rows,
    });

  it('runs the same restore as the rollback tool', async () => {
    const s = deploySetup({ world: { tags: { 'app:1': IMG_C } } });
    expect(await portOf(s)(recipe, action)).toMatchObject({ ok: true });
    expect(s.cmds().slice(-2)).toEqual([`tag ${IMG_A} app:1`, UP]);
    expect(s.calls.at(-1)?.stdin).toBe(OK_CONFIG);
  });

  it('refuses a recipe that is not valid, and a compose file that no longer passes', async () => {
    const s = deploySetup({ world: { resolved: resolvedWith({ privileged: true }) } });
    const port = portOf(s);
    for (const bad of [{ ...recipe, compose: '/etc/x' }, { ...recipe, port: 3001 }, null]) {
      expect(await port(bad, action)).toEqual({
        ok: false,
        error: 'invalid_recipe',
        attempted: false,
      });
    }
    expect(await port(recipe, { ...action, id: undefined })).toEqual({
      ok: false,
      error: 'invalid_recipe',
      attempted: false,
    });
    expect(s.calls).toEqual([]);
    expect(await port(recipe, action)).toEqual({
      ok: false,
      error: 'compose_refused: compose_key_not_allowed:privileged',
      attempted: false,
    });
    expect(s.cmds()).toEqual([CONFIG]);
  });

  it('refuses a deploy that is not the newest of its target, or was already rolled back (S2)', async () => {
    const s = deploySetup();
    const newer = row({ id: 'act2' });
    expect(await portOf(s, [row({}), newer])(recipe, action)).toEqual({
      ok: false,
      error: 'not_latest_deploy',
      attempted: false,
    });
    const rolledBack = row({ id: 'act3', actionClass: 'rollback', parentActionId: 'act1' });
    expect(await portOf(s, [row({}), rolledBack])(recipe, action)).toEqual({
      ok: false,
      error: 'already_rolled_back',
      attempted: false,
    });
    expect(s.calls).toEqual([]);
    // the ledger's own in-flight `undo` row (an intent) and a newer deploy of ANOTHER target do not count
    const mine = row({ id: 'u1', actionClass: 'undo', parentActionId: 'act1', state: 'intent' });
    const other = row({ id: 'act4', target: 'deploy:local:9:x.yml' });
    expect(await portOf(s, [row({}), mine, other])(recipe, action)).toMatchObject({ ok: true });
  });

  it('a mission with no workspace answers a failure, not a host run', async () => {
    const s = deploySetup();
    const port = createDeployUndoPort({
      composeConfigExec: s.deps.composeConfigExec,
      dockerHostExec: s.deps.dockerHostExec,
      workspaceOf: () => null,
      readFile: s.deps.readFile,
      realpath: s.deps.realpath,
      actions: () => [row({})],
    });
    expect(await port(recipe, action)).toEqual({
      ok: false,
      error: 'workspace_unknown',
      attempted: false,
    });
    expect(s.calls).toEqual([]);
  });
});
