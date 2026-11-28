import { parseConfigYaml } from '@ethosagent/config';
import { EthosError } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { type DesktopCommandDeps, runDesktop } from '../desktop';

const DIGEST = `sha256:${'c'.repeat(64)}`;

function rig(failOn?: (argv: readonly string[]) => boolean) {
  const calls: Array<{ bin: string; argv: readonly string[]; cwd?: string }> = [];
  const lines: string[] = [];
  const deps: DesktopCommandDeps = {
    contextDir: '/repo/extensions/tools-desktop',
    freePort: async () => 49321,
    log: (l) => lines.push(l),
    run: async (bin, argv, opts) => {
      calls.push({ bin, argv, ...(opts?.cwd ? { cwd: opts.cwd } : {}) });
      if (failOn?.(argv)) return { code: 1, stdout: '', stderr: 'it broke' };
      if (argv[0] === 'image' && argv[1] === 'inspect') {
        return { code: 0, stdout: `127.0.0.1:49321/ethos-desktop@${DIGEST}\n`, stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  return { deps, calls, lines };
}

describe('ethos desktop build-image', () => {
  it('builds desktopd, builds the target, pins a digest through a throwaway registry and prints the ref', async () => {
    const { deps, calls, lines } = rig();
    await runDesktop(['build-image', '--variant', 'office'], deps);
    const cmds = calls.map((c) => `${c.bin} ${c.argv.slice(0, 2).join(' ')}`);
    expect(cmds[0]).toBe('pnpm --dir /repo/extensions/tools-desktop');
    expect(calls[0]?.argv).toEqual([
      '--dir',
      '/repo/extensions/tools-desktop',
      'run',
      'build:daemon',
    ]);
    const build = calls.find((c) => c.argv[0] === 'build');
    expect(build?.argv).toEqual([
      'build',
      '--target',
      'office',
      '-f',
      '/repo/extensions/tools-desktop/image/Dockerfile',
      '-t',
      'ethos-desktop:office',
      '/repo/extensions/tools-desktop',
    ]);
    const reg = calls.find((c) => c.argv[0] === 'run');
    expect(reg?.argv).toContain('127.0.0.1:49321:5000');
    expect(calls.some((c) => c.argv[0] === 'push')).toBe(true);
    expect(calls.some((c) => c.argv[0] === 'pull' && c.argv[1]?.includes(`@${DIGEST}`))).toBe(true);
    const last = calls.at(-1);
    expect(last?.argv[0]).toBe('rm');
    expect(lines.join('\n')).toContain(`image: 127.0.0.1:49321/ethos-desktop@${DIGEST}`);
  });

  it('prints a ref that satisfies the digest pin buildDesktopRunArgs enforces', async () => {
    const { deps, lines } = rig();
    await runDesktop(['build-image'], deps);
    const ref = lines.join('\n').match(/image: (\S+)/)?.[1];
    expect(ref).toContain('@sha256:');
  });

  it('prints flat dotted keys that parseConfigYaml turns into an enabled desktop block', async () => {
    const { deps, lines } = rig();
    await runDesktop(['build-image', '--variant', 'office'], deps);
    const printed = lines.filter((l) => l.startsWith('desktop.'));
    expect(printed).toContain('desktop.enabled: true');
    const cfg = parseConfigYaml(
      ['provider: ollama', 'model: m', 'apiKey: k', 'personality: p', ...printed].join('\n'),
    );
    expect(cfg.desktop?.enabled).toBe(true);
    expect(cfg.desktop?.variant).toBe('office');
    expect(cfg.desktop?.image).toContain('@sha256:');
  });

  it('retries the push while the throwaway registry is still starting', async () => {
    let pushes = 0;
    const { deps, calls } = rig();
    const inner = deps.run;
    deps.run = async (bin, argv, opts) => {
      if (argv[0] === 'push' && ++pushes <= 2) {
        calls.push({ bin, argv });
        return { code: 1, stdout: '', stderr: 'connect: connection refused' };
      }
      return inner(bin, argv, opts);
    };
    deps.sleep = async () => undefined;
    await runDesktop(['build-image'], deps);
    expect(calls.filter((c) => c.argv[0] === 'push')).toHaveLength(3);
  });

  it('defaults to the base variant', async () => {
    const { deps, calls } = rig();
    await runDesktop(['build-image'], deps);
    expect(calls.find((c) => c.argv[0] === 'build')?.argv).toContain('base');
  });

  it('removes the throwaway registry even when the push fails', async () => {
    const { deps, calls } = rig((argv) => argv[0] === 'push');
    deps.sleep = async () => undefined;
    await expect(runDesktop(['build-image'], deps)).rejects.toBeInstanceOf(EthosError);
    expect(calls.at(-1)?.argv[0]).toBe('rm');
  });

  it('rejects an unknown variant and unknown subcommands with EthosError', async () => {
    const { deps } = rig();
    await expect(runDesktop(['build-image', '--variant', 'gpu'], deps)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(runDesktop(['frobnicate'], deps)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(runDesktop([], deps)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('turns a failed docker build into an EthosError carrying the stderr tail', async () => {
    const { deps } = rig((argv) => argv[0] === 'build');
    const err = await runDesktop(['build-image'], deps).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EthosError);
    expect(err instanceof EthosError ? err.cause : '').toContain('it broke');
  });
});
