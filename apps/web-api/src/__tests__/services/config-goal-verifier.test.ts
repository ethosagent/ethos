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
  });

  // Rule 12: what enforces "the wire schema never admits a value the loader refuses". Each case is one boundary:
  // `patch` through the wire schema and the real writer (config.update), `line` through the loader's own parser.
  // `stricter` marks a bound the wire deliberately tightens (the loader would accept `line`); none today.
  const L = 'goals.verifier.';
  const BOUNDARIES: Array<{
    name: string;
    patch: Record<string, unknown>;
    line: string;
    stricter?: boolean;
  }> = [
    { name: 'image pinned', patch: { image: `img@${DIGEST}` }, line: `image: img@${DIGEST}` },
    { name: 'image floating', patch: { image: 'img:latest' }, line: 'image: img:latest' },
    { name: 'image leading dash', patch: { image: `-x@${DIGEST}` }, line: `image: -x@${DIGEST}` },
    { name: 'memoryMb 127', patch: { memoryMb: 127 }, line: 'memoryMb: 127' },
    { name: 'memoryMb 128', patch: { memoryMb: 128 }, line: 'memoryMb: 128' },
    { name: 'diskMb -1', patch: { diskMb: -1 }, line: 'diskMb: -1' },
    { name: 'diskMb 0', patch: { diskMb: 0 }, line: 'diskMb: 0' },
    { name: 'maxVerifySec 9', patch: { maxVerifySec: 9 }, line: 'maxVerifySec: 9' },
    { name: 'maxVerifySec 10', patch: { maxVerifySec: 10 }, line: 'maxVerifySec: 10' },
    { name: 'maxVerifySec 86400', patch: { maxVerifySec: 86_400 }, line: 'maxVerifySec: 86400' },
    { name: 'maxVerifySec 86401', patch: { maxVerifySec: 86_401 }, line: 'maxVerifySec: 86401' },
    { name: 'retention 0', patch: { evidenceRetentionDays: 0 }, line: 'evidenceRetentionDays: 0' },
    { name: 'retention 1', patch: { evidenceRetentionDays: 1 }, line: 'evidenceRetentionDays: 1' },
    {
      name: 'listingBytes 0',
      patch: { limits: { listingBytes: 0 } },
      line: 'limits.listingBytes: 0',
    },
    { name: 'fileBytes 1', patch: { limits: { fileBytes: 1 } }, line: 'limits.fileBytes: 1' },
    ...['utilityTimeoutSec', 'preludeTimeoutSec', 'cpTimeoutSec'].flatMap((k) => [
      { name: `${k} 0`, patch: { limits: { [k]: 0 } }, line: `limits.${k}: 0` },
      { name: `${k} max`, patch: { limits: { [k]: 2_147_483 } }, line: `limits.${k}: 2147483` },
      { name: `${k} max+1`, patch: { limits: { [k]: 2_147_484 } }, line: `limits.${k}: 2147484` },
    ]),
    { name: 'usd 0', patch: { smallGoalUsd: 0 }, line: 'smallGoalUsd: 0' },
    { name: 'usd 0.5', patch: { smallGoalUsd: 0.5 }, line: 'smallGoalUsd: 0.5' },
    { name: 'usd 0.0001', patch: { smallGoalUsd: 0.0001 }, line: 'smallGoalUsd: 0.0001' },
    { name: 'usd -1', patch: { smallGoalUsd: -1 }, line: 'smallGoalUsd: -1' },
    { name: 'usd 1e-7', patch: { smallGoalUsd: 1e-7 }, line: 'smallGoalUsd: 1e-7' },
    { name: 'usd 1e21', patch: { smallGoalUsd: 1e21 }, line: 'smallGoalUsd: 1e+21' },
    { name: 'usd NaN', patch: { smallGoalUsd: Number.NaN }, line: 'smallGoalUsd: NaN' },
    { name: 'usd Infinity', patch: { smallGoalUsd: Infinity }, line: 'smallGoalUsd: Infinity' },
    // F4 minor: a hand-written value the loader accepts must not be refused by the wire, or one such value
    // blocks every Settings Save. Only what the writer would serialize in exponent form stays refused.
    { name: 'usd 1e6+1', patch: { smallGoalUsd: 1_000_001 }, line: 'smallGoalUsd: 1000001' },
    { name: 'usd 2e6', patch: { smallGoalUsd: 2_000_000 }, line: 'smallGoalUsd: 2000000' },
    { name: 'usd 5 decimals', patch: { smallGoalUsd: 0.00001 }, line: 'smallGoalUsd: 0.00001' },
    { name: 'usd 0.12345', patch: { smallGoalUsd: 0.12345 }, line: 'smallGoalUsd: 0.12345' },
    {
      name: 'retention 40000',
      patch: { evidenceRetentionDays: 40_000 },
      line: 'evidenceRetentionDays: 40000',
    },
    {
      name: 'approver with an inner space',
      patch: { channelApprovers: { slack: ['U 1'] } },
      line: 'channelApprovers.slack: U 1',
    },
    { name: 'personality ok', patch: { personalities: ['a-b_1'] }, line: 'personalities: a-b_1' },
    { name: 'personality dash', patch: { personalities: ['-x'] }, line: 'personalities: -x' },
    { name: 'personality dot', patch: { personalities: ['a.b'] }, line: 'personalities: a.b' },
    { name: 'origin ok', patch: { skipOrigins: ['cron:x'] }, line: 'skipOrigins: cron:x' },
    { name: 'origin bad', patch: { skipOrigins: ['-x'] }, line: 'skipOrigins: -x' },
    {
      name: 'judge alias ok',
      patch: { judge: { models: ['gpt.5-x'] } },
      line: 'judge.models: gpt.5-x',
    },
    { name: 'judge alias bad', patch: { judge: { models: ['-x'] } }, line: 'judge.models: -x' },
    { name: 'family ok', patch: { families: { a: 'meta-2' } }, line: 'families.a: meta-2' },
    { name: 'family bad', patch: { families: { a: '-meta' } }, line: 'families.a: -meta' },
    { name: 'family alias bad', patch: { families: { '-a': 'meta' } }, line: 'families.-a: meta' },
    {
      name: 'approvers platform ok',
      patch: { channelApprovers: { slack: ['U1'] } },
      line: 'channelApprovers.slack: U1',
    },
    {
      name: 'approvers platform bad',
      patch: { channelApprovers: { Slack: ['U1'] } },
      line: 'channelApprovers.Slack: U1',
    },
    {
      name: 'images driver bad',
      patch: { images: { Pg: `i@${DIGEST}` } },
      line: `images.Pg: i@${DIGEST}`,
    },
  ];

  it.each(BOUNDARIES)(
    'wire schema and loader agree at: $name',
    async ({ patch, line, stricter }) => {
      const wire = GoalVerifierConfigPatchSchema.safeParse(patch);
      let loaderOk = true;
      try {
        parseConfigYaml(`${BASE}${L}${line}\n`);
      } catch {
        loaderOk = false;
      }
      if (stricter) {
        expect(loaderOk).toBe(true);
        expect(wire.success).toBe(false);
        return;
      }
      expect(wire.success).toBe(loaderOk);
      if (wire.success) {
        // What the writer serializes is what the loader reads back.
        await service.update({ goalVerifier: wire.data });
        const written = await yaml();
        expect(() => parseConfigYaml(written)).not.toThrow();
      }
    },
  );

  it('a web save of 1e-7 or 1e21 is refused with a typed error and config still loads', async () => {
    await service.update({ goalVerifier: { mode: 'optional' } });
    const before = await yaml();
    for (const v of [1e-7, 1e21, 5e-324]) {
      await expect(service.update({ goalVerifier: { smallGoalUsd: v } })).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        cause: expect.stringContaining('goals.verifier.smallGoalUsd'),
      });
      expect(await yaml()).toBe(before);
      expect(() => parseConfigYaml(before)).not.toThrow();
      await expect(service.get()).resolves.toBeDefined();
    }
  });

  // F4 X12: a stored value the loader refuses is repaired by clearing exactly that key (`cleared` in
  // setSettingsBlocks), and by nothing else.
  it('clearing a stored bad key repairs it; saving another key still refuses', async () => {
    await storage.write(join(DATA, 'config.yaml'), `${BASE}${L}smallGoalUsd: 1e-7\n`);
    await expect(service.update({ goalVerifier: { mode: 'optional' } })).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
    await service.update({ goalVerifier: { smallGoalUsd: null } });
    expect(await yaml()).not.toContain('smallGoalUsd');
    await expect(service.get()).resolves.toBeDefined();
  });

  it('approver ids cannot hide a second approver or whitespace', () => {
    for (const id of ['U1,U2', ' U1', 'U1\n', '']) {
      expect(
        GoalVerifierConfigPatchSchema.safeParse({ channelApprovers: { slack: [id] } }).success,
      ).toBe(false);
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
