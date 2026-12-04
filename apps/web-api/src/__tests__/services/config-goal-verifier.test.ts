import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GOAL_VERIFIER_DEFAULTS, parseConfigYaml, resolveGoalVerifier } from '@ethosagent/config';
import { InMemorySecretsResolver, InMemoryStorage } from '@ethosagent/storage-fs';
import {
  GOAL_VERIFIER_CONFIG_DEFAULTS,
  GOAL_VERIFIER_KEYS,
  GoalVerifierConfigPatchSchema,
} from '@ethosagent/web-contracts';
import { beforeEach, describe, expect, it } from 'vitest';
import { ConfigRepository } from '../../repositories/config.repository';
import { ConfigService } from '../../services/config.service';

// Verifier-first goals Task F4: `goals.verifier.*` through `config.get` / `config.update` (the one
// writer the Settings page and the personality editor use), and what the loader reads back.

const DATA = '/ethos';
const BASE =
  'provider: anthropic\nmodel: claude-opus-4-7\napiKey: sk-anthropic-1234567890abcdef\npersonality: researcher\n';
const DIGEST = `sha256:${'b'.repeat(64)}`;

describe('ConfigService goals.verifier.*', () => {
  let storage: InMemoryStorage;
  let service: ConfigService;
  const yaml = async () => (await storage.read(join(DATA, 'config.yaml'))) ?? '';

  beforeEach(async () => {
    storage = new InMemoryStorage();
    const secrets = new InMemorySecretsResolver();
    await storage.mkdir(DATA);
    await storage.write(join(DATA, 'config.yaml'), BASE);
    service = new ConfigService({
      config: new ConfigRepository({ dataDir: DATA, storage, secrets }),
      secrets,
    });
  });

  it('defaults and bounds match the loader', () => {
    const d = GOAL_VERIFIER_DEFAULTS;
    const w = GOAL_VERIFIER_CONFIG_DEFAULTS;
    expect({ ...w, skipOrigins: [...w.skipOrigins], judge: undefined }).toEqual({
      mode: d.mode,
      smallGoalUsd: d.smallGoalUsd,
      skipOrigins: [...d.skipOrigins],
      autoApprove: d.autoApprove,
      memoryMb: d.memoryMb,
      diskMb: d.diskMb,
      maxVerifySec: d.maxVerifySec,
      evidenceRetentionDays: d.evidenceRetentionDays,
      judge: undefined,
    });
    expect(w.judge.sameFamily).toBe(d.sameFamily);
    // The wire's image grammar and the loader's agree on a pinned and a floating ref.
    for (const [ref, ok] of [
      [`img@${DIGEST}`, true],
      ['img:latest', false],
      [`-x@${DIGEST}`, false],
    ] as const) {
      expect(GoalVerifierConfigPatchSchema.safeParse({ image: ref }).success).toBe(ok);
      const load = () => parseConfigYaml(`${BASE}goals.verifier.image: ${ref}\n`);
      if (ok) expect(load).not.toThrow();
      else expect(load).toThrow();
    }
  });

  it('lists every loader key', () => {
    const src = readFileSync(
      join(import.meta.dirname, '../../../../../packages/config/src/builders/goal-verifier.ts'),
      'utf8',
    );
    const keys = new Set<string>();
    for (const m of src.matchAll(/\bp\('([A-Za-z.]+)'\)/g)) keys.add(m[1] as string);
    // `limits` is a group too, but its members are listed one by one below.
    for (const m of src.matchAll(/group\(kv, '([A-Za-z]+)'\)/g))
      if (m[1] !== 'limits') keys.add(m[1] as string);
    const limits = /LIMIT_KEYS[^=]*=\s*new Set\(\[([^\]]+)\]/.exec(src)?.[1] ?? '';
    for (const m of limits.matchAll(/'(\w+)'/g)) keys.add(`limits.${m[1]}`);
    expect([...keys].sort()).toEqual([...GOAL_VERIFIER_KEYS].sort());
  });

  it('an absent block reads as the documented defaults', async () => {
    expect((await service.get()).goalVerifier).toEqual({
      mode: 'off',
      personalities: [],
      smallGoalUsd: 0.5,
      skipOrigins: ['cron', 'watcher'],
      autoApprove: 'never',
      image: '',
      images: {},
      memoryMb: 2048,
      diskMb: 8192,
      maxVerifySec: 1800,
      judge: { models: [], sameFamily: 'review' },
      families: {},
      channelApprovers: {},
      evidenceRetentionDays: 180,
      limits: {
        listingBytes: null,
        fileBytes: null,
        utilityTimeoutSec: null,
        preludeTimeoutSec: null,
        cpTimeoutSec: null,
      },
    });
  });

  it('round-trips every key and the loader reads them back', async () => {
    await service.update({
      goalVerifier: {
        mode: 'optional',
        personalities: ['coder', 'engineer'],
        smallGoalUsd: 1.25,
        skipOrigins: ['cron'],
        autoApprove: 't0',
        image: `img@${DIGEST}`,
        images: { postgres: `pg@${DIGEST}`, mysql: `my@${DIGEST}` },
        memoryMb: 4096,
        diskMb: 0,
        maxVerifySec: 600,
        judge: { models: ['gpt-review', 'gemini-review'], sameFamily: 'allow' },
        families: { 'gpt-review': 'openai' },
        channelApprovers: { slack: ['U012ABC', 'U034DEF'] },
        evidenceRetentionDays: 30,
        limits: {
          listingBytes: 100,
          fileBytes: 200,
          utilityTimeoutSec: 5,
          preludeTimeoutSec: 6,
          cpTimeoutSec: 7,
        },
      },
    });
    const written = await yaml();
    expect(written).toContain('goals.verifier.mode: optional');
    expect(written).toContain('goals.verifier.personalities: coder,engineer');
    expect(written).toContain(`goals.verifier.images.postgres: "pg@${DIGEST}"`);
    expect(written).toContain('goals.verifier.limits.cpTimeoutSec: 7');
    const view = (await service.get()).goalVerifier;
    expect(view).toMatchObject({
      mode: 'optional',
      personalities: ['coder', 'engineer'],
      autoApprove: 't0',
      diskMb: 0,
      judge: { models: ['gpt-review', 'gemini-review'], sameFamily: 'allow' },
      channelApprovers: { slack: ['U012ABC', 'U034DEF'] },
      limits: { fileBytes: 200 },
    });
    // The loader (the CLI and the gateway) agrees, key by key.
    const loaded = resolveGoalVerifier(parseConfigYaml(written));
    expect(loaded.mode).toBe('optional');
    expect(loaded.personalities).toEqual(new Set(['coder', 'engineer']));
    expect(loaded.images.byDriver).toEqual({ postgres: `pg@${DIGEST}`, mysql: `my@${DIGEST}` });
    expect(loaded.judge).toEqual({ models: ['gpt-review', 'gemini-review'], sameFamily: 'allow' });
    expect(loaded.families).toEqual({ 'gpt-review': 'openai' });
    expect(loaded.evidenceRetentionDays).toBe(30);
    expect(loaded.limits.cpTimeoutSec).toBe(7);
  });

  it('null clears a key; a record entry set to null is removed; [] clears a list', async () => {
    await service.update({
      goalVerifier: {
        mode: 'required',
        personalities: ['coder'],
        images: { postgres: `pg@${DIGEST}`, mysql: `my@${DIGEST}` },
        families: { a: 'meta' },
        limits: { fileBytes: 9 },
      },
    });
    await service.update({
      goalVerifier: {
        mode: null,
        personalities: [],
        images: { postgres: null },
        families: { a: null },
        limits: { fileBytes: null },
      },
    });
    const view = (await service.get()).goalVerifier;
    expect(view.mode).toBe('off');
    expect(view.personalities).toEqual([]);
    expect(view.images).toEqual({ mysql: `my@${DIGEST}` });
    expect(view.families).toEqual({});
    expect(view.limits.fileBytes).toBeNull();
    expect(await yaml()).not.toContain('goals.verifier.mode');
  });

  it('an empty skipOrigins list means skip nothing, not the default', async () => {
    await service.update({ goalVerifier: { skipOrigins: [] } });
    expect((await service.get()).goalVerifier.skipOrigins).toEqual([]);
    expect(resolveGoalVerifier(parseConfigYaml(await yaml())).skipOrigins).toEqual(new Set());
    await service.update({ goalVerifier: { skipOrigins: null } });
    expect((await service.get()).goalVerifier.skipOrigins).toEqual(['cron', 'watcher']);
  });

  it('keeps goals.allowCheckCommands and other keys on a verifier save', async () => {
    await storage.write(join(DATA, 'config.yaml'), `${BASE}goals.allowCheckCommands: true\n`);
    await service.update({ goalVerifier: { mode: 'optional' } });
    expect(parseConfigYaml(await yaml()).goals?.allowCheckCommands).toBe(true);
  });
});
