import { join } from 'node:path';
import { EVAL_SUITE_DEFAULTS, parseConfigYaml, resolveEvalSuite } from '@ethosagent/config';
import { InMemorySecretsResolver, InMemoryStorage } from '@ethosagent/storage-fs';
import { contract } from '@ethosagent/web-contracts';
import { beforeEach, describe, expect, it } from 'vitest';
// The real page path starts in the browser's own form lib (types-only imports, no React).
import {
  buildEvalSuitePatch,
  evalSuiteFormValues,
} from '../../../../web/src/pages/settings/lib/eval-suite-form';
import { ConfigRepository } from '../../repositories/config.repository';
import { ConfigService } from '../../services/config.service';

// plan 02 Task F6: `evalSuite.*` through `config.get` / `config.update` — the one writer the Settings
// pane uses. config.yaml is one writer per path: this file is written by the repository's
// passthrough, with no evalSuite-specific serializer (`buildEvalSuiteConfig` in @ethosagent/config is
// the loader, and the only place that knows what a valid value is).

const DATA = '/ethos';
const BASE =
  'provider: anthropic\nmodel: claude-opus-4-7\napiKey: sk-anthropic-1234567890abcdef\npersonality: researcher\n';

/** Every key, each set away from its default, in the shape a hand-written config.yaml has. */
const EVAL_BLOCK = [
  'evalSuite.suites: engineer, reviewer',
  'evalSuite.maxConcurrency: 8',
  'evalSuite.nightly.enabled: true',
  'evalSuite.nightly.cron: 30 1 * * *',
  'evalSuite.nightly.samplePerPersonality: 20',
  'evalSuite.nightly.budgetUsd: 2.5',
  'evalSuite.weekly.enabled: true',
  'evalSuite.weekly.cron: 0 3 * * 6',
  'evalSuite.weekly.attempts: 3',
  'evalSuite.weekly.budgetUsd: 25',
  'evalSuite.public.swebenchVerified.enabled: true',
  'evalSuite.public.swebenchVerified.cron: 0 5 1 * *',
  'evalSuite.public.swebenchVerified.budgetUsd: 75',
  'evalSuite.public.swebenchVerified.registry: ghcr.io/acme/swebench',
  'evalSuite.public.swebenchVerified.graderWorkers: 2',
  'evalSuite.public.swebenchVerified.allowDockerSocket: true',
  'evalSuite.public.swebenchVerified.sample: 25',
  'evalSuite.alert.origin.platform: telegram',
  'evalSuite.alert.origin.chatId: -100123',
  'evalSuite.alert.origin.botKey: ops',
  'evalSuite.alert.onClean: true',
].join('\n');

function loaded(yaml: string) {
  return resolveEvalSuite({ evalSuite: parseConfigYaml(yaml).evalSuite });
}

describe('ConfigService evalSuite.*', () => {
  let storage: InMemoryStorage;
  let service: ConfigService;
  const file = async () => (await storage.read(join(DATA, 'config.yaml'))) ?? '';

  async function seed(body: string): Promise<void> {
    storage = new InMemoryStorage();
    const secrets = new InMemorySecretsResolver();
    await storage.mkdir(DATA);
    await storage.write(join(DATA, 'config.yaml'), body);
    service = new ConfigService({
      config: new ConfigRepository({ dataDir: DATA, storage, secrets }),
      secrets,
    });
  }

  beforeEach(async () => {
    await seed(BASE);
  });

  it('an absent block reads as the builder defaults, with no origin', async () => {
    const got = (await service.get()).evalSuite;
    const d = EVAL_SUITE_DEFAULTS;
    expect(got.suites).toEqual([...d.suites]);
    expect(got.suiteOptions).toEqual([...d.suites]);
    expect(got.maxConcurrency).toBe(d.maxConcurrency);
    expect(got.nightly).toEqual(d.nightly);
    expect(got.weekly).toEqual(d.weekly);
    expect(got.public.swebenchVerified).toEqual(d.public.swebenchVerified);
    expect(got.alert).toEqual({ origin: null, onClean: false });
  });

  it('offers the default suites plus any id already in config', async () => {
    await seed(`${BASE}evalSuite.suites: engineer, qa-team\n`);
    expect((await service.get()).evalSuite.suiteOptions).toEqual([
      'engineer',
      'researcher',
      'reviewer',
      'qa-team',
    ]);
  });

  it('reads every key off a hand-written block', async () => {
    await seed(`${BASE}${EVAL_BLOCK}\n`);
    const got = (await service.get()).evalSuite;
    expect(got).toEqual({
      suites: ['engineer', 'reviewer'],
      suiteOptions: ['engineer', 'researcher', 'reviewer'],
      maxConcurrency: 8,
      nightly: { enabled: true, cron: '30 1 * * *', samplePerPersonality: 20, budgetUsd: 2.5 },
      weekly: { enabled: true, cron: '0 3 * * 6', attempts: 3, budgetUsd: 25 },
      public: {
        swebenchVerified: {
          enabled: true,
          cron: '0 5 1 * *',
          budgetUsd: 75,
          registry: 'ghcr.io/acme/swebench',
          graderWorkers: 2,
          allowDockerSocket: true,
          sample: 25,
        },
      },
      alert: { origin: { platform: 'telegram', chatId: '-100123', botKey: 'ops' }, onClean: true },
      originError: null,
    });
  });

  // The review flag: the web-api writer might drop or rewrite evalSuite.* on an unrelated save.
  // It does not: the keys ride the passthrough block. Pinned semantically (the loader reads the
  // same block before and after) AND per line, so a re-quoting that still parses is visible.
  it('an unrelated save preserves the evalSuite block', async () => {
    // An explicit empty registry is the one value that is not a plain scalar on disk.
    const block = EVAL_BLOCK.replace(
      'evalSuite.public.swebenchVerified.registry: ghcr.io/acme/swebench',
      'evalSuite.public.swebenchVerified.registry: ""',
    );
    await seed(`${BASE}${block}\n`);
    const before = loaded(await file());
    await service.update({ skin: 'mono', verbosity: 'concise' });
    const after = await file();
    expect(after).toContain('skin: mono');
    expect(loaded(after)).toEqual(before);
    // Same values, same keys; `*` in a cron is quoted by the repository's one scalar writer.
    const evalLines = (s: string) =>
      s
        .split('\n')
        .filter((l) => l.startsWith('evalSuite.'))
        .map((l) => l.replace(/"/g, ''))
        .sort();
    expect(evalLines(after)).toEqual(evalLines(block));
  });

  it('an eval save round-trips and the loader reads it back', async () => {
    await service.update({
      evalSuite: {
        suites: ['engineer', 'qa-team'],
        maxConcurrency: 4,
        nightly: { enabled: true, cron: '15 1 * * *', samplePerPersonality: 10, budgetUsd: 1.5 },
        weekly: { enabled: true, attempts: 3, budgetUsd: 20 },
        public: {
          swebenchVerified: { enabled: true, registry: 'ghcr.io/acme/swe', graderWorkers: 2 },
        },
        alert: { origin: { platform: 'slack', chatId: 'C0123', botKey: 'ops' }, onClean: true },
      },
    });
    const written = await file();
    expect(written).toContain('evalSuite.suites: engineer, qa-team');
    expect(written).toContain('evalSuite.alert.origin.chatId: C0123');
    const l = loaded(written);
    expect(l.suites).toEqual(['engineer', 'qa-team']);
    expect(l.nightly).toEqual({
      enabled: true,
      cron: '15 1 * * *',
      samplePerPersonality: 10,
      budgetUsd: 1.5,
    });
    expect(l.weekly.attempts).toBe(3);
    expect(l.public.swebenchVerified.registry).toBe('ghcr.io/acme/swe');
    expect(l.alert).toEqual({
      origin: { platform: 'slack', chatId: 'C0123', botKey: 'ops' },
      onClean: true,
    });
    // `loaded` runs the loader's strict builder (`buildEvalSuiteConfig`), which throws on a bad value.
  });

  it('a value equal to its default clears the key, so config.yaml does not pin defaults', async () => {
    await seed(`${BASE}${EVAL_BLOCK}\n`);
    const d = EVAL_SUITE_DEFAULTS;
    await service.update({
      evalSuite: {
        suites: [...d.suites],
        maxConcurrency: d.maxConcurrency,
        nightly: { ...d.nightly },
        weekly: { ...d.weekly },
        public: { swebenchVerified: { ...d.public.swebenchVerified } },
        alert: { origin: null, onClean: d.alert.onClean },
      },
    });
    expect(await file()).not.toContain('evalSuite.');
    expect(loaded(await file())).toEqual(resolveEvalSuite({ evalSuite: undefined }));
  });

  it('origin: null clears platform, chat id and bot key together', async () => {
    await seed(`${BASE}${EVAL_BLOCK}\n`);
    await service.update({ evalSuite: { alert: { origin: null } } });
    const written = await file();
    expect(written).not.toContain('evalSuite.alert.origin');
    // The rest of the block is untouched.
    expect(written).toContain('evalSuite.alert.onClean: true');
    expect(loaded(written).alert.origin).toBeNull();
  });

  async function save(mutate?: (v: ReturnType<typeof evalSuiteFormValues>) => void) {
    const values = evalSuiteFormValues((await service.get()).evalSuite);
    mutate?.(values);
    const built = buildEvalSuitePatch(values);
    if (!built.ok) throw new Error(built.error);
    await service.update({ skin: 'mono', evalSuite: built.patch });
  }

  it('registry: null clears the key', async () => {
    await service.update({
      evalSuite: { public: { swebenchVerified: { registry: 'ghcr.io/a/b' } } },
    });
    expect(await file()).toContain('swebenchVerified.registry');
    await service.update({ evalSuite: { public: { swebenchVerified: { registry: null } } } });
    expect(await file()).not.toContain('swebenchVerified.registry');
  });

  // The page path, end to end: what Settings loads is what it saves back.
  describe('the real page path: get -> form -> patch -> update', () => {
    it('leaves an existing block semantically unchanged and adds no default line', async () => {
      await seed(`${BASE}${EVAL_BLOCK}\n`);
      const before = loaded(await file());
      await save();
      const after = await file();
      expect(loaded(after)).toEqual(before);
      const keys = (s: string) =>
        s
          .split('\n')
          .filter((l) => l.startsWith('evalSuite.'))
          .map((l) => l.split(':')[0])
          .sort();
      expect(keys(after)).toEqual(keys(`${BASE}${EVAL_BLOCK}`));
    });

    it('adds nothing to a file with no block', async () => {
      await save();
      expect(await file()).not.toContain('evalSuite.');
    });

    it('a variant that clears the registry removes the key', async () => {
      await seed(`${BASE}${EVAL_BLOCK}\n`);
      await save((v) => {
        v.public.swebenchVerified.registry = '';
      });
      const after = await file();
      expect(after).not.toContain('swebenchVerified.registry');
      expect(after).toContain('swebenchVerified.graderWorkers: 2');
    });
  });

  describe('an invalid hand-written alert origin (U24)', () => {
    const HALF = `${BASE}evalSuite.nightly.enabled: true\nevalSuite.alert.origin.platform: telegram\n`;

    it('the strict loader still refuses it, so jobs and the gateway fail closed', () => {
      expect(() => parseConfigYaml(HALF)).toThrow(/evalSuite\.alert\.origin/);
    });

    it('config.get still loads, with the rest of the block and an originError', async () => {
      await seed(HALF);
      const got = await service.get();
      expect(got.provider).toBe('anthropic');
      expect(got.evalSuite.nightly.enabled).toBe(true);
      expect(got.evalSuite.alert.origin).toBeNull();
      expect(got.evalSuite.originError).toContain('chatId');
    });

    it('a valid origin has no originError', async () => {
      await seed(`${BASE}${EVAL_BLOCK}\n`);
      expect((await service.get()).evalSuite.originError).toBeNull();
    });

    it('saving a new origin replaces the bad one', async () => {
      await seed(HALF);
      await service.update({
        evalSuite: { alert: { origin: { platform: 'slack', chatId: 'C1', botKey: null } } },
      });
      expect(loaded(await file()).alert.origin).toEqual({ platform: 'slack', chatId: 'C1' });
      expect((await service.get()).evalSuite.originError).toBeNull();
    });

    it('a page Save with None clears it', async () => {
      await seed(HALF);
      await save();
      expect(await file()).not.toContain('alert.origin');
      const written = await file();
      expect(() => parseConfigYaml(written)).not.toThrow();
    });
  });

  it('an update that omits evalSuite leaves the block alone', async () => {
    await seed(`${BASE}${EVAL_BLOCK}\n`);
    const before = loaded(await file());
    await service.update({ personality: 'engineer' });
    expect(loaded(await file())).toEqual(before);
  });

  it('null clears one key so its default applies again', async () => {
    await service.update({ evalSuite: { nightly: { budgetUsd: 9, enabled: true } } });
    await service.update({ evalSuite: { nightly: { budgetUsd: null } } });
    const r = (await service.get()).evalSuite;
    expect(r.nightly.budgetUsd).toBe(EVAL_SUITE_DEFAULTS.nightly.budgetUsd);
    expect(r.nightly.enabled).toBe(true);
  });
});

describe('config.update input: evalSuite', () => {
  const validate = contract.config.update['~orpc'].inputSchema?.['~standard'].validate;
  const parse = (evalSuite: unknown) => {
    const r = validate?.({ evalSuite });
    if (!r || r instanceof Promise)
      throw new Error('config.update has no synchronous input schema');
    return { success: !('issues' in r && r.issues) };
  };

  it('accepts the shapes the builder accepts', () => {
    expect(
      parse({
        suites: ['engineer'],
        maxConcurrency: 1,
        nightly: { cron: '0 2 * * *', budgetUsd: 0.5 },
        alert: { origin: { platform: 'telegram', chatId: '-1001', botKey: null } },
      }).success,
    ).toBe(true);
    expect(parse({ alert: { origin: null } }).success).toBe(true);
  });

  it.each([
    ['an integer past 2^53', { maxConcurrency: Number.MAX_SAFE_INTEGER + 2 }],
    ['a budget the loader would read as exponent notation', { weekly: { budgetUsd: 1e21 } }],
    ['a budget with an exponent in its tiny form', { nightly: { budgetUsd: 1e-7 } }],
    ['an origin with no chat id', { alert: { origin: { platform: 'telegram' } } }],
    ['an origin with an empty platform', { alert: { origin: { platform: '', chatId: '1' } } }],
    ['an empty suite list', { suites: [] }],
    ['an unsafe suite id', { suites: ['a b'] }],
    ['a four-field cron', { nightly: { cron: '0 2 * *' } }],
    ['a zero budget', { weekly: { budgetUsd: 0 } }],
    ['a fractional worker count', { public: { swebenchVerified: { graderWorkers: 1.5 } } }],
    ['an unknown key', { nightly: { sample: 3 } }],
  ])('refuses %s', (_name, evalSuite) => {
    expect(parse(evalSuite).success).toBe(false);
  });
});
