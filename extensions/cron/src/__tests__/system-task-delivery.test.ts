import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FsStorage } from '@ethosagent/storage-fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CronScheduler } from '../index';

// R23 (plan 02 F3): a system handler may return `{ output, delivery }`. The run
// file keeps `output` (the full report); only `delivery` is judged and sent,
// and an empty `delivery` is silent. Without `delivery` nothing changes.

let testDir: string;

beforeEach(async () => {
  testDir = join(
    tmpdir(),
    `ethos-cron-sysdeliver-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  await mkdir(join(testDir, 'scripts'), { recursive: true });
});

afterEach(async () => {
  await rm(testDir, { recursive: true, force: true });
});

type Result = { output: string; delivery?: string };

function makeScheduler(result: Result): { s: CronScheduler; sent: string[] } {
  const sent: string[] = [];
  const s = new CronScheduler({
    cronDir: testDir,
    scriptsDir: join(testDir, 'scripts'),
    tickIntervalMs: 999_999,
    storage: new FsStorage(),
    runJob: async (job) => ({
      jobId: job.id,
      ranAt: new Date().toISOString(),
      output: '',
      sessionKey: `cron:${job.id}`,
    }),
    deliver: async (_job, text) => {
      sent.push(text);
    },
    systemTasks: { report: async () => result },
  });
  return { s, sent };
}

const spec = {
  id: 'eval-nightly',
  name: 'Eval Nightly',
  schedule: '0 2 * * *',
  systemTask: 'report',
  origin: { platform: 'telegram', chatId: '42' },
};

async function persisted(): Promise<string> {
  const dir = join(testDir, 'output', 'eval-nightly');
  const [file] = await readdir(dir);
  if (!file) throw new Error('no run file');
  return readFile(join(dir, file), 'utf8');
}

describe('system task delivery (R23)', () => {
  it('persists output and delivers delivery when both are present', async () => {
    const { s, sent } = makeScheduler({ output: 'FULL REPORT', delivery: 'short alert' });
    await s.reconcileSystemJob(spec);
    const res = await s.runJobNow('eval-nightly');
    expect(sent).toEqual(['short alert']);
    expect(await persisted()).toContain('FULL REPORT');
    expect(await persisted()).not.toContain('short alert');
    expect(res.output).toBe('FULL REPORT');
  });

  it('an empty delivery is silent and still persists the output', async () => {
    const { s, sent } = makeScheduler({ output: 'FULL REPORT', delivery: '' });
    await s.reconcileSystemJob(spec);
    await s.runJobNow('eval-nightly');
    expect(sent).toEqual([]);
    expect(await persisted()).toContain('FULL REPORT');
  });

  it('without delivery the output is persisted and delivered as before', async () => {
    const { s, sent } = makeScheduler({ output: 'FULL REPORT' });
    await s.reconcileSystemJob(spec);
    await s.runJobNow('eval-nightly');
    expect(sent).toEqual(['FULL REPORT']);
    expect(await persisted()).toContain('FULL REPORT');
  });

  it('a job with no origin delivers nothing', async () => {
    const { s, sent } = makeScheduler({ output: 'FULL REPORT', delivery: 'short alert' });
    await s.reconcileSystemJob({ ...spec, origin: null });
    await s.runJobNow('eval-nightly');
    expect(sent).toEqual([]);
    expect(await persisted()).toContain('FULL REPORT');
  });
});
