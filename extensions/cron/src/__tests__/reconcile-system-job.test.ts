import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FsStorage } from '@ethosagent/storage-fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CronScheduler } from '../index';

// `reconcileSystemJob` — the half `seedSystemJob` never had.
//
// `seedSystemJob` returns an existing job untouched, so a schedule edited in
// config.yaml was ignored forever and a feature switched off kept firing. These
// are the three transitions that fixes, plus the one property that makes it
// safe to run on every boot of every host process: doing it twice changes
// nothing the second time.

let testDir: string;

beforeEach(async () => {
  testDir = join(
    tmpdir(),
    `ethos-cron-reconcile-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  await mkdir(join(testDir, 'scripts'), { recursive: true });
});

afterEach(async () => {
  await rm(testDir, { recursive: true, force: true });
});

function makeScheduler(storage: FsStorage = new FsStorage()): CronScheduler {
  return new CronScheduler({
    cronDir: testDir,
    scriptsDir: join(testDir, 'scripts'),
    tickIntervalMs: 999_999,
    storage,
    runJob: async (job) => ({
      jobId: job.id,
      ranAt: new Date().toISOString(),
      output: '',
      sessionKey: `cron:${job.id}`,
    }),
  });
}

const spec = {
  id: 'weekly-digest',
  name: 'Weekly Digest',
  schedule: '0 9 * * 1',
  systemTask: 'weekly-digest',
};

describe('CronScheduler.reconcileSystemJob', () => {
  it('updateJob ignores an origin key: only reconcileSystemJob changes origin', async () => {
    const s = makeScheduler();
    const origin = { platform: 'telegram', chatId: '1' };
    await s.reconcileSystemJob({ ...spec, origin });
    const hostile = { name: 'Renamed', origin: { platform: 'telegram', chatId: '999' } };
    await s.updateJob('weekly-digest', hostile as unknown as { name: string });
    const job = await s.getJob('weekly-digest');
    expect(job?.name).toBe('Renamed');
    expect(job?.origin).toEqual(origin);
  });

  it('creates a job that does not exist yet', async () => {
    const s = makeScheduler();
    const { action, job } = await s.reconcileSystemJob(spec);
    expect(action).toBe('created');
    expect(job?.id).toBe('weekly-digest');
    expect(job?.source).toBe('system');
    expect(job?.systemTask).toBe('weekly-digest');
  });

  it('patches the schedule when config changed', async () => {
    const s = makeScheduler();
    await s.reconcileSystemJob(spec);
    const before = await s.getJob('weekly-digest');

    const { action, job } = await s.reconcileSystemJob({ ...spec, schedule: '30 7 * * 5' });
    expect(action).toBe('patched');
    expect(job?.schedule).toBe('30 7 * * 5');
    // The next fire is recomputed, not carried over from the old schedule.
    expect(job?.nextRunAt).not.toBe(before?.nextRunAt);
    expect((await s.listJobs()).length).toBe(1);
  });

  it('removes the job when the config flag goes off', async () => {
    const s = makeScheduler();
    await s.reconcileSystemJob(spec);
    const { action, job } = await s.reconcileSystemJob({ ...spec, enabled: false });
    expect(action).toBe('removed');
    expect(job).toBeNull();
    expect(await s.getJob('weekly-digest')).toBeNull();
  });

  it('is a no-op when the flag is off and the job was never created', async () => {
    const s = makeScheduler();
    const { action } = await s.reconcileSystemJob({ ...spec, enabled: false });
    expect(action).toBe('unchanged');
    expect(await s.listJobs()).toEqual([]);
  });

  it('is idempotent — a second run over an unchanged spec changes nothing', async () => {
    const s = makeScheduler();
    await s.reconcileSystemJob(spec);
    const first = await s.getJob('weekly-digest');

    const { action } = await s.reconcileSystemJob(spec);
    expect(action).toBe('unchanged');
    expect(await s.getJob('weekly-digest')).toEqual(first);
  });

  it('recreates the job when the handler name changed', async () => {
    const s = makeScheduler();
    await s.reconcileSystemJob(spec);
    const { action, job } = await s.reconcileSystemJob({ ...spec, systemTask: 'weekly-digest-v2' });
    // `CronJobUpdate` carries no systemTask, and a job pointing at a handler
    // that no longer exists throws on every tick.
    expect(action).toBe('created');
    expect(job?.systemTask).toBe('weekly-digest-v2');
    expect((await s.listJobs()).length).toBe(1);
  });

  it('never touches a user job squatting the same id, and reports the conflict', async () => {
    const s = makeScheduler();
    await s.createJob({
      name: 'Weekly Digest',
      schedule: '0 6 * * *',
      prompt: 'my own digest',
      personalityId: 'researcher',
      missedRunPolicy: 'skip',
    });

    // `unchanged` would claim the desired state holds while the system job does
    // not exist at all — the caller has to be able to tell those apart.
    const { action } = await s.reconcileSystemJob(spec);
    expect(action).toBe('conflict');
    const job = await s.getJob('weekly-digest');
    expect(job?.source).toBe('user');
    expect(job?.prompt).toBe('my own digest');

    // And the disable path leaves it alone too — a user's job is their data —
    // but it is still a collision, not a quiet success.
    const off = await s.reconcileSystemJob({ ...spec, enabled: false });
    expect(off.action).toBe('conflict');
    expect(await s.getJob('weekly-digest')).not.toBeNull();
  });

  // --- FIX A: identity is the explicit id, never the display name -----------

  it('patches a renamed job instead of forking a second one', async () => {
    const s = makeScheduler();
    await s.reconcileSystemJob(spec);

    const { action, job } = await s.reconcileSystemJob({ ...spec, name: 'Weekly Roundup' });
    expect(action).toBe('patched');
    expect(job?.id).toBe('weekly-digest');
    expect(job?.name).toBe('Weekly Roundup');
    // The old job is not left behind still firing beside the new one.
    expect((await s.listJobs()).map((j) => j.id)).toEqual(['weekly-digest']);
  });

  it('removes the renamed job by id when its flag goes off', async () => {
    const s = makeScheduler();
    await s.reconcileSystemJob(spec);

    const { action } = await s.reconcileSystemJob({
      ...spec,
      name: 'Weekly Roundup',
      enabled: false,
    });
    expect(action).toBe('removed');
    expect(await s.listJobs()).toEqual([]);
  });

  // --- origin: optional channel delivery for a system job (plan 02 F3) -----

  const origin = { platform: 'telegram', chatId: '42', botKey: 'ops' };

  it('creates the job with the origin it is given', async () => {
    const s = makeScheduler();
    const { action, job } = await s.reconcileSystemJob({ ...spec, origin });
    expect(action).toBe('created');
    expect(job?.origin).toEqual(origin);
    expect((await s.getJob('weekly-digest'))?.origin).toEqual(origin);
  });

  it('patches the origin when config changed it', async () => {
    const s = makeScheduler();
    await s.reconcileSystemJob({ ...spec, origin });
    const next = { platform: 'slack', chatId: 'C9' };
    const { action, job } = await s.reconcileSystemJob({ ...spec, origin: next });
    expect(action).toBe('patched');
    expect(job?.origin).toEqual(next);
    expect((await s.getJob('weekly-digest'))?.origin).toEqual(next);
  });

  it('adds an origin to a job created without one', async () => {
    const s = makeScheduler();
    await s.reconcileSystemJob(spec);
    const { action, job } = await s.reconcileSystemJob({ ...spec, origin });
    expect(action).toBe('patched');
    expect(job?.origin).toEqual(origin);
  });

  it('is unchanged when the origin is equal', async () => {
    const s = makeScheduler();
    await s.reconcileSystemJob({ ...spec, origin });
    const first = await s.getJob('weekly-digest');
    const { action } = await s.reconcileSystemJob({ ...spec, origin: { ...origin } });
    expect(action).toBe('unchanged');
    expect(await s.getJob('weekly-digest')).toEqual(first);
  });

  it('clears the origin when config goes back to null', async () => {
    const s = makeScheduler();
    await s.reconcileSystemJob({ ...spec, origin });
    const { action, job } = await s.reconcileSystemJob({ ...spec, origin: null });
    expect(action).toBe('patched');
    expect(job?.origin).toBeUndefined();
    expect((await s.getJob('weekly-digest'))?.origin).toBeUndefined();
    // And a null over no origin is a no-op.
    expect((await s.reconcileSystemJob({ ...spec, origin: null })).action).toBe('unchanged');
  });

  it('leaves the origin alone when the spec does not mention it', async () => {
    const s = makeScheduler();
    await s.reconcileSystemJob({ ...spec, origin });
    const { action } = await s.reconcileSystemJob(spec);
    expect(action).toBe('unchanged');
    expect((await s.getJob('weekly-digest'))?.origin).toEqual(origin);
  });

  it('patches when only the botKey changed', async () => {
    const s = makeScheduler();
    await s.reconcileSystemJob({ ...spec, origin });
    const { action, job } = await s.reconcileSystemJob({
      ...spec,
      origin: { ...origin, botKey: 'other' },
    });
    expect(action).toBe('patched');
    expect(job?.origin?.botKey).toBe('other');
  });

  it('patches when only the threadId changed', async () => {
    const s = makeScheduler();
    await s.reconcileSystemJob({ ...spec, origin });
    const { action, job } = await s.reconcileSystemJob({
      ...spec,
      origin: { ...origin, threadId: 't-7' },
    });
    expect(action).toBe('patched');
    expect(job?.origin?.threadId).toBe('t-7');
  });

  it('writes a schedule and origin change in one jobs.json write', async () => {
    const storage = new FsStorage();
    const s = makeScheduler(storage);
    await s.reconcileSystemJob(spec);
    const writes: string[] = [];
    const real = storage.writeAtomic.bind(storage);
    storage.writeAtomic = async (path, data) => {
      if (path.endsWith('jobs.json')) writes.push(path);
      return real(path, data);
    };
    await s.reconcileSystemJob({ ...spec, schedule: '30 7 * * 5', origin });
    expect(writes).toHaveLength(1);
    const job = await s.getJob('weekly-digest');
    expect(job?.schedule).toBe('30 7 * * 5');
    expect(job?.origin).toEqual(origin);
  });

  it('patches the schedule and the origin together', async () => {
    const s = makeScheduler();
    await s.reconcileSystemJob(spec);
    const { action, job } = await s.reconcileSystemJob({
      ...spec,
      schedule: '30 7 * * 5',
      origin,
    });
    expect(action).toBe('patched');
    expect(job?.schedule).toBe('30 7 * * 5');
    expect(job?.origin).toEqual(origin);
  });

  it('adopts a job stored under the id an earlier release slugified from the name', async () => {
    const s = makeScheduler();
    // What `seedSystemJob` (name-derived id) wrote on every install before this.
    await s.seedSystemJob({
      name: 'Weekly Digest',
      schedule: '0 9 * * 1',
      systemTask: 'weekly-digest',
    });

    const { action, job } = await s.reconcileSystemJob(spec);
    expect(action).toBe('unchanged');
    expect(job?.id).toBe('weekly-digest');
    expect((await s.listJobs()).length).toBe(1);
  });
});
