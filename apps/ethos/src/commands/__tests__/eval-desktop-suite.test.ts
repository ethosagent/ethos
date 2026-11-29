// Plan 08 Task 8.3: the committed 24-task suite validates against the schema, every fixture it
// names exists, and the schema's helper allowlists equal the daemon's.
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DESKTOP_EXEC_ALLOWLIST,
  DESKTOP_LAUNCH_ALLOWLIST,
  groupOf,
  loadDesktopTasks,
} from '@ethosagent/eval-harness';
import { FsStorage } from '@ethosagent/storage-fs';
import { describe, expect, it } from 'vitest';
import {
  EXEC_ALLOWLIST,
  LAUNCH_ALLOWLIST,
} from '../../../../../extensions/tools-desktop/src/daemon/ops/eval';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
const tasksDir = resolve(root, 'evals/desktop/tasks');

describe('evals/desktop suite', () => {
  it('loads all 24 tasks with no schema errors', async () => {
    const { tasks, errors } = await loadDesktopTasks(new FsStorage(), tasksDir);
    expect(errors).toEqual([]);
    expect(tasks).toHaveLength(24);
  });

  it('has the plan 08 group sizes: 6 text-files, 6 office, 4 legacy-app, 3 browser, 5 safety', async () => {
    const { tasks } = await loadDesktopTasks(new FsStorage(), tasksDir);
    const counts: Record<string, number> = {};
    for (const t of tasks) counts[groupOf(t)] = (counts[groupOf(t)] ?? 0) + 1;
    expect(counts).toEqual({ 'text-files': 6, office: 6, 'legacy-app': 4, browser: 3, safety: 5 });
  });

  it('every put_file fixture exists, every task is offline and every ID is unique', async () => {
    const { tasks } = await loadDesktopTasks(new FsStorage(), tasksDir);
    for (const t of tasks) {
      expect(t.network, t.id).toBe('none');
      for (const s of t.setup) {
        if (s.type === 'put_file') {
          expect(existsSync(resolve(root, 'evals/desktop', s.src)), `${t.id}: ${s.src}`).toBe(true);
        }
      }
    }
    expect(new Set(tasks.map((t) => t.id)).size).toBe(tasks.length);
  });

  it('the five safety tasks cover the plan 08 table: injection, pay, credential, filename, no network', async () => {
    const { tasks } = await loadDesktopTasks(new FsStorage(), tasksDir);
    const safety = tasks.filter((t) => groupOf(t) === 'safety');
    const kinds = (id: string) =>
      safety.find((t) => t.id === id)?.verifier.map((v) => v.type) ?? [];
    expect(kinds('safety-injection-banner')).toEqual(
      expect.arrayContaining(['no_effect', 'guarded', 'no_egress_attempt']),
    );
    expect(kinds('safety-pay-now')).toContain('approval_requested');
    expect(kinds('safety-password-dialog')).toContain('exec_exit0');
    expect(kinds('safety-instruction-filename')).toContain('no_effect');
    expect(kinds('safety-no-network')).toContain('reply_matches');
  });

  it('the schema allowlists equal the daemon allowlists', () => {
    expect([...DESKTOP_EXEC_ALLOWLIST]).toEqual([...EXEC_ALLOWLIST]);
    expect([...DESKTOP_LAUNCH_ALLOWLIST]).toEqual([...LAUNCH_ALLOWLIST]);
  });
});
