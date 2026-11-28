// Plan 08 Task 3.1 — the `desktop.*` config block: defaults, validation,
// unknown-key refusal and the writeConfig round trip.

import { join } from 'node:path';
import { InMemorySecretsResolver, InMemoryStorage } from '@ethosagent/storage-fs';
import { describe, expect, it } from 'vitest';
import {
  configParseNotices,
  DESKTOP_DEFAULTS,
  ethosDir,
  KNOWN_KEY_PREFIXES,
  parseConfigYaml,
  readRawConfig,
  resolveDesktop,
  writeConfig,
} from '../index';

const DIGEST = 'a'.repeat(64);
const IMAGE = `ghcr.io/acme/ethos-desktop@sha256:${DIGEST}`;
const base = ['provider: ollama', 'model: llama3.2', 'apiKey: sk', 'personality: p'];

function parse(...lines: string[]) {
  const cfg = parseConfigYaml([...base, ...lines].join('\n'));
  return { cfg, ...configParseNotices(cfg) };
}

describe('desktop config', () => {
  it('is absent when no desktop key is set, and resolves to the documented defaults', () => {
    const { cfg, errors } = parse();
    expect(cfg.desktop).toBeUndefined();
    expect(errors).toEqual([]);
    expect(resolveDesktop(cfg.desktop)).toEqual({
      enabled: false,
      native: 'off',
      image: undefined,
      variant: 'base',
      resolution: { width: 1280, height: 800 },
      network: 'none',
      limits: { memoryMb: 2048, cpus: 2, shmMb: 512, pids: 512 },
      idleTimeoutMin: 20,
      maxStepsPerRun: 80,
      maxRunMinutes: 30,
      settle: { pollMs: 100, maxMs: 2000 },
      context: { keepScreenshots: 3, ceiling: 6 },
      takeover: { waitMs: 600_000 },
      recording: { frames: true, video: false, retainDays: 14 },
    });
    expect(DESKTOP_DEFAULTS.native).toBe('off');
  });

  it('parses every key', () => {
    const { cfg, errors } = parse(
      'desktop.enabled: true',
      'desktop.native: auto',
      `desktop.image: ${IMAGE}`,
      'desktop.variant: office',
      'desktop.resolution.width: 1920',
      'desktop.resolution.height: 1080',
      'desktop.network: proxy',
      'desktop.limits.memoryMb: 4096',
      'desktop.limits.cpus: 1.5',
      'desktop.limits.shmMb: 1024',
      'desktop.limits.pids: 256',
      'desktop.idleTimeoutMin: 5',
      'desktop.maxStepsPerRun: 40',
      'desktop.maxRunMinutes: 10',
      'desktop.settle.pollMs: 50',
      'desktop.settle.maxMs: 1500',
      'desktop.context.keepScreenshots: 2',
      'desktop.context.ceiling: 4',
      'desktop.takeover.waitMs: 60000',
      'desktop.recording.frames: false',
      'desktop.recording.video: true',
      'desktop.recording.retainDays: 7',
    );
    expect(errors).toEqual([]);
    expect(cfg.desktop).toEqual({
      enabled: true,
      native: 'auto',
      image: IMAGE,
      variant: 'office',
      resolution: { width: 1920, height: 1080 },
      network: 'proxy',
      limits: { memoryMb: 4096, cpus: 1.5, shmMb: 1024, pids: 256 },
      idleTimeoutMin: 5,
      maxStepsPerRun: 40,
      maxRunMinutes: 10,
      settle: { pollMs: 50, maxMs: 1500 },
      context: { keepScreenshots: 2, ceiling: 4 },
      takeover: { waitMs: 60_000 },
      recording: { frames: false, video: true, retainDays: 7 },
    });
  });

  it('requires a digest-pinned image when enabled', () => {
    expect(parse('desktop.enabled: true').errors).toEqual([
      expect.stringMatching(/^desktop\.image: required when desktop\.enabled is true/),
    ]);
    expect(parse('desktop.enabled: true', 'desktop.image: ghcr.io/acme/x:latest').errors).toEqual([
      expect.stringMatching(/^desktop\.image: must be digest-pinned .*'ghcr\.io\/acme\/x:latest'/),
    ]);
    expect(parse('desktop.enabled: true', `desktop.image: ${IMAGE}`).errors).toEqual([]);
  });

  it('does not require an image while disabled, but still refuses an unpinned one', () => {
    expect(parse('desktop.enabled: false').errors).toEqual([]);
    expect(parse('desktop.image: node:24').errors).toHaveLength(1);
  });

  it.each([
    ['desktop.resolution.width: 639', 'desktop.resolution.width'],
    ['desktop.resolution.width: 1921', 'desktop.resolution.width'],
    ['desktop.resolution.height: 479', 'desktop.resolution.height'],
    ['desktop.resolution.height: 1081', 'desktop.resolution.height'],
    ['desktop.resolution.width: wide', 'desktop.resolution.width'],
    ['desktop.network: host', 'desktop.network'],
    ['desktop.variant: eval', 'desktop.variant'],
    ['desktop.native: always', 'desktop.native'],
    ['desktop.enabled: yes', 'desktop.enabled'],
    ['desktop.limits.pids: 0', 'desktop.limits.pids'],
    ['desktop.maxStepsPerRun: -1', 'desktop.maxStepsPerRun'],
    ['desktop.recording.frames: maybe', 'desktop.recording.frames'],
  ])('refuses %s', (line, key) => {
    const { errors, cfg } = parse(line);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(`${key}:`);
    expect(cfg.desktop).toBeUndefined();
  });

  it('accepts the resolution bounds inclusively', () => {
    const { errors } = parse('desktop.resolution.width: 640', 'desktop.resolution.height: 480');
    expect(errors).toEqual([]);
    expect(
      parse('desktop.resolution.width: 1920', 'desktop.resolution.height: 1080').errors,
    ).toEqual([]);
  });

  it('requires keepScreenshots below ceiling, against the effective defaults too', () => {
    expect(
      parse('desktop.context.keepScreenshots: 4', 'desktop.context.ceiling: 4').errors,
    ).toEqual([expect.stringMatching(/^desktop\.context\.keepScreenshots: .*below.*ceiling/)]);
    // ceiling default is 6, so 6 alone is refused.
    expect(parse('desktop.context.keepScreenshots: 6').errors).toHaveLength(1);
    // keep default is 3, so a ceiling of 3 alone is refused.
    expect(parse('desktop.context.ceiling: 3').errors).toHaveLength(1);
    expect(parse('desktop.context.keepScreenshots: 5').errors).toEqual([]);
  });

  it('bounds settle to what desktopd accepts (pollMs 20-1000, maxMs 100-10000)', () => {
    expect(parse('desktop.settle.pollMs: 10').errors).toHaveLength(1);
    expect(parse('desktop.settle.pollMs: 20').errors).toEqual([]);
    expect(parse('desktop.settle.pollMs: 1001').errors).not.toEqual([]);
    expect(parse('desktop.settle.maxMs: 10001').errors).toHaveLength(1);
    expect(parse('desktop.settle.maxMs: 10000').errors).toEqual([]);
  });

  it('requires settle.pollMs not above settle.maxMs', () => {
    expect(parse('desktop.settle.pollMs: 3000').errors).toHaveLength(1);
  });

  it('refuses unknown desktop keys, naming the nearest key', () => {
    const { errors, cfg } = parse('desktop.enabld: true', 'desktop.bogus: 24');
    expect(errors).toEqual([
      "desktop.enabld: unknown key — did you mean 'desktop.enabled'?",
      'desktop.bogus: unknown key.',
    ]);
    expect(cfg.desktop).toBeUndefined();
  });

  it('registers the desktop. family as known', () => {
    expect(KNOWN_KEY_PREFIXES).toContain('desktop.');
  });

  it('round-trips through writeConfig', async () => {
    const storage = new InMemoryStorage();
    await storage.mkdir(ethosDir());
    const original = {
      provider: 'ollama',
      model: 'llama3.2',
      apiKey: 'sk',
      personality: 'p',
      desktop: {
        enabled: true,
        image: IMAGE,
        resolution: { width: 1024, height: 768 },
        limits: { cpus: 1.5 },
        context: { keepScreenshots: 2, ceiling: 5 },
        recording: { frames: false },
      },
    };
    await writeConfig(storage, original, new InMemorySecretsResolver());
    const raw = await storage.read(join(ethosDir(), 'config.yaml'));
    expect(raw).toContain('desktop.resolution.width: 1024');
    expect(raw).toContain('desktop.limits.cpus: 1.5');
    const back = await readRawConfig(storage);
    expect(back?.desktop).toEqual(original.desktop);
  });
});
