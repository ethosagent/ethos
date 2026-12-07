// Task 3.2b: the `local` deploy target. Enforcers: `checkCompose` (compose-check.ts) refuses a compose
// file before any `up`; `createDeployTool` / `createRollbackTool` / `createDeployUndoPort`
// (deploy.ts, deploy-local.ts) run `docker compose` with argv only, in the box, and restore the
// recorded image ids. The sandbox is a fake exec; the undo through the real ledger is
// packages/wiring/src/__tests__/mission-deploy-undo.test.ts.
import { describe, expect, it } from 'vitest';
import { checkCompose } from '../compose-check';
import { normalizeComposePath } from '../compose-path';
import { createDeployUndoPort, type DeployRecipe } from '../deploy';
import {
  COMPOSE,
  composeWith,
  ctx,
  deploySetup,
  IMG_A,
  IMG_B,
  LOCAL_ARGS,
  OK_COMPOSE,
  PORT,
  PREV,
  ROOT,
} from './deploy-fixtures';

const check = (text: string) => checkCompose(text, { port: PORT, composeDir: ROOT, root: ROOT });
const rule = (text: string): string | null => {
  const r = check(text);
  return r.ok ? null : r.rule;
};
const svc = (body: string): string => composeWith(body);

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

describe('checkCompose: only the declared port is published', () => {
  it.each([
    ['loopback short', `    ports:\n      - "127.0.0.1:3000:3000"\n`],
    ['no host ip', `    ports:\n      - "3000:3000"\n`],
    ['with protocol', `    ports:\n      - "3000:80/tcp"\n`],
    ['ipv6 loopback', `    ports:\n      - "[::1]:3000:3000"\n`],
    [
      'long syntax',
      `    ports:\n      - target: 80\n        published: 3000\n        host_ip: 127.0.0.1\n`,
    ],
    ['no ports at all', ''],
    ['expose is not publishing', `    expose:\n      - "9000"\n`],
  ])('accepts %s', (_n, body) => expect(rule(svc(body))).toBeNull());

  it.each([
    ['another host port', `    ports:\n      - "8080:80"\n`],
    ['a second port', `    ports:\n      - "3000:3000"\n      - "4000:4000"\n`],
    ['a container-only port (random host port)', `    ports:\n      - "80"\n`],
    ['a bare number', `    ports:\n      - 80\n`],
    ['a range', `    ports:\n      - "3000-3010:80"\n`],
    ['long syntax with no published port', `    ports:\n      - target: 80\n`],
    ['long syntax, other port', `    ports:\n      - target: 80\n        published: 8080\n`],
  ])('refuses %s as port_not_declared', (_n, body) =>
    expect(rule(svc(body))).toBe('port_not_declared'),
  );

  it('refuses a port on a second service', () => {
    const text = `${OK_COMPOSE}  api:\n    image: api:1\n    ports:\n      - "9000:9000"\n`;
    expect(rule(text)).toBe('port_not_declared');
  });

  it.each([
    `    ports:\n      - "0.0.0.0:3000:3000"\n`,
    `    ports:\n      - "192.168.1.5:3000:3000"\n`,
  ])('refuses a non-loopback bind %#', (body) => expect(rule(svc(body))).toBe('port_not_loopback'));

  it('sees a port smuggled through a YAML merge key', () => {
    const text = `x-base: &base\n  ports:\n    - "8080:80"\nservices:\n  web:\n    image: a:1\n    <<: *base\n`;
    expect(rule(text)).toBe('port_not_declared');
  });
});

describe('checkCompose: nothing that escapes the box', () => {
  it.each([
    ['host network', `    network_mode: host\n`, 'host_network'],
    ['host network (quoted, upper case)', `    network_mode: "HOST"\n`, 'host_network'],
    ['another container network', `    network_mode: "container:abc"\n`, 'host_network'],
    ['privileged', `    privileged: true\n`, 'privileged'],
    ['privileged as a string', `    privileged: "true"\n`, 'privileged'],
    ['host pid', `    pid: host\n`, 'host_namespace'],
    ['host ipc', `    ipc: host\n`, 'host_namespace'],
    [
      'the docker socket',
      `    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n`,
      'docker_socket',
    ],
    [
      'the docker socket, /run',
      `    volumes:\n      - /run/docker.sock:/d.sock:ro\n`,
      'docker_socket',
    ],
    [
      'a socket named like it inside the workspace',
      `    volumes:\n      - ./x/docker.sock:/d.sock\n`,
      'docker_socket',
    ],
    [
      'the docker socket, long syntax',
      `    volumes:\n      - type: bind\n        source: /var/run/docker.sock\n        target: /d.sock\n`,
      'docker_socket',
    ],
    [
      'an absolute host path',
      `    volumes:\n      - /etc:/etc:ro\n`,
      'host_path_outside_workspace',
    ],
    ['the root', `    volumes:\n      - /:/host\n`, 'host_path_outside_workspace'],
    ['a parent directory', `    volumes:\n      - ../other:/x\n`, 'host_path_outside_workspace'],
    [
      'a sibling that shares the prefix',
      `    volumes:\n      - /work/app2:/x\n`,
      'host_path_outside_workspace',
    ],
    [
      'the home directory',
      `    volumes:\n      - ~/.ssh:/root/.ssh\n`,
      'host_path_outside_workspace',
    ],
    [
      'a long-syntax bind outside',
      `    volumes:\n      - type: bind\n        source: /etc\n        target: /x\n`,
      'host_path_outside_workspace',
    ],
    ['variable interpolation', `    ports:\n      - "\${PORT}:3000"\n`, 'compose_interpolation'],
    ['a bare variable', `    command: echo $HOME\n`, 'compose_interpolation'],
    ['extends', `    extends:\n      file: other.yml\n      service: web\n`, 'compose_extends'],
  ])('refuses %s', (_n, body, want) => expect(rule(svc(body))).toBe(want));

  it('accepts a bind inside the workspace, named volumes, and an escaped dollar', () => {
    const body =
      `    volumes:\n      - ./data:/data\n      - /work/app/more:/m\n      - db:/var/lib/db\n` +
      `    command: echo $$HOME\n`;
    expect(rule(svc(body))).toBeNull();
  });

  it('refuses a top-level include, and a secret or config file outside the workspace', () => {
    expect(rule(`include:\n  - other.yml\n${OK_COMPOSE}`)).toBe('compose_include');
    expect(rule(`${OK_COMPOSE}secrets:\n  s:\n    file: /etc/shadow\n`)).toBe(
      'host_path_outside_workspace',
    );
    expect(rule(`${OK_COMPOSE}configs:\n  c:\n    file: ../x\n`)).toBe(
      'host_path_outside_workspace',
    );
    expect(rule(`${OK_COMPOSE}secrets:\n  s:\n    file: ./s.txt\n`)).toBeNull();
  });

  it('refuses text that is not a compose file', () => {
    expect(rule('::: not yaml :::\n\t- [')).toBe('compose_invalid');
    expect(rule('services: 3\n')).toBe('compose_invalid');
    expect(rule('version: "3"\n')).toBe('compose_invalid');
    expect(rule(`${OK_COMPOSE}# ${'x'.repeat(300_000)}\n`)).toBe('compose_too_large');
  });
});

const refusedBefore = (s: ReturnType<typeof deploySetup>) => {
  expect(s.cmds()).toEqual([]);
  expect(s.rows).toEqual([]);
};

describe('deploy local: what runs', () => {
  it('runs `docker compose -f <compose> up -d` in the box, argv only, after reading the images it replaces', async () => {
    const s = deploySetup({ world: { containers: [PREV] } });
    const r = await s.deploy.execute(LOCAL_ARGS as never, ctx());
    expect(r).toMatchObject({ ok: true });
    expect(s.cmds()).toEqual([
      `compose -f ${ROOT}/${COMPOSE} ps -a -q`,
      expect.stringMatching(/^inspect --format .+ a1b2c3d4e5f6$/),
      `compose -f ${ROOT}/${COMPOSE} up -d`,
    ]);
    for (const c of s.calls) {
      expect(c).toMatchObject({ cwd: ROOT, key: 'goal:g1', missionId: 'm1' });
      expect(c.args).not.toContain('-c');
      expect(c.args).not.toContain('sh');
      expect(c.args.some((a) => /[;&|`]/.test(a))).toBe(false);
    }
    expect(s.rows[0]?.input.target).toBe(`deploy:local:${PORT}:${COMPOSE}`);
  });

  it('a compose file that publishes a second port is refused before `up`, with nothing recorded', async () => {
    const body = `    ports:\n      - "3000:3000"\n      - "4000:4000"\n`;
    const s = deploySetup({ files: { [`${ROOT}/${COMPOSE}`]: svc(body) } });
    const r = await s.deploy.execute(LOCAL_ARGS as never, ctx());
    expect(r).toMatchObject({ ok: false, code: 'not_available' });
    expect(r.ok ? '' : r.error).toContain('compose_refused: port_not_declared');
    refusedBefore(s);
  });

  it.each([
    ['host network', `    network_mode: host\n`],
    ['privileged', `    privileged: true\n`],
    ['docker socket', `    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n`],
    ['a host path outside the workspace', `    volumes:\n      - /etc:/etc\n`],
  ])('refuses %s before `up`', async (_n, body) => {
    const s = deploySetup({ files: { [`${ROOT}/${COMPOSE}`]: svc(body) } });
    const r = await s.deploy.execute(LOCAL_ARGS as never, ctx());
    expect(r).toMatchObject({ ok: false });
    refusedBefore(s);
  });

  it('a compose file the box cannot read is refused', async () => {
    const s = deploySetup({ files: {} });
    s.files[`${ROOT}/${COMPOSE}`] = undefined as never;
    const r = await s.deploy.execute(LOCAL_ARGS as never, ctx());
    expect(r.ok ? '' : r.error).toContain('compose_unreadable');
    refusedBefore(s);
  });

  it('images that cannot be read are refused before anything is recorded', async () => {
    const s = deploySetup({ world: { containers: [PREV], failPs: true } });
    const r = await s.deploy.execute(LOCAL_ARGS as never, ctx());
    expect(r).toMatchObject({
      ok: false,
      code: 'execution_failed',
      error: 'previous_images_unreadable',
    });
    expect(s.rows).toEqual([]);
    expect(s.cmds().some((c) => c.includes(' up '))).toBe(false);
  });

  it('a failed `up` settles failed', async () => {
    const s = deploySetup({ world: { failUp: true } });
    const r = await s.deploy.execute(LOCAL_ARGS as never, ctx());
    expect(r).toMatchObject({ ok: false, code: 'execution_failed' });
    expect(s.rows[0]?.state).toBe('failed');
  });

  it('records the intent before `up` runs', async () => {
    const s = deploySetup();
    await s.deploy.execute(LOCAL_ARGS as never, ctx());
    expect(s.stateAtEffect).toEqual(['intent']);
  });
});

describe('rollback local: restores the recorded image digests', () => {
  const two = [PREV, { id: 'b1b2c3d4e5f6', service: 'db', ref: 'postgres:16', image: IMG_B }];

  it('tags every recorded image id back onto its reference, then `up -d` without building or pulling', async () => {
    const s = deploySetup({ world: { containers: two } });
    await s.deploy.execute(LOCAL_ARGS as never, ctx());
    const before = s.calls.length;
    const r = await s.rollback.execute({ ...LOCAL_ARGS, deploy_action_id: 'act1' } as never, ctx());
    expect(r).toMatchObject({ ok: true });
    expect(s.cmds().slice(before)).toEqual([
      `tag ${IMG_B} postgres:16`, // recorded in service order: db, then web
      `tag ${IMG_A} app:1`,
      `compose -f ${ROOT}/${COMPOSE} up -d --no-build --pull never`,
    ]);
    expect(s.rows[1]?.input).toMatchObject({ class: 'rollback', parentActionId: 'act1' });
    expect(s.rows[1]?.state).toBe('done');
  });

  it('the first deploy has nothing to restore, so rollback brings the stack down (volumes kept)', async () => {
    const s = deploySetup();
    await s.deploy.execute(LOCAL_ARGS as never, ctx());
    const before = s.calls.length;
    const r = await s.rollback.execute({ ...LOCAL_ARGS, deploy_action_id: 'act1' } as never, ctx());
    expect(r).toMatchObject({ ok: true });
    expect(s.cmds().slice(before)).toEqual([`compose -f ${ROOT}/${COMPOSE} down`]);
  });

  it('re-checks the compose file: one edited to publish a second port is refused, nothing is restored', async () => {
    const s = deploySetup({ world: { containers: [PREV] } });
    await s.deploy.execute(LOCAL_ARGS as never, ctx());
    s.files[`${ROOT}/${COMPOSE}`] = svc(`    ports:\n      - "3000:3000"\n      - "4000:4000"\n`);
    const before = s.calls.length;
    const r = await s.rollback.execute({ ...LOCAL_ARGS, deploy_action_id: 'act1' } as never, ctx());
    expect(r).toMatchObject({ ok: false });
    expect(
      s
        .cmds()
        .slice(before)
        .some((c) => c.startsWith('tag') || c.includes(' up ')),
    ).toBe(false);
    expect(s.rows[1]?.state).toBe('failed');
  });

  it('refuses a recipe whose image id or reference is not what docker prints', async () => {
    const s = deploySetup({ world: { containers: [PREV] } });
    await s.deploy.execute(LOCAL_ARGS as never, ctx());
    const recipe = s.rows[0]?.input.undoRecipe as DeployRecipe;
    recipe.previousImages = [{ service: 'web', ref: '--rm', id: IMG_A }];
    const before = s.calls.length;
    const r = await s.rollback.execute({ ...LOCAL_ARGS, deploy_action_id: 'act1' } as never, ctx());
    expect(r.ok ? '' : r.error).toContain('invalid_recipe');
    expect(s.calls.length).toBe(before);
  });

  it('a failed `docker tag` fails the rollback', async () => {
    const s = deploySetup({ world: { containers: [PREV] } });
    await s.deploy.execute(LOCAL_ARGS as never, ctx());
    const w = s.deps.exec;
    s.deps.exec = async (a, o) =>
      a[0] === 'tag' ? { code: 1, stdout: '', stderr: 'gone' } : w(a, o);
    const t = (await import('../deploy')).createRollbackTool(s.deps);
    const r = await t.execute({ ...LOCAL_ARGS, deploy_action_id: 'act1' } as never, ctx());
    expect(r).toMatchObject({ ok: false });
    expect(s.rows[1]?.state).toBe('failed');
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
  const action = { missionId: 'm1', goalId: 'g1' };

  it('runs the same restore as the rollback tool', async () => {
    const s = deploySetup();
    const port = createDeployUndoPort({
      exec: s.deps.exec,
      workspaceOf: s.deps.workspaceOf,
      readFile: s.deps.readFile,
    });
    const r = await port(recipe, action);
    expect(r).toMatchObject({ ok: true });
    expect(s.cmds().slice(-2)).toEqual([
      `tag ${IMG_A} app:1`,
      `compose -f ${ROOT}/${COMPOSE} up -d --no-build --pull never`,
    ]);
  });

  it('refuses a recipe that is not valid, and a compose file that no longer passes', async () => {
    const s = deploySetup();
    const port = createDeployUndoPort({
      exec: s.deps.exec,
      workspaceOf: s.deps.workspaceOf,
      readFile: async () => svc(`    privileged: true\n`),
    });
    expect(await port({ ...recipe, compose: '/etc/x' }, action)).toEqual({
      ok: false,
      error: 'invalid_recipe',
    });
    expect(await port(null, action)).toEqual({ ok: false, error: 'invalid_recipe' });
    expect(await port(recipe, action)).toEqual({ ok: false, error: 'compose_refused: privileged' });
    expect(s.calls).toEqual([]);
  });

  it('a mission with no workspace answers a failure, not a host run', async () => {
    const s = deploySetup();
    const port = createDeployUndoPort({
      exec: s.deps.exec,
      workspaceOf: () => null,
      readFile: s.deps.readFile,
    });
    expect(await port(recipe, action)).toEqual({ ok: false, error: 'workspace_unknown' });
    expect(s.calls).toEqual([]);
  });
});
