// Public suite resolution and listing (plan 02b D4/D6): not imported, imported, reserved ids and
// the instance-image workspace seed. Real `FsStorage` over a temp tree.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LoadedTask } from '@ethosagent/eval-harness';
import { FsStorage } from '@ethosagent/storage-fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  extractPublicWorkspace,
  isPublicPreflightRefusal,
  publicSuiteStatus,
  resolvePublicSuite,
} from '../eval-public-suites';
import { listEvalSuitesWith, resolveSuite, suiteRootOf } from '../eval-run';
import { PUBLIC_ID_COLLISION_NOTE } from '../eval-suite-list';
import { writeImportedPublicSuite } from './eval-public-fixtures';

const storage = new FsStorage();
let root: string;
let dataDir: string;
let builtin: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'eval-public-suites-'));
  dataDir = join(root, 'home');
  builtin = join(root, 'builtin');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(builtin, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const env = () => ({ storage, dataDir, builtinSuitesDir: builtin });

describe('public suite resolution', () => {
  it('not imported: listed with a loadError and resolveSuite throws with an import action', async () => {
    const rows = await listEvalSuitesWith(env());
    const row = rows.find((r) => r.suiteId === 'swebench-verified');
    expect(row).toMatchObject({
      source: 'public',
      public: { imported: false, instances: 0 },
      tasks: { train: 0, heldout: 0 },
    });
    expect(row?.loadError).toContain('ethos eval import swebench-verified');
    await expect(resolveSuite(env(), 'swebench-verified', 'all')).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      cause: 'suite swebench-verified is not imported',
      action: expect.stringContaining('ethos eval import swebench-verified'),
    });
  });

  it('not imported: the refusal is marked as a pre-flight refusal', async () => {
    const err = await resolveSuite(env(), 'swebench-verified', 'all').catch((e: unknown) => e);
    expect(isPublicPreflightRefusal(err)).toBe(true);
  });

  it('imported: five held-out tasks, listed as public with its import state', async () => {
    writeImportedPublicSuite(dataDir, 5);
    const suite = await resolveSuite(env(), 'swebench-verified', 'all');
    expect(suite.tasks).toHaveLength(5);
    expect(suite.tasks.every((t) => t.split === 'heldout')).toBe(true);
    expect((await resolveSuite(env(), 'swebench-verified', 'train')).tasks).toHaveLength(0);
    const row = (await listEvalSuitesWith(env())).find((r) => r.suiteId === 'swebench-verified');
    expect(row).toMatchObject({
      source: 'public',
      personality: 'engineer',
      tasks: { train: 0, heldout: 5 },
      public: { imported: true, instances: 5, importedAt: '2026-12-01T00:00:00.000Z' },
    });
    expect(row?.loadError).toBeUndefined();
  });

  it('a half-written import (no import.json) is not imported', async () => {
    const dir = join(dataDir, 'evals', 'cache', 'swebench-verified');
    writeImportedPublicSuite(dataDir, 1);
    rmSync(join(dir, (await storage.listEntries(dir))[0]?.name ?? '', 'import.json'));
    expect((await publicSuiteStatus(env(), 'swebench-verified')).imported).toBe(false);
    await expect(resolvePublicSuite(env(), 'swebench-verified', 'all')).rejects.toThrow(
      /not imported/,
    );
  });

  it('a user dir named like a public suite is reserved and never loaded', async () => {
    writeImportedPublicSuite(dataDir, 2);
    const dir = join(dataDir, 'evals', 'suites', 'swebench-verified');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'suite.yaml'), 'id: swebench-verified\n');
    expect(await suiteRootOf(env(), 'swebench-verified')).toBeUndefined();
    const rows = (await listEvalSuitesWith(env())).filter((r) => r.suiteId === 'swebench-verified');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      source: 'public',
      tasks: { train: 0, heldout: 2 },
      notes: [PUBLIC_ID_COLLISION_NOTE],
    });
    expect(rows[0]?.loadError).toBeUndefined();
    // The public suite of that id still resolves from the import, not from the dir.
    expect((await resolveSuite(env(), 'swebench-verified', 'all')).tasks).toHaveLength(2);
  });
});

describe('a colliding dir on a not-imported public suite', () => {
  it('keeps "not imported" as the loadError and puts the collision in notes', async () => {
    const dir = join(dataDir, 'evals', 'suites', 'swebench-verified');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'suite.yaml'), 'id: swebench-verified\n');
    const rows = (await listEvalSuitesWith(env())).filter((r) => r.suiteId === 'swebench-verified');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.loadError).toContain('ethos eval import swebench-verified');
    expect(rows[0]?.notes).toEqual([PUBLIC_ID_COLLISION_NOTE]);
  });
});

describe('extractPublicWorkspace', () => {
  const task = (image: string): LoadedTask =>
    ({ manifest: { id: 'engineer/swebench/x', env: { image } } }) as unknown as LoadedTask;
  const PINNED = `swebench/sweb.eval.x86_64.x:latest@sha256:${'d'.repeat(64)}`;
  const docker = (calls: string[], opts: { cpExit?: number; git?: boolean } = {}) => ({
    createContainer: async (name: string, image: string) => {
      calls.push(`create ${name} ${image}`);
      return { exitCode: 0, stdout: 'cid\n' };
    },
    cpOut: async (c: string, src: string, dest: string, allowedRoot: string) => {
      calls.push(`cp ${c}:${src} within ${allowedRoot}`);
      if (opts.git !== false) mkdirSync(join(dest, '.git'), { recursive: true });
      return { exitCode: opts.cpExit ?? 0, stdout: '' };
    },
    removeContainer: async (c: string) => {
      calls.push(`rm ${c}`);
      return { exitCode: 0, stdout: '' };
    },
  });

  it('extracts /testbed into the workspace, confined to the run dir, and removes the container', async () => {
    const calls: string[] = [];
    const workspaceDir = join(root, 'ws');
    await extractPublicWorkspace({
      docker: docker(calls),
      storage,
      task: task(PINNED),
      workspaceDir,
      allowedRoot: root,
      attemptId: 'run-1--engineer--swebench--x--1',
    });
    expect(calls).toEqual([
      `create ethos-eval-run-1--engineer--swebench--x--1 ${PINNED}`,
      `cp cid:/testbed/. within ${root}`,
      'rm cid',
    ]);
    expect(await storage.exists(join(workspaceDir, '.git'))).toBe(true);
  });

  it('refuses a tag-only image before touching Docker', async () => {
    const calls: string[] = [];
    await expect(
      extractPublicWorkspace({
        docker: docker(calls),
        storage,
        task: task('swebench/sweb.eval.x86_64.x:latest'),
        workspaceDir: join(root, 'ws'),
        allowedRoot: root,
        attemptId: 'a',
      }),
    ).rejects.toThrow(/not digest-pinned/);
    expect(calls).toEqual([]);
  });

  it.each([
    ['a non-zero cp', { cpExit: 1 }, /cp exit 1/],
    ['a copy without .git', { git: false }, /no \.git/],
  ])('%s throws (infra), after the container is removed', async (_n, opts, re) => {
    const calls: string[] = [];
    await expect(
      extractPublicWorkspace({
        docker: docker(calls, opts),
        storage,
        task: task(PINNED),
        workspaceDir: join(root, 'ws'),
        allowedRoot: root,
        attemptId: 'a',
      }),
    ).rejects.toThrow(re);
    expect(calls.at(-1)).toBe('rm cid');
  });
});
