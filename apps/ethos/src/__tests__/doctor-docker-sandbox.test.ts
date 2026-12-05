import { type EthosConfig, parseConfigYaml } from '@ethosagent/config';
import type { PersonalityConfig } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { checkDockerSandbox, dockerSandboxLines } from '../commands/doctor';

// `ethos doctor` names every personality whose exec tools will refuse because
// the docker posture has no `execution.docker.image` — the swing-trader goal
// run found out one `terminal` call at a time.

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

describe('ethos doctor — docker sandbox image', () => {
  it('flags docker-posture personalities when no image is configured', async () => {
    const report = await checkDockerSandbox(cfg('execution.docker.cpu: 2'), PEOPLE, {
      containerized: NOT_CONTAINERIZED,
    });
    expect(report.image).toBeUndefined();
    expect(report.dockerPersonalities).toEqual(['coder', 'trader']);
    expect(report.missingMessage).toMatch(/^Docker sandbox has no image configured/);
    const text = plain(dockerSandboxLines(report));
    expect(text).toContain(
      'docker posture, no image configured → exec tools will fail for: coder, trader',
    );
    expect(text).toContain('execution.docker.image: <image>@sha256:<digest>');
  });

  it('prints the image when one is configured', async () => {
    const report = await checkDockerSandbox(cfg(`execution.docker.image: ${IMAGE}`), PEOPLE, {
      containerized: NOT_CONTAINERIZED,
    });
    expect(report).toEqual({ image: IMAGE, dockerPersonalities: ['coder', 'trader'] });
    expect(plain(dockerSandboxLines(report))).toBe(`     docker:      ${IMAGE} (coder, trader)`);
  });

  it('says nothing when no personality runs in docker', async () => {
    const report = await checkDockerSandbox(cfg(), [PEOPLE[1]] as PersonalityConfig[], {
      containerized: NOT_CONTAINERIZED,
    });
    expect(report.dockerPersonalities).toEqual([]);
    expect(dockerSandboxLines(report)).toEqual([]);
  });

  it('honours execution.containerized: true — exec runs local, nothing to flag', async () => {
    const report = await checkDockerSandbox(cfg('execution.containerized: true'), PEOPLE, {
      containerized: NOT_CONTAINERIZED,
    });
    expect(report.dockerPersonalities).toEqual([]);
    expect(report.missingMessage).toBeUndefined();
  });

  it('treats an unpinned image as missing (the config owner dropped it)', async () => {
    const report = await checkDockerSandbox(
      cfg('execution.docker.image: node:24-bookworm'),
      PEOPLE,
      { containerized: NOT_CONTAINERIZED },
    );
    expect(report.image).toBeUndefined();
    expect(report.missingMessage).toBeDefined();
  });

  it('names the sandbox key when a provider is set but a docker personality is not routed', async () => {
    const report = await checkDockerSandbox(cfg('execution.sandbox.provider: fake'), PEOPLE, {
      containerized: NOT_CONTAINERIZED,
    });
    expect(report.dockerPersonalities).toEqual(['coder', 'trader']);
    const text = plain(dockerSandboxLines(report));
    expect(text).toContain(
      "⚠  A cloud sandbox provider is configured (execution.sandbox.provider: fake) but personality 'trader' is not routed to it; set execution.sandbox.for.trader: fake (Personalities → trader → Execution → Cloud sandbox provider, or Settings → Execution → Sandbox) and restart.",
    );
    expect(text).toContain("personality 'coder' is not routed to it");
    expect(text).not.toContain("'chatty'");
  });

  it('reports a pinned personality as routed, not as docker, and drops its hint', async () => {
    const report = await checkDockerSandbox(
      cfg('execution.sandbox.provider: fake', 'execution.sandbox.for.trader: fake'),
      PEOPLE,
      { containerized: NOT_CONTAINERIZED },
    );
    expect(report.dockerPersonalities).toEqual(['coder']);
    expect(report.routed).toEqual(['trader → fake']);
    const text = plain(dockerSandboxLines(report));
    expect(text).toContain('sandbox for: trader → fake');
    expect(text).not.toContain("personality 'trader' is not routed");
  });

  it('no hint when no sandbox is configured', async () => {
    const report = await checkDockerSandbox(cfg(), PEOPLE, { containerized: NOT_CONTAINERIZED });
    expect(report.notRouted).toBeUndefined();
    expect(report.routed).toBeUndefined();
  });
});
