import { join } from 'node:path';
import { InMemorySecretsResolver, InMemoryStorage } from '@ethosagent/storage-fs';
import { describe, expect, it } from 'vitest';
import {
  configParseNotices,
  type EthosConfig,
  ethosDir,
  GOAL_VERIFIER_DEFAULTS,
  readRawConfig,
  resolveGoalVerifier,
  writeConfig,
} from '../index';

// `goals.verifier.*` — verifier-first goals' deployment settings (plan 03-verifier-first-goals).
// Keys live in ~/.ethos/config.yaml, never on `PersonalityConfig`.

const BASE = ['provider: anthropic', 'model: m', 'apiKey: sk', 'personality: researcher'];
const DIGEST = `sha256:${'a'.repeat(64)}`;
const PG = `postgres:17@sha256:${'b'.repeat(64)}`;

async function seed(lines: string[]): Promise<InMemoryStorage> {
  const storage = new InMemoryStorage();
  await storage.mkdir(ethosDir());
  await storage.write(join(ethosDir(), 'config.yaml'), `${[...BASE, ...lines].join('\n')}\n`);
  return storage;
}

async function load(lines: string[]): Promise<EthosConfig> {
  const cfg = await readRawConfig(await seed(lines));
  if (!cfg) throw new Error('readRawConfig returned null');
  return cfg;
}

const ALL = [
  'goals.verifier.mode: optional',
  'goals.verifier.personalities: coder,engineer',
  'goals.verifier.smallGoalUsd: 0.25',
  'goals.verifier.skipOrigins: cron',
  'goals.verifier.autoApprove: t0',
  `goals.verifier.image: node:24-bookworm@${DIGEST}`,
  `goals.verifier.images.postgres: ${PG}`,
  'goals.verifier.memoryMb: 1024',
  'goals.verifier.diskMb: 0',
  'goals.verifier.maxVerifySec: 600',
  'goals.verifier.evidenceRetentionDays: 30',
  'goals.verifier.judge.models: gpt-review,gemini-review',
  'goals.verifier.judge.sameFamily: allow',
  'goals.verifier.families.my-local: meta',
  'goals.verifier.channelApprovers.slack: U012ABC,U034DEF',
  'goals.verifier.limits.listingBytes: 1048576',
  'goals.verifier.limits.utilityTimeoutSec: 60',
];

describe('goals.verifier config', () => {
  it('absent block resolves to the shipped defaults: mode off, nothing configured', async () => {
    const cfg = await load([]);
    expect(cfg.goals?.verifier).toBeUndefined();
    const s = resolveGoalVerifier(cfg);
    expect(s.mode).toBe('off');
    expect(s).toMatchObject({
      personalities: 'all',
      smallGoalUsd: 0.5,
      autoApprove: 'never',
      memoryMb: 2048,
      diskMb: 8192,
      maxVerifySec: 1800,
      evidenceRetentionDays: 180,
      judge: { models: [], sameFamily: 'review' },
      image: undefined,
    });
    expect([...s.skipOrigins]).toEqual(['cron', 'watcher']);
    expect(GOAL_VERIFIER_DEFAULTS.mode).toBe('off');
  });

  it('allowCheckCommands still parses beside the verifier block', async () => {
    const cfg = await load(['goals.allowCheckCommands: true', 'goals.verifier.mode: required']);
    expect(cfg.goals).toEqual({ allowCheckCommands: true, verifier: { mode: 'required' } });
  });

  it('parses every key', async () => {
    const s = resolveGoalVerifier(await load(ALL));
    expect(s).toMatchObject({
      mode: 'optional',
      smallGoalUsd: 0.25,
      autoApprove: 't0',
      image: `node:24-bookworm@${DIGEST}`,
      images: { default: `node:24-bookworm@${DIGEST}`, byDriver: { postgres: PG } },
      memoryMb: 1024,
      diskMb: 0,
      maxVerifySec: 600,
      evidenceRetentionDays: 30,
      judge: { models: ['gpt-review', 'gemini-review'], sameFamily: 'allow' },
      families: { 'my-local': 'meta' },
      channelApprovers: { slack: ['U012ABC', 'U034DEF'] },
      limits: { listingBytes: 1048576, utilityTimeoutSec: 60 },
    });
    expect(s.personalities).toEqual(new Set(['coder', 'engineer']));
    expect([...s.skipOrigins]).toEqual(['cron']);
  });

  it('an empty personalities value means every personality; an empty skipOrigins skips none', async () => {
    const s = resolveGoalVerifier(
      await load(['goals.verifier.personalities: ""', 'goals.verifier.skipOrigins: ""']),
    );
    expect(s.personalities).toBe('all');
    expect(s.skipOrigins.size).toBe(0);
  });

  // D4 N22: the bare `personalities:` (no quotes) is what the writer emits for an emptied list.
  it('a bare empty personalities and skipOrigins line mean every personality / skip none', async () => {
    const s = resolveGoalVerifier(
      await load(['goals.verifier.personalities:', 'goals.verifier.skipOrigins:']),
    );
    expect(s.personalities).toBe('all');
    expect(s.skipOrigins.size).toBe(0);
  });

  it.each([
    ['goals.verifier.image: node:24-bookworm', /goals\.verifier\.image/],
    ['goals.verifier.image: node:24@sha256:abc', /goals\.verifier\.image/],
    ['goals.verifier.images.postgres: postgres:17', /goals\.verifier\.images\.postgres/],
    [`goals.verifier.images.BadDriver: ${PG}`, /goals\.verifier\.images/],
    ['goals.verifier.mode: always', /goals\.verifier\.mode/],
    ['goals.verifier.autoApprove: all', /goals\.verifier\.autoApprove/],
    ['goals.verifier.judge.sameFamily: maybe', /goals\.verifier\.judge\.sameFamily/],
    ['goals.verifier.smallGoalUsd: cheap', /goals\.verifier\.smallGoalUsd/],
    ['goals.verifier.maxVerifySec: 5', /goals\.verifier\.maxVerifySec/],
    ['goals.verifier.maxVerifySec: 30 s', /goals\.verifier\.maxVerifySec/],
    ['goals.verifier.memoryMb: 16', /goals\.verifier\.memoryMb/],
    ['goals.verifier.evidenceRetentionDays: 0', /goals\.verifier\.evidenceRetentionDays/],
    ['goals.verifier.personalities: "bad id!"', /goals\.verifier\.personalities/],
    ['goals.verifier.families.x: "No Good!"', /goals\.verifier\.families\.x/],
    ['goals.verifier.limits.nope: 1', /goals\.verifier\.limits\.nope/],
    ['goals.verifier.limits.utilityTimeoutSec: 99999999999', /utilityTimeoutSec/],
  ])('rejects %s', async (line, re) => {
    await expect(load([line])).rejects.toThrow(re);
  });

  it('image without a digest is a config error that names the key and the digest form', async () => {
    await expect(load(['goals.verifier.image: node:24-bookworm'])).rejects.toThrow(
      /goals\.verifier\.image.*@sha256/,
    );
  });

  it('a parse -> serialize round trip is byte-identical', async () => {
    const storage = await seed(ALL);
    const first = await readRawConfig(storage);
    if (!first) throw new Error('config did not parse');
    await writeConfig(storage, first, new InMemorySecretsResolver());
    const file = async () => (await storage.read(join(ethosDir(), 'config.yaml'))) ?? '';
    const canonical = await file();
    for (const line of ALL) expect(canonical.split('\n')).toContain(line);
    const second = await readRawConfig(storage);
    if (!second) throw new Error('written config did not parse');
    await writeConfig(storage, second, new InMemorySecretsResolver());
    expect(await file()).toBe(canonical);
    expect(second.goals).toEqual(first.goals);
  });

  it('warns on a misspelled goals.verifier key and stays silent when every key is known', async () => {
    const typo = await load(['goals.verifier.mode: optional', 'goals.verifier.maxVerifySecs: 9']);
    expect(configParseNotices(typo).warnings.join('\n')).toMatch(/goals\.verifier\.maxVerifySecs/);
    const clean = await load(ALL);
    expect(configParseNotices(clean).warnings.filter((w) => w.includes('goals.verifier'))).toEqual(
      [],
    );
  });
});
