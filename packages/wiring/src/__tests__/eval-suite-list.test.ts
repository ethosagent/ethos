// `listEvalSuitesWith` (plan 02 F5, `ethos eval suite list`): built-in and user
// suites, task counts by split, and whether each suite's personality is
// installed. Real `FsStorage` over a temp tree.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { splitOf } from '@ethosagent/eval-harness';
import { FsStorage } from '@ethosagent/storage-fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listEvalSuitesWith } from '../eval-run';

const IMAGE = `ghcr.io/ethos/eval-node24@sha256:${'a'.repeat(64)}`;
const SLUGS = ['t0', 't1', 't4'];

let root: string;
let dataDir: string;
let builtinDir: string;

function writeSuite(dir: string, suiteId: string, personality: string, version = '3'): void {
  const suiteRoot = join(dir, suiteId);
  mkdirSync(suiteRoot, { recursive: true });
  writeFileSync(
    join(suiteRoot, 'suite.yaml'),
    [
      `id: ${suiteId}`,
      `personality: ${personality}`,
      `version: "${version}"`,
      `categories: [${suiteId}]`,
      'defaults:',
      '  timeoutSec: 60',
      `  image: ${IMAGE}`,
      '  budget:',
      '    maxCostUsd: 1',
      '    maxToolCalls: 10',
      '',
    ].join('\n'),
  );
  for (const slug of SLUGS) {
    const taskDir = join(suiteRoot, 'tasks', slug);
    mkdirSync(join(taskDir, 'checker'), { recursive: true });
    writeFileSync(join(taskDir, 'checker', 'check.sh'), 'exit 0\n');
    writeFileSync(
      join(taskDir, 'task.yaml'),
      [
        'schemaVersion: 1',
        `id: ${personality}/${suiteId}/${slug}`,
        `personality: ${personality}`,
        `category: ${suiteId}`,
        'difficulty: easy',
        'input:',
        `  prompt: "${slug}"`,
        'env:',
        `  image: ${IMAGE}`,
        '  network: none',
        '  memoryMb: 512',
        '  cpu: 1',
        '  timeoutSec: 60',
        'checker:',
        '  kind: answer',
        `  run: '{"match":"contains","expected":"PASS"}'`,
        'budget:',
        '  maxCostUsd: 1',
        '  maxToolCalls: 10',
        'source:',
        '  kind: authored',
        '',
      ].join('\n'),
    );
  }
}

/** Split counts of a fixture suite: `splitOf` hashes the full task id. */
function counts(personality: string, suiteId: string): { train: number; heldout: number } {
  const splits = SLUGS.map((s) => splitOf(`${personality}/${suiteId}/${s}`));
  return {
    train: splits.filter((x) => x === 'train').length,
    heldout: splits.filter((x) => x === 'heldout').length,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'eval-suite-list-'));
  dataDir = join(root, 'home');
  builtinDir = join(root, 'suites');
  mkdirSync(dataDir, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('listEvalSuitesWith', () => {
  it('fixture: demo has two train tasks and one held-out task', () => {
    expect(counts('engineer', 'demo')).toEqual({ train: 2, heldout: 1 });
  });

  it('lists built-in then user suites by id, with split counts and install state', async () => {
    // `engineer` is a live built-in; `coach` is archived, so not installed here.
    writeSuite(builtinDir, 'demo', 'engineer');
    writeSuite(builtinDir, 'coach', 'coach');
    writeSuite(join(dataDir, 'evals', 'suites'), 'mine', 'engineer', '7');
    // A user copy of a built-in id is shadowed by the built-in (D2).
    writeSuite(join(dataDir, 'evals', 'suites'), 'demo', 'engineer', '99');

    const list = await listEvalSuitesWith({
      storage: new FsStorage(),
      dataDir,
      builtinSuitesDir: builtinDir,
    });
    expect(list.filter((s) => s.source !== 'public')).toEqual([
      {
        suiteId: 'coach',
        source: 'builtin',
        personality: 'coach',
        version: '3',
        tasks: counts('coach', 'coach'),
        personalityInstalled: false,
      },
      {
        suiteId: 'demo',
        source: 'builtin',
        personality: 'engineer',
        version: '3',
        tasks: { train: 2, heldout: 1 },
        personalityInstalled: true,
      },
      {
        suiteId: 'mine',
        source: 'user',
        personality: 'engineer',
        version: '7',
        tasks: counts('engineer', 'mine'),
        personalityInstalled: true,
      },
    ]);
  });

  it('reports a suite that does not load instead of throwing', async () => {
    mkdirSync(join(builtinDir, 'broken'), { recursive: true });
    writeFileSync(join(builtinDir, 'broken', 'suite.yaml'), 'id: [\n');
    const list = await listEvalSuitesWith({
      storage: new FsStorage(),
      dataDir,
      builtinSuitesDir: builtinDir,
    });
    const ownRows = list.filter((s) => s.source !== 'public');
    expect(ownRows).toHaveLength(1);
    expect(ownRows[0]).toMatchObject({
      suiteId: 'broken',
      source: 'builtin',
      personality: null,
      version: null,
      tasks: { train: 0, heldout: 0 },
      personalityInstalled: false,
    });
    expect(ownRows[0]?.loadError).toEqual(expect.any(String));
  });

  it('an absent built-in dir and user dir list only the public suites', async () => {
    const list = await listEvalSuitesWith({ storage: new FsStorage(), dataDir });
    expect(list.map((s) => [s.suiteId, s.source])).toEqual([['swebench-verified', 'public']]);
  });
});
