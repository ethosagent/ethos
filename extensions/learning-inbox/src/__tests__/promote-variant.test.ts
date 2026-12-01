// Plan 05 Task D1/D3: `variant` candidates through submitCandidate, promote() and rollback().

import { join } from 'node:path';
import {
  DefinitionChangedError,
  FilePersonalityRegistry,
  parseLivingSoul,
} from '@ethosagent/personalities';
import { liveSkillDir } from '@ethosagent/skill-evolver';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { vetPromotedSkill } from '../../../skills/src/promotion-vet';
import { checkSkillFrontmatter } from '../../../skills/src/skill-compat';
import { SkillHistory, skillHistoryPromotePorts } from '../../../skills/src/skill-history';
import {
  checkRollback,
  type PromoteDeps,
  promote,
  promotionRecordPath,
  rollback,
} from '../promote';
import { variantPriorPath } from '../promote-variant';
import { readCandidate, sha256Hex, submitCandidate } from '../store';
import {
  serializeVariantContent,
  type VariantCandidateContent,
  type VariantFileChange,
  variantBaseHash,
} from '../variant-content';

const DATA = '/ethos';
const DIR = join(DATA, 'personalities', 'scout');
const SOUL = '# Core\nI am the scout.\n\n# Expression\nI speak plainly.\n\n# Learning Log\n';
const SOUL_V = '# Core\nI am the scout.\n\n# Expression\nI speak tersely.\n\n# Learning Log\n';
const TOOLSET = 'tools:\n  - read_file\n  - web_search\n';
const TOOLSET_V = 'tools:\n  - read_file\n';
const SKILL = '---\nname: cite\ndescription: "Cite"\n---\n\nCite every claim.\n';
const SKILL_V = '---\nname: cite\ndescription: "Cite twice"\n---\n\nCite every claim twice.\n';
const NEW_SKILL = '---\nname: brief\ndescription: "Brief"\n---\n\nBe brief.\n';

let storage: InMemoryStorage;
let registry: FilePersonalityRegistry;
let history: SkillHistory;
let calls: string[];
let check: { ok: true } | { ok: false; reason: string };
let evolveCalls: number;
let clock: number;
const now = () => {
  clock += 1000;
  return clock;
};

function deps(): PromoteDeps {
  return {
    storage,
    dataDir: DATA,
    liveSkillDir,
    skillScope: () => undefined,
    checkSkillFrontmatter,
    vetSkill: vetPromotedSkill,
    ...skillHistoryPromotePorts(history),
    writeSkill: async (dest, content, meta) => {
      calls.push(`skill:${dest.replace(`${DIR}/`, '')}`);
      return skillHistoryPromotePorts(history).writeSkill(dest, content, meta);
    },
    rollbackSkill: async (dest, content, meta) => {
      calls.push(`rollback-skill:${dest.replace(`${DIR}/`, '')}`);
      return skillHistoryPromotePorts(history).rollbackSkill(dest, content, meta);
    },
    expressions: {
      evolveExpression: async (id, expr, opts) => {
        evolveCalls += 1;
        calls.push('soul');
        return registry.evolveExpression(id, expr, opts);
      },
      revertExpression: async (id, ref) => {
        calls.push('revert-soul');
        return registry.revertExpression(id, ref);
      },
    },
    checkVariant: async () => check,
    soulExpression: (md) => parseLivingSoul(md).expression,
    definitionBytes: {
      write: async (id, file, bytes, opts) => {
        calls.push(
          `definition:${file}${opts.expectedHash ? `@${opts.expectedHash.slice(0, 8)}` : ''}`,
        );
        try {
          await registry.writeDefinitionBytes(id, file, bytes, opts);
          return { ok: true };
        } catch (err) {
          if (err instanceof DefinitionChangedError) return { ok: false, reason: 'changed' };
          throw err;
        }
      },
    },
    now,
  };
}

async function seed(rel: string, content: string): Promise<void> {
  const path = join(DIR, rel);
  await storage.mkdir(path.slice(0, path.lastIndexOf('/')));
  await storage.write(path, content);
}

const h = (s: string | null) => (s === null ? null : sha256Hex(s));

async function submitVariant(files: VariantFileChange[], variantId = 'v-1') {
  const content: VariantCandidateContent = {
    variantId,
    runId: 'run-1',
    baseVariantId: 'live-1',
    files,
    heldout: { contender: 0.8, live: 0.7, n: 12, verifiedShare: 0.9, costPerPass: 0.01 },
    op: { kind: 'expression.rewrite', rationale: 'tighter' },
  };
  return submitCandidate(
    storage,
    DATA,
    {
      kind: 'variant',
      op: 'update',
      personalityId: 'scout',
      origin: 'evolution',
      destination: DIR,
      content: serializeVariantContent(content),
      evidence: { ref: `evolution:run-1:${variantId}`, digest: 'win' },
    },
    now,
  );
}

const fullFiles = (): VariantFileChange[] => [
  { rel: 'SOUL.md', action: 'write', content: SOUL_V, baseHash: h(SOUL) },
  { rel: 'toolset.yaml', action: 'write', content: TOOLSET_V, baseHash: h(TOOLSET) },
  { rel: 'skills/cite.md', action: 'write', content: SKILL_V, baseHash: h(SKILL) },
  { rel: 'skills/brief.md', action: 'write', content: NEW_SKILL, baseHash: null },
];

beforeEach(async () => {
  storage = new InMemoryStorage();
  clock = Date.parse('2026-12-01T00:00:00.000Z');
  calls = [];
  evolveCalls = 0;
  check = { ok: true };
  registry = new FilePersonalityRegistry(storage, DATA);
  history = new SkillHistory({ storage, dataDir: DATA, now });
  await seed('config.yaml', 'name: Scout\n');
  await seed('SOUL.md', SOUL);
  await seed('toolset.yaml', TOOLSET);
  await seed('skills/cite.md', SKILL);
  await registry.loadFromDirectory(join(DATA, 'personalities'));
});

describe('variant candidates', () => {
  it('submitCandidate variant baseHash = sha256(sorted rel:baseHash)', async () => {
    const files = fullFiles();
    const c = await submitVariant(files);
    const expected = sha256Hex(
      [...files.map((f) => `${f.rel}:${f.baseHash ?? '-'}`)].sort().join('\n'),
    );
    expect(c.baseHash).toBe(expected);
    expect(c.baseHash).toBe(variantBaseHash(files));
  });

  it('R10 variant never reaches the Expression path', async () => {
    const c = await submitVariant([
      { rel: 'toolset.yaml', action: 'write', content: TOOLSET_V, baseHash: h(TOOLSET) },
    ]);
    const result = await promote(deps(), c.id);
    expect(result.ok).toBe(true);
    expect(evolveCalls).toBe(0);
    expect(await storage.read(join(DIR, 'SOUL.md'))).toBe(SOUL);
  });
});

describe('promoteVariant', () => {
  it('applies skills, then definition files, then SOUL.md, and records the promotion', async () => {
    const c = await submitVariant(fullFiles());
    const result = await promote(deps(), c.id, { actor: 'cli' });
    expect(result.ok).toBe(true);
    expect(calls.map((x) => x.split('@')[0])).toEqual([
      'skill:skills/brief.md',
      'skill:skills/cite.md',
      'definition:toolset.yaml',
      'soul',
    ]);
    expect(await storage.read(join(DIR, 'toolset.yaml'))).toBe(TOOLSET_V);
    expect(await storage.read(join(DIR, 'skills/cite.md'))).toContain('twice');
    expect((await readCandidate(storage, DATA, c.id))?.status).toBe('promoted');
    expect(await storage.exists(variantPriorPath(DATA, c.id, 1))).toBe(true);
  });

  it('toolset.yaml is written via writeDefinitionBytes with expectedHash', async () => {
    const c = await submitVariant([
      { rel: 'toolset.yaml', action: 'write', content: TOOLSET_V, baseHash: h(TOOLSET) },
    ]);
    await promote(deps(), c.id);
    expect(calls).toEqual([`definition:toolset.yaml@${sha256Hex(TOOLSET).slice(0, 8)}`]);
  });

  it("SOUL.md goes through evolveExpression; the Learning Log gets 'evolution <variantId>'", async () => {
    const c = await submitVariant([
      { rel: 'SOUL.md', action: 'write', content: SOUL_V, baseHash: h(SOUL) },
    ]);
    const result = await promote(deps(), c.id);
    expect(result.ok).toBe(true);
    const soul = await storage.read(join(DIR, 'SOUL.md'));
    expect(soul).toContain('I speak tersely.');
    expect(soul).toContain('evolution v-1');
  });

  it('R6 stale: a file that no longer matches its baseHash makes the candidate stale, nothing written', async () => {
    const c = await submitVariant(fullFiles());
    await storage.write(join(DIR, 'toolset.yaml'), 'tools:\n  - read_file\n  - bash\n');
    const result = await promote(deps(), c.id);
    expect(result).toMatchObject({ ok: false, code: 'stale' });
    expect(calls).toEqual([]);
    expect(await storage.read(join(DIR, 'skills/cite.md'))).toBe(SKILL);
    expect(await storage.exists(promotionRecordPath(DATA, c.id))).toBe(false);
    expect((await readCandidate(storage, DATA, c.id))?.status).toBe('stale');
  });

  it('R6 retry after a crash mid-apply converges (per-file alreadyApplied), snapshots intact', async () => {
    const c = await submitVariant(fullFiles());
    let boom = true;
    const d = deps();
    const realWrite = d.definitionBytes?.write;
    if (!d.definitionBytes || !realWrite) throw new Error('fixture');
    d.definitionBytes = {
      write: async (...args) => {
        if (boom) {
          boom = false;
          throw new Error('crash');
        }
        return realWrite(...args);
      },
    };
    await expect(promote(d, c.id)).rejects.toThrow('crash');
    // Skills landed, toolset and SOUL did not; the snapshot of the original skill exists.
    expect(await storage.read(join(DIR, 'skills/cite.md'))).toContain('twice');
    expect(await storage.read(join(DIR, 'toolset.yaml'))).toBe(TOOLSET);
    expect((await readCandidate(storage, DATA, c.id))?.status).toBe('pending_replay');

    calls = [];
    const retry = await promote(deps(), c.id);
    expect(retry.ok).toBe(true);
    expect(calls.some((x) => x.startsWith('skill:'))).toBe(false);
    expect(await storage.read(join(DIR, 'toolset.yaml'))).toBe(TOOLSET_V);
    expect(await storage.read(join(DIR, 'SOUL.md'))).toContain('tersely');
    // The snapshot is of the ORIGINAL skill, not the first attempt's bytes.
    expect(await storage.read(variantPriorPath(DATA, c.id, 1))).toBe(SKILL);
  });

  it('definition write failure after skills leaves the status unchanged, and a retry completes', async () => {
    const c = await submitVariant(fullFiles());
    const d = deps();
    const realWrite = d.definitionBytes?.write;
    if (!d.definitionBytes || !realWrite) throw new Error('fixture');
    d.definitionBytes = { write: async () => ({ ok: false, reason: 'changed' }) };
    const result = await promote(d, c.id);
    expect(result).toMatchObject({ ok: false, code: 'stale' });
    expect(await storage.read(join(DIR, 'skills/cite.md'))).toContain('twice');
    expect((await readCandidate(storage, DATA, c.id))?.status).toBe('pending_replay');
    expect(await storage.exists(promotionRecordPath(DATA, c.id))).toBe(true);
    expect((await promote(deps(), c.id)).ok).toBe(true);
    expect((await readCandidate(storage, DATA, c.id))?.status).toBe('promoted');
  });

  it('R6 retry after a crash between evolveExpression and the record update completes', async () => {
    const c = await submitVariant(fullFiles());
    const d = deps();
    const realEvolve = d.expressions.evolveExpression;
    d.expressions = {
      ...d.expressions,
      evolveExpression: async (...args) => {
        await realEvolve(...args);
        throw new Error('crash after SOUL write');
      },
    };
    await expect(promote(d, c.id)).rejects.toThrow('crash after SOUL write');
    expect(await storage.read(join(DIR, 'SOUL.md'))).toContain('tersely');
    calls = [];
    const retry = await promote(deps(), c.id);
    expect(retry.ok).toBe(true);
    expect(calls).not.toContain('soul');
    expect((await readCandidate(storage, DATA, c.id))?.status).toBe('promoted');
  });

  it('R6 malformed content is refused invalid', async () => {
    const c = await submitCandidate(storage, DATA, {
      kind: 'variant',
      op: 'update',
      personalityId: 'scout',
      origin: 'evolution',
      destination: DIR,
      content: '{"nope"',
    }).catch(() => null);
    // submitCandidate refuses to fingerprint unparseable variant content.
    expect(c).toBeNull();
  });

  it('surface re-check refuses at promote (candidate invalid)', async () => {
    const c = await submitVariant(fullFiles());
    check = { ok: false, reason: 'toolset_grew' };
    const result = await promote(deps(), c.id);
    expect(result).toMatchObject({ ok: false, code: 'invalid' });
    expect(calls).toEqual([]);
    expect((await readCandidate(storage, DATA, c.id))?.status).toBe('invalid');
  });

  it("locked skill → refusal 'locked', status unchanged", async () => {
    const c = await submitVariant(fullFiles());
    await history.setLock(join(DIR, 'skills/cite.md'), true, 'cli');
    const result = await promote(deps(), c.id);
    expect(result).toMatchObject({ ok: false, code: 'locked' });
    expect(calls).toEqual([]);
    expect((await readCandidate(storage, DATA, c.id))?.status).toBe('pending_replay');
    expect(await storage.exists(promotionRecordPath(DATA, c.id))).toBe(false);
  });

  it('removes a skill through the skill history (a variant may remove skills only)', async () => {
    const c = await submitVariant([
      { rel: 'skills/cite.md', action: 'remove', baseHash: h(SKILL) },
    ]);
    expect((await promote(deps(), c.id)).ok).toBe(true);
    expect(await storage.exists(join(DIR, 'skills/cite.md'))).toBe(false);
    const bad = await submitVariant(
      [{ rel: 'toolset.yaml', action: 'remove', baseHash: h(TOOLSET) }],
      'v-2',
    );
    expect(await promote(deps(), bad.id)).toMatchObject({ ok: false, code: 'invalid' });
  });
});

describe('rollbackVariant', () => {
  it('rollback restores in reverse order', async () => {
    const c = await submitVariant(fullFiles());
    expect((await promote(deps(), c.id)).ok).toBe(true);
    calls = [];
    const result = await rollback(deps(), c.id);
    expect(result.ok).toBe(true);
    expect(calls.map((x) => x.split('@')[0])).toEqual([
      'revert-soul',
      'definition:toolset.yaml',
      'rollback-skill:skills/cite.md',
      'rollback-skill:skills/brief.md',
    ]);
    expect(await storage.read(join(DIR, 'toolset.yaml'))).toBe(TOOLSET);
    expect(await storage.read(join(DIR, 'skills/cite.md'))).toBe(SKILL);
    expect(await storage.exists(join(DIR, 'skills/brief.md'))).toBe(false);
    expect((await readCandidate(storage, DATA, c.id))?.status).toBe('rolled_back');
  });

  it('rollback retry after a partial rollback completes without reverting SOUL.md twice', async () => {
    const c = await submitVariant(fullFiles());
    expect((await promote(deps(), c.id)).ok).toBe(true);
    const d = deps();
    const realWrite = d.definitionBytes?.write;
    if (!d.definitionBytes || !realWrite) throw new Error('fixture');
    d.definitionBytes = { write: async () => ({ ok: false, reason: 'changed' }) };
    expect(await rollback(d, c.id)).toMatchObject({ ok: false, code: 'live_edited' });
    expect(await storage.read(join(DIR, 'SOUL.md'))).toContain('plainly');
    expect((await readCandidate(storage, DATA, c.id))?.status).toBe('promoted');
    calls = [];
    expect((await rollback(deps(), c.id)).ok).toBe(true);
    expect(calls).not.toContain('revert-soul');
    expect(await storage.read(join(DIR, 'toolset.yaml'))).toBe(TOOLSET);
    expect(await storage.read(join(DIR, 'skills/cite.md'))).toBe(SKILL);
    expect(await storage.exists(join(DIR, 'skills/brief.md'))).toBe(false);
    expect((await readCandidate(storage, DATA, c.id))?.status).toBe('rolled_back');
  });

  it('rollback without a definition writer refuses not_promotable before touching any file', async () => {
    const c = await submitVariant(fullFiles());
    expect((await promote(deps(), c.id)).ok).toBe(true);
    const d = deps();
    delete d.definitionBytes;
    calls = [];
    expect(await rollback(d, c.id)).toMatchObject({ ok: false, code: 'not_promotable' });
    expect(calls).toEqual([]);
    expect(await storage.read(join(DIR, 'skills/cite.md'))).toBe(SKILL_V);
    expect((await readCandidate(storage, DATA, c.id))?.status).toBe('promoted');
  });

  it('a corrupt variant record is a typed refusal, not a throw', async () => {
    const c = await submitVariant(fullFiles());
    expect((await promote(deps(), c.id)).ok).toBe(true);
    await storage.write(
      promotionRecordPath(DATA, c.id),
      JSON.stringify({ kind: 'variant', variantId: 'x', destination: DIR, promotedAt: 't' }),
    );
    expect(await rollback(deps(), c.id)).toMatchObject({ ok: false, code: 'no_record' });
  });

  it('R12 refuses live_edited when any file changed since promotion', async () => {
    const c = await submitVariant(fullFiles());
    await promote(deps(), c.id);
    await storage.write(join(DIR, 'skills/cite.md'), 'edited by hand\n');
    const check1 = await checkRollback(deps(), c.id);
    expect(check1).toMatchObject({ ok: false, code: 'live_edited' });
    expect(await rollback(deps(), c.id)).toMatchObject({ ok: false, code: 'live_edited' });
    expect(calls.filter((x) => x.startsWith('revert') || x.startsWith('rollback'))).toEqual([]);
  });

  it('R12 refuses not_latest when a later Expression-touching candidate is promoted', async () => {
    const c = await submitVariant([
      { rel: 'SOUL.md', action: 'write', content: SOUL_V, baseHash: h(SOUL) },
    ]);
    expect((await promote(deps(), c.id)).ok).toBe(true);
    const live = (await storage.read(join(DIR, 'SOUL.md'))) ?? '';
    const later = await submitCandidate(
      storage,
      DATA,
      {
        kind: 'expression',
        op: 'update',
        personalityId: 'scout',
        origin: 'nightly',
        destination: join(DIR, 'SOUL.md'),
        content: 'I speak warmly.\n\n',
      },
      now,
    );
    expect(live).toContain('tersely');
    expect((await promote(deps(), later.id)).ok).toBe(true);
    expect(await rollback(deps(), c.id)).toMatchObject({ ok: false, code: 'not_latest' });
  });

  it('R12 refuses not_latest for an Expression when a later variant rewrote SOUL.md', async () => {
    const expr = await submitCandidate(
      storage,
      DATA,
      {
        kind: 'expression',
        op: 'update',
        personalityId: 'scout',
        origin: 'nightly',
        destination: join(DIR, 'SOUL.md'),
        content: 'I speak warmly.\n\n',
      },
      now,
    );
    expect((await promote(deps(), expr.id)).ok).toBe(true);
    const live = (await storage.read(join(DIR, 'SOUL.md'))) ?? '';
    const next = live.replace('I speak warmly.', 'I speak calmly.');
    expect(next).not.toBe(live);
    const variant = await submitVariant(
      [{ rel: 'SOUL.md', action: 'write', content: next, baseHash: h(live) }],
      'v-late',
    );
    expect((await promote(deps(), variant.id)).ok).toBe(true);
    expect(await rollback(deps(), expr.id)).toMatchObject({ ok: false, code: 'not_latest' });
  });
});
