// Task 3.2b review round 2, fix 5: a deploy that changed an image tag is rolled back from the
// recipe. Enforcers: `prepare` (deploy.ts) records `config`, `images` and `previousConfig`;
// `restoreLocal` (deploy-local.ts) checks the current file AND `previousConfig`, then runs `up -f -`
// with the latter.
import { describe, expect, it } from 'vitest';
import type { DeployRecipe } from '../deploy';
import {
  CONFIG,
  ctx,
  deploySetup,
  IMG_A,
  IMG_C,
  LOCAL_ARGS,
  OK_CONFIG,
  OK_RESOLVED,
  PREV,
  resolvedWith,
  UP,
} from './deploy-fixtures';

const errorOf = (r: { ok: boolean; error?: string }): string => (r.ok ? '' : (r.error ?? ''));
const deployIt = (s: ReturnType<typeof deploySetup>) =>
  s.deploy.execute(LOCAL_ARGS as never, ctx());
const rollbackIt = (s: ReturnType<typeof deploySetup>, id: string) =>
  s.rollback.execute({ ...LOCAL_ARGS, deploy_action_id: id } as never, ctx());
const app2 = () => {
  const doc = structuredClone(OK_RESOLVED) as { services: { web: { image: string } } };
  doc.services.web.image = 'app:2';
  return doc;
};

/** Deploy app:1, then (the file now naming app:2, app:1 running) deploy app:2. */
async function twoDeploys() {
  const s = deploySetup({ world: { tags: { 'app:1': IMG_C } } });
  expect(await deployIt(s)).toMatchObject({ ok: true });
  s.world.containers = [PREV];
  s.world.resolved = app2();
  expect(await deployIt(s)).toMatchObject({ ok: true });
  return s;
}

describe('deploy local: the recipe restores from what was recorded', () => {
  it('records this deploy`s checked images and config, and the previous deploy`s config', async () => {
    const s = await twoDeploys();
    const [first, second] = s.rows.map((r) => r.input.undoRecipe as DeployRecipe);
    expect(first).toMatchObject({
      images: { web: 'app:1' },
      config: OK_CONFIG,
      previousConfig: null,
    });
    expect(second).toMatchObject({
      images: { web: 'app:2' },
      config: JSON.stringify(app2()),
      previousConfig: OK_CONFIG,
      previousImages: [{ service: 'web', ref: 'app:1', id: IMG_A }],
    });
  });

  it('deploy app:1 then app:2; rolling back deploy 2 restores app:1', async () => {
    const s = await twoDeploys();
    const before = s.calls.length;
    expect(await rollbackIt(s, 'act2')).toMatchObject({ ok: true });
    // the CURRENT file (app:2) is checked again, then the recorded app:1 config is what runs
    expect(s.cmds().slice(before)).toEqual([
      CONFIG,
      'image inspect --format {{.Id}} app:1',
      `tag ${IMG_A} app:1`,
      UP,
    ]);
    expect(s.calls.at(-1)?.stdin).toBe(OK_CONFIG);
    expect(s.rows[2]?.result).toMatchObject({ restored: [IMG_A], notRestorable: [] });
  });

  it('the recorded previous config is checked again: one that no longer passes is refused before anything runs', async () => {
    const s = await twoDeploys();
    const before = s.calls.length;
    const recipe = s.rows[1]?.input.undoRecipe as DeployRecipe;
    recipe.previousConfig = JSON.stringify(resolvedWith({ privileged: true }));
    const r = await rollbackIt(s, 'act2');
    expect(errorOf(r)).toContain('compose_key_not_allowed:privileged');
    expect(s.cmds().slice(before)).toEqual([CONFIG]);

    recipe.previousConfig = '{not json';
    expect(errorOf(await rollbackIt(s, 'act2'))).toContain('previous_config_invalid');
    expect(s.cmds().slice(before)).toEqual([CONFIG, CONFIG]);
  });

  it('a stack whose checked config is over 64 KiB is refused: compose_too_large_for_recipe', async () => {
    const big = resolvedWith({ command: ['x'.repeat(70 * 1024)] });
    const s = deploySetup({ world: { resolved: big } });
    expect(errorOf(await deployIt(s))).toContain('compose_too_large_for_recipe');
    expect(s.rows).toEqual([]);
    expect(s.cmds()).toEqual([CONFIG]); // nothing but the read-only `config`
  });

  it('a recipe with a previous config over 64 KiB is not a valid recipe', async () => {
    const s = await twoDeploys();
    const recipe = s.rows[1]?.input.undoRecipe as DeployRecipe;
    recipe.previousConfig = ' '.repeat(65 * 1024);
    const before = s.calls.length;
    expect(errorOf(await rollbackIt(s, 'act2'))).toContain('invalid_recipe');
    expect(s.calls.length).toBe(before);
  });
});
