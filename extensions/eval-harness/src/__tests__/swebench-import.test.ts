import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type PublicDatasetDescriptor, SWEBENCH_VERIFIED } from '../adapters/public-dataset';
import { materializeSwebenchVerified, SWEBENCH_ADAPTER_ID } from '../adapters/swebench';
import {
  countUnknownDifficulty,
  difficultyOf,
  ethosRowsFrom,
  harnessColumnsSchema,
  instanceImageName,
  promptFor,
  upstreamRowsSchema,
  verifySha256,
} from '../adapters/swebench-import';
import { StubStorage } from './stub-storage';

const DIGEST = `sha256:${'a'.repeat(64)}`;

function upstreamRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    instance_id: 'astropy__astropy-12907',
    repo: 'astropy/astropy',
    base_commit: 'd16bfe05a744909de4b27f5875fe0d4ed41ce607',
    problem_statement: 'Modeling separability_matrix does not compute separability correctly.',
    hints_text: 'SECRET-HINT: look at _cstack',
    patch: 'diff --git a/x b/x\n',
    test_patch: 'diff --git a/t b/t\n',
    FAIL_TO_PASS: ['t1'],
    PASS_TO_PASS: ['t2'],
    version: '4.3',
    environment_setup_commit: '298ccb478e6bf092953bca67a3d29dc6c35f6752',
    difficulty: '15 min - 1 hour',
    eval_script: 'pytest',
    log_parser: 'parse_log_astropy',
    eval_type: 'pass_and_fail',
    image: 'swebench/sweb.eval.x86_64.astropy_1776_astropy-12907:latest',
    ...over,
  };
}

class MapStorage extends StubStorage {
  private readonly files = new Map<string, string>();
  seed(path: string, content: string): void {
    this.files.set(path, content);
  }
  override async read(path: string): Promise<string | null> {
    return this.files.get(path) ?? null;
  }
}

describe('verifySha256', () => {
  const bytes = new TextEncoder().encode('parquet-bytes');
  const good = createHash('sha256').update(bytes).digest('hex');

  it('accepts matching bytes, case-insensitively', () => {
    expect(() => verifySha256(bytes, good)).not.toThrow();
    expect(() => verifySha256(bytes, good.toUpperCase())).not.toThrow();
  });

  it('throws on a sha mismatch and names both digests', () => {
    const wrong = 'b'.repeat(64);
    expect(() => verifySha256(bytes, wrong)).toThrow(/sha256 mismatch/);
    expect(() => verifySha256(bytes, wrong)).toThrow(good);
  });
});

describe('instanceImageName', () => {
  it('maps __ to _1776_ under the default namespace without a registry', () => {
    expect(instanceImageName('', 'astropy__astropy-12907')).toBe(
      'swebench/sweb.eval.x86_64.astropy_1776_astropy-12907:latest',
    );
  });

  it('uses the registry when given and trims a trailing slash', () => {
    expect(instanceImageName('ghcr.io/acme/', 'sympy__sympy-20590')).toBe(
      'ghcr.io/acme/sweb.eval.x86_64.sympy_1776_sympy-20590:latest',
    );
  });
});

describe('difficultyOf', () => {
  it.each([
    ['<15 min fix', 'easy'],
    ['15 min - 1 hour', 'medium'],
    ['1-4 hours', 'hard'],
    ['>4 hours', 'hard'],
  ])('maps %s to %s', (label, want) => {
    expect(difficultyOf(label)).toBe(want);
  });

  it('maps an unknown or missing label to hard', () => {
    expect(difficultyOf('whenever')).toBe('hard');
    expect(difficultyOf(undefined)).toBe('hard');
  });
});

describe('promptFor', () => {
  it('contains the statement and never the hints', () => {
    const row = upstreamRowsSchema.parse([upstreamRow()])[0];
    if (row === undefined) throw new Error('row missing');
    const prompt = promptFor(row.problem_statement);
    expect(prompt).toContain(row.problem_statement);
    expect(prompt).not.toContain('SECRET-HINT');
    expect(prompt).toContain('PYTHONPATH=.');
  });
});

describe('upstreamRowsSchema', () => {
  it('keeps every upstream column for the harness (passthrough)', () => {
    const rows = upstreamRowsSchema.parse([upstreamRow()]);
    expect(rows[0]).toMatchObject({ eval_script: 'pytest', log_parser: 'parse_log_astropy' });
  });

  it('rejects a row missing a harness field', () => {
    const { base_commit: _drop, ...rest } = upstreamRow();
    expect(upstreamRowsSchema.safeParse([rest]).success).toBe(false);
  });
});

describe('ethosRowsFrom', () => {
  it('builds dataset rows with pinned image, statement and difficulty', () => {
    const rows = upstreamRowsSchema.parse([upstreamRow(), upstreamRow({ instance_id: 'b__b-1' })]);
    const out = ethosRowsFrom(
      rows,
      new Map([
        ['astropy__astropy-12907', `ghcr.io/acme/x@${DIGEST}`],
        ['b__b-1', `ghcr.io/acme/y@${DIGEST}`],
      ]),
    );
    expect(out[0]).toEqual({
      instance_id: 'astropy__astropy-12907',
      image: `ghcr.io/acme/x@${DIGEST}`,
      problem_statement: rows[0]?.problem_statement,
      difficulty: 'medium',
      base_commit: 'd16bfe05a744909de4b27f5875fe0d4ed41ce607',
    });
    expect(out).toHaveLength(2);
  });

  it('drops a base_commit that is not a full hex sha (collect then falls back to HEAD)', () => {
    const rows = upstreamRowsSchema.parse([upstreamRow({ base_commit: 'main; rm -rf /' })]);
    const out = ethosRowsFrom(
      rows,
      new Map([['astropy__astropy-12907', `ghcr.io/acme/x@${DIGEST}`]]),
    );
    expect(out[0]).not.toHaveProperty('base_commit');
  });

  it('throws when an instance has no resolved digest', () => {
    const rows = upstreamRowsSchema.parse([upstreamRow()]);
    expect(() => ethosRowsFrom(rows, new Map())).toThrow(/astropy__astropy-12907/);
  });
});

describe('SWEBENCH_VERIFIED descriptor', () => {
  it('pins the dataset revision and parquet sha', () => {
    expect(SWEBENCH_VERIFIED.taskIdPrefix).toBe('engineer/swebench/');
    expect(SWEBENCH_VERIFIED.category).toBe('swebench');
    expect(SWEBENCH_VERIFIED.revision).toMatch(/^[0-9a-f]{40}$/);
    for (const f of SWEBENCH_VERIFIED.files) expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('equals the revision and sha256 documented in adapters/README.md', () => {
    const readme = readFileSync(join(__dirname, '../adapters/README.md'), 'utf8');
    expect(readme).toContain(`\`${SWEBENCH_VERIFIED.revision}\``);
    expect(readme).toContain(`\`${SWEBENCH_VERIFIED.files[0]?.sha256}\``);
    expect(SWEBENCH_VERIFIED.revision).toBe('78f471bf655a3137b2e8a75af1501690ec009ec3');
    expect(SWEBENCH_VERIFIED.files[0]?.sha256).toBe(
      '030cfd7f2a704c4c0226e7f104c725a3b41230b1d3517f9c915ad7ea5be3fa25',
    );
  });

  it('is the adapter id (SWEBENCH_ADAPTER_ID derives from it)', () => {
    expect(SWEBENCH_ADAPTER_ID).toBe(SWEBENCH_VERIFIED.suiteId);
  });
});

describe('harnessColumnsSchema', () => {
  it('accepts a row carrying the four harness columns', () => {
    expect(harnessColumnsSchema.safeParse(upstreamRow()).success).toBe(true);
  });

  it.each(['image', 'eval_script', 'log_parser', 'eval_type'])(
    'rejects a row without %s',
    (col) => {
      const row = upstreamRow();
      delete row[col];
      expect(harnessColumnsSchema.safeParse(row).success).toBe(false);
    },
  );
});

describe('countUnknownDifficulty', () => {
  it('counts rows whose label is not one of the four known labels', () => {
    const rows = upstreamRowsSchema.parse([
      upstreamRow({ difficulty: '<15 min fix' }),
      upstreamRow({ instance_id: 'b__b-1', difficulty: '1-4 hours' }),
      upstreamRow({ instance_id: 'c__c-1', difficulty: 'whenever' }),
      upstreamRow({ instance_id: 'd__d-1', difficulty: undefined }),
    ]);
    expect(countUnknownDifficulty(rows)).toBe(2);
  });
});

describe('materialize with another descriptor', () => {
  it('derives task ids, category and difficulty from the descriptor and rows', async () => {
    const descriptor: PublicDatasetDescriptor = {
      ...SWEBENCH_VERIFIED,
      suiteId: 'swebench-ml',
      taskIdPrefix: 'engineer/swebench-ml/',
      category: 'swebench-ml',
    };
    const storage = new MapStorage();
    storage.seed(
      '/c/dataset.json',
      JSON.stringify([
        {
          instance_id: 'a__a-1',
          image: `ghcr.io/acme/x@${DIGEST}`,
          problem_statement: 'one',
          difficulty: 'easy',
        },
      ]),
    );
    const bank = await materializeSwebenchVerified(storage, '/c', 'rev', { descriptor });
    expect(bank.errors).toEqual([]);
    const task = bank.suites[0]?.tasks[0];
    expect(task?.manifest.id).toBe('engineer/swebench-ml/a__a-1');
    expect(task?.manifest.category).toBe('swebench-ml');
    expect(task?.manifest.difficulty).toBe('easy');
    expect(bank.suites[0]?.manifest.id).toBe('swebench-ml');
    expect(bank.suites[0]?.manifest.categories).toEqual(['swebench-ml']);
  });
});
