import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Storage, StorageDirEntry } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { categoryOf } from '../local-report';
import { legacyJsonlSuite, loadSuite } from '../suite/loader';
import { splitOf } from '../suite/split';

const DIGEST =
  'ghcr.io/ethos/eval@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

class MapStorage implements Storage {
  private files = new Map<string, string>();
  private dirs = new Set<string>();

  seed(path: string, content: string): void {
    this.files.set(path, content);
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) {
      this.dirs.add(parts.slice(0, i).join('/'));
    }
  }

  mkdir(dir: string): Promise<void> {
    this.dirs.add(dir);
    return Promise.resolve();
  }

  read(path: string): Promise<string | null> {
    return Promise.resolve(this.files.get(path) ?? null);
  }

  readBytes(): Promise<Uint8Array | null> {
    return Promise.resolve(null);
  }

  exists(path: string): Promise<boolean> {
    return Promise.resolve(this.files.has(path) || this.dirs.has(path));
  }

  mtime(): Promise<number | null> {
    return Promise.resolve(1);
  }

  list(dir: string): Promise<string[]> {
    if (!this.dirs.has(dir) && !this.files.has(joinPath(dir, 'placeholder'))) {
      const children = new Set<string>();
      const prefix = `${dir}/`;
      for (const file of this.files.keys()) {
        if (file.startsWith(prefix)) {
          const rest = file.slice(prefix.length);
          const seg = rest.split('/')[0];
          if (seg) children.add(seg);
        }
      }
      for (const d of this.dirs) {
        if (d.startsWith(prefix)) {
          const rest = d.slice(prefix.length);
          const seg = rest.split('/')[0];
          if (seg) children.add(seg);
        }
      }
      return Promise.resolve([...children]);
    }
    const prefix = `${dir}/`;
    const children = new Set<string>();
    for (const file of this.files.keys()) {
      if (file.startsWith(prefix)) {
        const rest = file.slice(prefix.length);
        const seg = rest.split('/')[0];
        if (seg) children.add(seg);
      }
    }
    for (const d of this.dirs) {
      if (d.startsWith(prefix)) {
        const rest = d.slice(prefix.length);
        const seg = rest.split('/')[0];
        if (seg) children.add(seg);
      }
    }
    return Promise.resolve([...children]);
  }

  listEntries(): Promise<StorageDirEntry[]> {
    return Promise.resolve([]);
  }

  write(path: string, content: string): Promise<void> {
    this.seed(path, content);
    return Promise.resolve();
  }

  append(): Promise<void> {
    return Promise.resolve();
  }

  writeAtomic(): Promise<void> {
    return Promise.resolve();
  }

  remove(): Promise<void> {
    return Promise.resolve();
  }

  rename(): Promise<void> {
    return Promise.resolve();
  }

  chmod(): Promise<void> {
    return Promise.resolve();
  }
}

function joinPath(...parts: string[]): string {
  return parts.join('/');
}

const suiteYaml = (network: 'none' | 'bridge') => `id: demo
personality: engineer
version: "1"
categories:
  - bugfix
network: ${network}
defaults:
  timeoutSec: 300
  image: ${DIGEST}
  budget:
    maxCostUsd: 0.5
    maxToolCalls: 30
`;

const taskYaml = (network: 'none' | 'bridge', id: string) => `schemaVersion: 1
id: ${id}
personality: engineer
category: bugfix
difficulty: easy
input:
  prompt: do work
env:
  image: ${DIGEST}
  network: ${network}
  memoryMb: 1024
  cpu: 1
  timeoutSec: 300
checker:
  kind: answer
  run: '{"match":"contains","expected":"ok"}'
budget:
  maxCostUsd: 0.1
  maxToolCalls: 10
source:
  kind: authored
`;

describe('loadSuite', () => {
  it('rejects bridge task env when suite network is none', async () => {
    const storage = new MapStorage();
    storage.seed('suites/demo/suite.yaml', suiteYaml('none'));
    storage.seed(
      'suites/demo/tasks/bridge-task/task.yaml',
      taskYaml('bridge', 'engineer/bugfix/bridge-task'),
    );
    const bank = await loadSuite({ kind: 'dir', root: 'suites', storage }, 'demo', {
      split: 'all',
    });
    expect(bank.suites[0]?.tasks.length).toBe(0);
    expect(bank.errors.some((e) => e.path === 'env.network')).toBe(true);
    expect(bank.errors.some((e) => e.file.endsWith('task.yaml'))).toBe(true);
  });

  it('includes a load error with file and zod path', async () => {
    const storage = new MapStorage();
    storage.seed('suites/demo/suite.yaml', suiteYaml('none'));
    storage.seed(
      'suites/demo/tasks/bad-task/task.yaml',
      taskYaml('none', 'engineer/bugfix/bad-task').replace(
        'personality: engineer',
        'personality: mismatch',
      ),
    );
    const bank = await loadSuite({ kind: 'dir', root: 'suites', storage }, 'demo', {
      split: 'all',
    });
    expect(bank.errors.length).toBeGreaterThan(0);
    const err = bank.errors.find((e) => e.file.includes('task.yaml'));
    expect(err?.file).toContain('task.yaml');
    expect(err?.path.length).toBeGreaterThan(0);
    expect(err?.message.length).toBeGreaterThan(0);
  });

  it('excludes held-out tasks when split is train', async () => {
    let heldId = 'engineer/bugfix/held-probe';
    for (let i = 0; i < 500; i++) {
      const candidate = `engineer/bugfix/held-probe-${i}`;
      if (splitOf(candidate) === 'heldout') {
        heldId = candidate;
        break;
      }
    }
    expect(splitOf(heldId)).toBe('heldout');

    const storage = new MapStorage();
    storage.seed('suites/demo/suite.yaml', suiteYaml('bridge'));
    storage.seed(`suites/demo/tasks/${heldId.split('/')[2]}/task.yaml`, taskYaml('none', heldId));
    const all = await loadSuite({ kind: 'dir', root: 'suites', storage }, 'demo', { split: 'all' });
    const train = await loadSuite({ kind: 'dir', root: 'suites', storage }, 'demo', {
      split: 'train',
    });
    expect(all.suites[0]?.tasks.some((t) => t.manifest.id === heldId)).toBe(true);
    expect(train.suites[0]?.tasks.some((t) => t.manifest.id === heldId)).toBe(false);
  });
});

describe('legacyJsonlSuite', () => {
  const suiteDir = join(import.meta.dirname, '..', '..', '..', '..', 'evals', 'local');

  it('loads the 12-task local suite with id-prefix categories', async () => {
    const tasksJsonl = await readFile(join(suiteDir, 'tasks.jsonl'), 'utf-8');
    const expectedJsonl = await readFile(join(suiteDir, 'expected.jsonl'), 'utf-8');
    const bank = legacyJsonlSuite(tasksJsonl, expectedJsonl);
    expect(bank.errors).toHaveLength(0);
    expect(bank.suites[0]?.tasks).toHaveLength(12);
    const LegacyIdSchema = z.object({ id: z.string() });
    const legacyIds = tasksJsonl
      .trim()
      .split('\n')
      .map((line) => LegacyIdSchema.parse(JSON.parse(line)));
    for (const row of legacyIds) {
      const category = categoryOf(row.id);
      const match = bank.suites[0]?.tasks.find(
        (t) =>
          t.manifest.category === category &&
          t.manifest.id.endsWith(`/${row.id.split('/').slice(1).join('/')}`),
      );
      expect(match).toBeDefined();
      expect(match?.manifest.checker.kind).toBe('answer');
    }
    expect(bank.suites[0]?.manifest.categories).toEqual(
      expect.arrayContaining([
        'tool-calling',
        'json-discipline',
        'planning',
        'coding',
        'compaction-survival',
      ]),
    );
  });
});
