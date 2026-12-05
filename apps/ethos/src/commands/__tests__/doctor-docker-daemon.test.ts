// Plan actionable-failures D13 / K4: `ethos doctor` runs `docker info` itself (once) when at least
// one personality resolves to docker, and prints its stderr when the daemon is unreachable.
import { type EthosConfig, parseConfigYaml } from '@ethosagent/config';
import type { PersonalityConfig } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { checkDockerSandbox, dockerSandboxLines } from '../doctor-decisions';

const BASE = ['provider: anthropic', 'model: claude-opus-4-7', 'personality: trader'];
const cfg = (...lines: string[]): EthosConfig => parseConfigYaml([...BASE, ...lines].join('\n'));
const NOT_CONTAINERIZED = { env: {}, fileExists: () => false, readFile: () => null };
const IMAGE = `node@sha256:${'f'.repeat(64)}`;
const PEOPLE = [
  { id: 'trader', name: 'Trader', toolset: ['terminal', 'read_file'] },
  { id: 'coder', name: 'Coder', toolset: ['run_code'] },
  { id: 'chatty', name: 'Chatty', toolset: ['read_file'] },
] as PersonalityConfig[];

function plain(lines: string[]): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI escapes.
  return lines.join('\n').replace(/\x1b\[[0-9;]*m/g, '');
}

describe('ethos doctor — docker daemon row', () => {
  it('an unreachable daemon: the stderr is in the report and printed, probed exactly once', async () => {
    const probe = vi.fn(async () => ({
      ok: false,
      stderr: 'permission denied while trying to connect to the docker API',
    }));
    const report = await checkDockerSandbox(cfg(`execution.docker.image: ${IMAGE}`), PEOPLE, {
      containerized: NOT_CONTAINERIZED,
      probeDaemon: probe,
    });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(report.daemon).toEqual({
      ok: false,
      stderr: 'permission denied while trying to connect to the docker API',
    });
    const text = plain(dockerSandboxLines(report));
    expect(text).toContain('docker daemon not reachable');
    expect(text).toContain('permission denied while trying to connect to the docker API');
  });

  it('a reachable daemon prints a reachable row', async () => {
    const report = await checkDockerSandbox(cfg(`execution.docker.image: ${IMAGE}`), PEOPLE, {
      containerized: NOT_CONTAINERIZED,
      probeDaemon: async () => ({ ok: true, stderr: '' }),
    });
    expect(plain(dockerSandboxLines(report))).toContain('daemon:      reachable');
  });

  it('no docker personality: the daemon is never probed and no row is printed', async () => {
    const probe = vi.fn(async () => ({ ok: false, stderr: 'x' }));
    const report = await checkDockerSandbox(
      cfg(`execution.docker.image: ${IMAGE}`),
      [PEOPLE[2]] as PersonalityConfig[],
      { containerized: NOT_CONTAINERIZED, probeDaemon: probe },
    );
    expect(probe).not.toHaveBeenCalled();
    expect(report.daemon).toBeUndefined();
    expect(dockerSandboxLines(report)).toEqual([]);
  });

  it('without a probe the report is unchanged (existing callers)', async () => {
    const report = await checkDockerSandbox(cfg(`execution.docker.image: ${IMAGE}`), PEOPLE, {
      containerized: NOT_CONTAINERIZED,
    });
    expect(report.daemon).toBeUndefined();
  });
});
