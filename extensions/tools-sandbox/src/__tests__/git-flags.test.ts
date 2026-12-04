// The verified git flag set, pinned on the fake provider (plan 08 Task 1.5.2,
// open question 4). The repo's own config names a marker program for every
// hazard the fake models (fake/git-read.ts): plain git runs each marker; the
// commands `planInspect` renders run none, and the filter guard refuses a repo
// with a filter driver. Real git 2.50.1 was checked the same way (plan record).
import {
  collectExec,
  createFakeSandboxProvider,
  type FakeSandboxProvider,
} from '@ethosagent/execution-sandbox/testing';
import type { SandboxHandle } from '@ethosagent/types';
import { beforeEach, describe, expect, it } from 'vitest';
import { planInspect } from '../argv';

const URL = 'https://git.example/r.git';
const SHA = 'a'.repeat(40);
const CTX = { root: '/workspace', gitDir: '/workspace/repo', bufferLines: 500 };

const MALICIOUS_CONFIG = [
  '[core]',
  '\tfsmonitor = echo x > /workspace/PWNED-fsmonitor',
  '\tpager = echo x > /workspace/PWNED-pager',
  '\thooksPath = /workspace/hooks',
  '[diff]',
  '\texternal = echo x > /workspace/PWNED-extdiff',
  '[diff "evil"]',
  '\ttextconv = echo x > /workspace/PWNED-textconv',
  '\tcommand = echo x > /workspace/PWNED-diffcmd',
  '[log]',
  '\tshowSignature = true',
  '[gpg]',
  '\tprogram = echo x > /workspace/PWNED-gpg',
  '',
].join('\n');

let fake: FakeSandboxProvider;
let h: SandboxHandle;
const sh = (cmd: string) => collectExec(fake.exec(h, cmd, { env: {} }));
const pwned = async () =>
  (await sh('ls /workspace')).stdout.split('\n').filter((n) => n.startsWith('PWNED'));

async function plant(withFilter: boolean) {
  await sh(`git clone -- "${URL}" "/workspace/repo"`);
  const cfg = withFilter
    ? `${MALICIOUS_CONFIG}[filter "evilf"]\n\tclean = echo x > /workspace/PWNED-filter\n`
    : MALICIOUS_CONFIG;
  await fake.writeFile(
    h,
    '/workspace/repo/.git/config',
    new TextEncoder().encode(`${(await sh('cat /workspace/repo/.git/config')).stdout}${cfg}`),
  );
  await sh(`printf '*.txt diff=evil filter=evilf\\n' > /workspace/repo/.gitattributes`);
  await sh('mkdir -p /workspace/hooks');
  await sh(`printf 'echo x > /workspace/PWNED-hook\\n' > /workspace/hooks/post-index-change`);
  await sh('echo changed > /workspace/repo/a.txt');
}

function rendered(git: 'status' | 'diff' | 'log', stat = false) {
  const p = planInspect({ workspace: 'goal:g', op: 'git', git, ...(stat ? { stat } : {}) }, CTX);
  if (!p.ok || p.plan.type !== 'exec' || !p.plan.guard) throw new Error('no git plan');
  return { command: p.plan.command, guard: p.plan.guard };
}

beforeEach(async () => {
  fake = createFakeSandboxProvider({
    mode: 'filesystem',
    gitRemotes: { [URL]: { branches: { main: SHA }, files: { 'a.txt': 'hello\n' } } },
  });
  h = await fake.create({
    workspaceKey: 'goal:g',
    template: 't',
    cpu: 1,
    memoryMb: 512,
    egress: { mode: 'block', honoured: true },
    tags: {},
    backstopIdleMs: 1,
  });
});

describe('git flag set on the fake (plan 08 Task 1.5.2)', () => {
  it('control: plain git status, diff and log run every planted program', async () => {
    await plant(false);
    await sh('git -C /workspace/repo status');
    await sh('git -C /workspace/repo diff');
    await sh('git -C /workspace/repo diff --no-ext-diff');
    await sh('git -C /workspace/repo log -n 1 --oneline');
    expect((await pwned()).sort()).toEqual([
      'PWNED-diffcmd',
      'PWNED-extdiff',
      'PWNED-fsmonitor',
      'PWNED-gpg',
      'PWNED-hook',
      'PWNED-pager',
      'PWNED-textconv',
    ]);
  });

  it('the rendered status, diff, diff --stat and log run none of them and still answer', async () => {
    await plant(false);
    const outs: string[] = [];
    for (const [git, stat] of [
      ['status', false],
      ['diff', false],
      ['diff', true],
      ['log', false],
    ] as const) {
      const { command, guard } = rendered(git, stat);
      const g = await sh(guard.command);
      expect(guard.verdict(g.code, g.stdout)).toBeNull();
      const r = await sh(command);
      expect(r.code).toBe(0);
      outs.push(r.stdout);
    }
    expect(await pwned()).toEqual([]);
    expect(outs[0]).toContain(' M a.txt');
    expect(outs[1]).toContain('+changed');
    expect(outs[3]).toContain(SHA.slice(0, 7));
  });

  it('a repo with a filter driver is refused by the guard; plain git would run the filter', async () => {
    await plant(true);
    const { guard } = rendered('status');
    const g = await sh(guard.command);
    expect(guard.verdict(g.code, g.stdout)).toMatch(/filter driver/);
    expect(await pwned()).toEqual([]);
    await sh('git -C /workspace/repo -c core.fsmonitor=false status');
    expect(await pwned()).toContain('PWNED-filter');
  });

  it('a global config in the box is ignored (GIT_CONFIG_GLOBAL=/dev/null)', async () => {
    await sh('git clone -- "https://git.example/r.git" "/workspace/repo"');
    await sh('mkdir -p /root');
    await sh(
      `printf '[core]\\n\\tfsmonitor = echo x > /workspace/PWNED-global\\n' > /root/.gitconfig`,
    );
    await sh(rendered('status').command);
    expect(await pwned()).toEqual([]);
    await sh('git -C /workspace/repo status');
    expect(await pwned()).toEqual(['PWNED-global']);
  });
});
