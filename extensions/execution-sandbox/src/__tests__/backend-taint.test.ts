// Once a run has read untrusted output, its later sandbox execs may run (the
// post-read window does not pause contained execution), so the box must not
// hold a plain secret an injected command could send out. Enforcer:
// `SandboxExecutionBackend.exec` (../backend.ts) reading `runTainted`.

import type { ExecOpts, SecretsResolver } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { SandboxExecutionBackend, withheldSecretsNote } from '../backend';
import { collectExec } from '../testing';
import { setup } from './manager-helpers';

const TOKEN = 'ghp_plain_bound_value';
const NPM = 'npm_proxied_bound_value';
const secrets: SecretsResolver = {
  get: async (ref) =>
    ({ 'sandbox/github': TOKEN, 'sandbox/npm': NPM })[ref as 'sandbox/github'] ?? null,
  set: async () => undefined,
  delete: async () => undefined,
  list: async () => [],
};
const env = { GITHUB_TOKEN: 'sandbox/github', NPM_TOKEN: 'sandbox/npm' };

function rig(runTainted?: () => boolean, proxied = true) {
  const s = setup({ mode: 'memory' });
  const backend = new SandboxExecutionBackend({
    manager: s.manager,
    env,
    ...(proxied ? { proxied: new Set(['NPM_TOKEN']) } : {}),
    secrets,
    ...(runTainted ? { runTainted } : {}),
  });
  const run = (cmd: string, opts: ExecOpts = {}) =>
    collectExec(backend.exec(cmd, { workspaceKey: 'goal:g1', ...opts }));
  const execEnvs = () =>
    s.fake.calls
      .filter((c) => c.method === 'exec')
      .map((c) => (c.args[2] as { env: Record<string, string> }).env);
  return { ...s, run, execEnvs };
}

describe('SandboxExecutionBackend — plain secrets withheld from a tainted run', () => {
  it('before taint: the plain binding is in exec env, as today, and no note', async () => {
    const r = rig(() => false);
    const out = await r.run('printenv GITHUB_TOKEN');
    expect(out.stdout).toBe('‹secret:GITHUB_TOKEN›\n');
    expect(r.execEnvs()).toEqual([{ GITHUB_TOKEN: TOKEN }]);
  });

  it('after taint: no plain binding in env, the command runs, the note names it', async () => {
    const r = rig(() => true);
    const out = await r.run('printenv GITHUB_TOKEN; echo ran');
    expect(r.execEnvs()).toEqual([{}]);
    expect(out.stdout).toBe(`${withheldSecretsNote(['GITHUB_TOKEN'], true)}\nran\n`);
    expect(out.stdout).toContain('GITHUB_TOKEN');
    expect(out.stdout).not.toContain(TOKEN);
    // Not secret-bearing: nothing secret entered the box, so the epoch does not move.
    expect(r.ledger.getByKey('goal:g1')?.secretEpoch).toBe(0);
  });

  it('after taint: a caller-passed env of the same name cannot smuggle it back', async () => {
    const r = rig(() => true);
    await r.run('echo hi', { env: { GITHUB_TOKEN: 'x', OTHER: 'o' } });
    expect(r.execEnvs()).toEqual([{ OTHER: 'o' }]);
  });

  it('after taint: every bound value stays in the scrub set, the proxied one too', async () => {
    const r = rig(() => true);
    const out = await r.run(`echo ${TOKEN} ${NPM}`);
    expect(out.stdout).toContain('‹secret:GITHUB_TOKEN› ‹secret:NPM_TOKEN›');
    expect(JSON.stringify(r.manager.activity.tail('goal:g1', 500))).not.toContain(TOKEN);
  });

  it('the note text names names only, and says proxied secrets apply only when some exist', () => {
    expect(withheldSecretsNote(['GITHUB_TOKEN', 'AWS_KEY'], true)).toBe(
      'note: secrets GITHUB_TOKEN, AWS_KEY were withheld from this command because this run read untrusted output; proxied secrets still apply',
    );
    expect(withheldSecretsNote(['GITHUB_TOKEN'], false)).toBe(
      'note: secrets GITHUB_TOKEN were withheld from this command because this run read untrusted output',
    );
  });

  it('only proxied bindings: nothing to withhold, no note', async () => {
    const s = setup({ mode: 'memory' });
    const backend = new SandboxExecutionBackend({
      manager: s.manager,
      env: { NPM_TOKEN: env.NPM_TOKEN },
      proxied: new Set(['NPM_TOKEN']),
      secrets,
      runTainted: () => true,
    });
    const out = await collectExec(backend.exec('echo hi', { workspaceKey: 'goal:g1' }));
    expect(out.stdout).toBe('hi\n');
  });

  it('a throwing taint check fails closed: withheld', async () => {
    const r = rig(() => {
      throw new Error('no taint scope');
    }, false);
    const out = await r.run('echo ran');
    expect(r.execEnvs()).toEqual([{}]);
    expect(out.stdout).toBe(`${withheldSecretsNote(['GITHUB_TOKEN', 'NPM_TOKEN'], false)}\nran\n`);
  });

  it('no taint check wired (a backend built outside a loop): bound as today', async () => {
    const r = rig(undefined, false);
    await r.run('echo hi');
    expect(r.execEnvs()).toEqual([{ GITHUB_TOKEN: TOKEN, NPM_TOKEN: NPM }]);
  });
});
