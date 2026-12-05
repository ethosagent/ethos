// Plan actionable-failures §4.6 / L1.7: `ethos doctor` says when the configured sandbox image
// is not in the local Docker cache, before a turn's `terminal` call finds out.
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
  { id: 'chatty', name: 'Chatty', toolset: ['read_file'] },
  { id: 'coder', name: 'Coder', toolset: ['run_code'] },
] as PersonalityConfig[];

function plain(lines: string[]): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI escapes.
  return lines.join('\n').replace(/\x1b\[[0-9;]*m/g, '');
}

describe('ethos doctor — docker image presence', () => {
  it('missing: the report says so and the lines carry the pull command', async () => {
    const inspect = vi.fn(async () => 'missing' as const);
    const report = await checkDockerSandbox(cfg(`execution.docker.image: ${IMAGE}`), PEOPLE, {
      containerized: NOT_CONTAINERIZED,
      inspectImage: inspect,
    });
    expect(inspect).toHaveBeenCalledWith(IMAGE);
    expect(report.imagePulled).toBe('missing');
    const text = plain(dockerSandboxLines(report));
    expect(text).toContain('⚠  docker image not pulled → exec tools will fail for: coder, trader');
    expect(text).toContain(`docker pull ${IMAGE}`);
  });

  it('present: no warning', async () => {
    const report = await checkDockerSandbox(cfg(`execution.docker.image: ${IMAGE}`), PEOPLE, {
      containerized: NOT_CONTAINERIZED,
      inspectImage: async () => 'present',
    });
    expect(report.imagePulled).toBe('present');
    const text = plain(dockerSandboxLines(report));
    expect(text).not.toContain('not pulled');
    expect(text).not.toContain('docker pull');
  });

  it('unknown: no extra line (the daemon row speaks)', async () => {
    const report = await checkDockerSandbox(cfg(`execution.docker.image: ${IMAGE}`), PEOPLE, {
      containerized: NOT_CONTAINERIZED,
      inspectImage: async () => 'unknown',
    });
    expect(report.imagePulled).toBe('unknown');
    expect(plain(dockerSandboxLines(report))).toBe(`     docker:      ${IMAGE} (coder, trader)`);
  });

  it('no docker personalities: the inspector is never called', async () => {
    const inspect = vi.fn(async () => 'missing' as const);
    const report = await checkDockerSandbox(
      cfg(`execution.docker.image: ${IMAGE}`),
      [PEOPLE[1]] as PersonalityConfig[],
      { containerized: NOT_CONTAINERIZED, inspectImage: inspect },
    );
    expect(inspect).not.toHaveBeenCalled();
    expect(report.imagePulled).toBeUndefined();
  });

  it('no image configured: the inspector is never called', async () => {
    const inspect = vi.fn(async () => 'missing' as const);
    const report = await checkDockerSandbox(cfg(), PEOPLE, {
      containerized: NOT_CONTAINERIZED,
      inspectImage: inspect,
    });
    expect(inspect).not.toHaveBeenCalled();
    expect(report.imagePulled).toBeUndefined();
  });

  it('without an inspector the report is unchanged (existing callers)', async () => {
    const report = await checkDockerSandbox(cfg(`execution.docker.image: ${IMAGE}`), PEOPLE, {
      containerized: NOT_CONTAINERIZED,
    });
    expect(report.imagePulled).toBeUndefined();
  });
});
