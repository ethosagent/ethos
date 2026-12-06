// `listEvalSuitesWith` builds the personality registry only when a row needs it (S3 minor): no
// suite dirs and no imported public suite means no registry load.

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FsStorage } from '@ethosagent/storage-fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listEvalSuitesWith } from '../eval-run';
import { writeImportedPublicSuite } from './eval-public-fixtures';

const built = vi.hoisted(() => ({ count: 0 }));
vi.mock('@ethosagent/personalities', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ethosagent/personalities')>();
  return {
    ...actual,
    createPersonalityRegistry: (...args: Parameters<typeof actual.createPersonalityRegistry>) => {
      built.count += 1;
      return actual.createPersonalityRegistry(...args);
    },
  };
});

let dataDir: string;
beforeEach(() => {
  built.count = 0;
  dataDir = mkdtempSync(join(tmpdir(), 'ethos-suite-list-registry-'));
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

describe('listEvalSuitesWith personality registry', () => {
  it('builds no registry when no suite loads and no public suite is imported', async () => {
    mkdirSync(join(dataDir, 'evals', 'suites'), { recursive: true });
    const rows = await listEvalSuitesWith({ storage: new FsStorage(), dataDir });
    expect(rows.map((r) => r.suiteId)).toEqual(['swebench-verified']);
    expect(built.count).toBe(0);
  });

  it('builds it once when an imported public suite needs it', async () => {
    writeImportedPublicSuite(dataDir, 2);
    const rows = await listEvalSuitesWith({ storage: new FsStorage(), dataDir });
    expect(rows.find((r) => r.suiteId === 'swebench-verified')?.personalityInstalled).toBe(true);
    expect(built.count).toBe(1);
  });
});
