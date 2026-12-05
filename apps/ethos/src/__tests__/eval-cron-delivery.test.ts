import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EthosConfig } from '@ethosagent/config';
import { type CronJob, CronScheduler } from '@ethosagent/cron';
import { FsStorage } from '@ethosagent/storage-fs';
import { EthosError } from '@ethosagent/types';
import { type RunSummary, renderRunMarkdown, seedAllSystemJobs } from '@ethosagent/wiring';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildChannelSpeakers } from '../commands/gateway-voice';
import { createCronDeliver } from '../lib/cron-deliver';
import { type EvalCronDeps, runScheduledEval } from '../lib/eval-cron';

// Plan 02 F3 end to end: config → `seedAllSystemJobs` (origin from
// `evalSuite.alert.origin`) → the real `CronScheduler` → `persistAndDeliver`
// with a recording `deliver`. The eval run and the stores are stubs.

const SUNDAY = new Date(2026, 11, 6, 2, 0, 0);
const MONDAY = new Date(2026, 11, 7, 2, 0, 0);
const ORIGIN = { platform: 'telegram', chatId: '42' };

let testDir: string;

beforeEach(async () => {
  testDir = join(tmpdir(), `ethos-evalcron-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  await mkdir(join(testDir, 'scripts'), { recursive: true });
});

afterEach(async () => {
  await rm(testDir, { recursive: true, force: true });
});

const SUMMARY: RunSummary = {
  runId: 'run-7',
  status: 'completed',
  fingerprintKey: 'k',
  perSuite: [],
  spentUsd: 0.5,
  infraErrorRate: 0,
};

const ALERT = {
  alertId: 'run-7--engineer',
  runId: 'run-7',
  baselineRunId: 'run-1',
  suiteId: 'engineer',
  severity: 'soft' as const,
  delta: -0.05,
  ciLow: -0.08,
  ciHigh: -0.02,
  changedJson: '{"categories":[],"changed":[],"from":{},"to":{}}',
  createdAt: 1,
};

function config(evalSuite: EthosConfig['evalSuite']): EthosConfig {
  return { provider: 'anthropic', model: 'm', apiKey: 'sk', personality: 'r', evalSuite };
}

async function setup(
  cfg: EthosConfig,
  opts: {
    today: Date;
    summary?: RunSummary;
    alerts?: (typeof ALERT)[];
    /** The real delivery path instead of the recording one. */
    deliver?: (job: CronJob, text: string) => Promise<void>;
    /** Replaces the stubbed run (say, with a pre-flight refusal). */
    run?: EvalCronDeps['run'];
  },
): Promise<{ s: CronScheduler; sent: string[] }> {
  const sent: string[] = [];
  const deps: EvalCronDeps = {
    run: opts.run ?? (async () => opts.summary ?? SUMMARY),
    alerts: () => opts.alerts ?? [],
    now: () => opts.today,
    recordRegression: () => {},
    onError: () => {},
    reportRef: (job) => `${testDir}/output/${job}/`,
  };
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
    deliver:
      opts.deliver ??
      (async (_job, text) => {
        sent.push(text);
      }),
    systemTasks: {
      'eval-nightly': () => runScheduledEval('nightly', cfg, deps),
      'eval-weekly': () => runScheduledEval('weekly', cfg, deps),
      'eval-public-swebench-verified': () => runScheduledEval('monthly', cfg, deps),
    },
  });
  await seedAllSystemJobs(s, cfg, 'serve');
  return { s, sent };
}

async function persisted(jobId: string): Promise<string> {
  const dir = join(testDir, 'output', jobId);
  const [file] = await readdir(dir);
  if (!file) throw new Error('no run file');
  return readFile(join(dir, file), 'utf8');
}

describe('eval cron channel delivery (F3)', () => {
  it('an alert run delivers the short alert once and persists the full report', async () => {
    const cfg = config({ weekly: { enabled: true }, alert: { origin: ORIGIN } });
    const { s, sent } = await setup(cfg, { today: SUNDAY, alerts: [ALERT] });
    await s.runJobNow('eval-weekly');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/^eval-weekly: 1 regression alert \(run run-7\)/);
    expect(sent[0]).toContain('engineer (soft)');
    expect(sent[0]).not.toContain('## Eval run');
    expect(await persisted('eval-weekly')).toContain(renderRunMarkdown(SUMMARY, [ALERT]));
  });

  it('a clean run delivers nothing with onClean false (the default)', async () => {
    const cfg = config({ weekly: { enabled: true }, alert: { origin: ORIGIN } });
    const { s, sent } = await setup(cfg, { today: MONDAY });
    await s.runJobNow('eval-weekly');
    expect(sent).toEqual([]);
    expect(await persisted('eval-weekly')).toContain('No regression alert.');
  });

  it('a clean run delivers the short summary with onClean true', async () => {
    const cfg = config({ weekly: { enabled: true }, alert: { origin: ORIGIN, onClean: true } });
    const { s, sent } = await setup(cfg, { today: MONDAY });
    await s.runJobNow('eval-weekly');
    expect(sent).toEqual(['eval-weekly clean (run run-7): no regression']);
  });

  it('an invalid run delivers the notice with onClean false', async () => {
    const cfg = config({ weekly: { enabled: true }, alert: { origin: ORIGIN } });
    const { s, sent } = await setup(cfg, {
      today: MONDAY,
      summary: { ...SUMMARY, status: 'invalid', infraErrorRate: 0.12 },
    });
    await s.runJobNow('eval-weekly');
    expect(sent).toEqual(['eval-weekly invalid: infra errors 12.0% — check Docker']);
  });

  it('the nightly skip day delivers nothing, even with onClean', async () => {
    const cfg = config({
      nightly: { enabled: true },
      weekly: { enabled: true },
      alert: { origin: ORIGIN, onClean: true },
    });
    const { s, sent } = await setup(cfg, { today: SUNDAY, alerts: [ALERT] });
    await s.runJobNow('eval-nightly');
    expect(sent).toEqual([]);
    expect(await persisted('eval-nightly')).toMatch(/skipped/i);
  });

  // The recording `deliver` above hid that `createCronDeliver` refused every
  // system job (no bot is bound to personality "system"). This case runs the
  // real factory, with the real config-derived speakers, over a fake gateway.
  it('delivers through the real createCronDeliver as the configured bot', async () => {
    const cfg = config({
      weekly: { enabled: true },
      alert: { origin: { ...ORIGIN, botKey: 'ops' } },
    });
    const tracked: Array<{ target: unknown; text: string }> = [];
    const gateway = {
      sendTo: async () => ({ ok: false, error: 'not a web origin' }),
      notifyTracked: async (target: unknown, text: string) => {
        tracked.push({ target, text });
        return true;
      },
      listAdapters: () => [{ id: 'telegram:ops' }, { id: 'telegram:sales' }],
    };
    const { s } = await setup(cfg, {
      today: SUNDAY,
      alerts: [ALERT],
      deliver: createCronDeliver({ gateway, speaksFor: buildChannelSpeakers(cfg) }),
    });
    await s.runJobNow('eval-weekly');
    expect((await s.getJob('eval-weekly'))?.lastError).toBeUndefined();
    expect(tracked).toHaveLength(1);
    expect(tracked[0]?.target).toEqual({ platform: 'telegram', chatId: '42', botKey: 'ops' });
    expect(tracked[0]?.text).toMatch(/^eval-weekly: 1 regression alert/);
  });

  it('a job with no origin delivers nothing', async () => {
    const cfg = config({ weekly: { enabled: true }, alert: { onClean: true } });
    const { s, sent } = await setup(cfg, { today: SUNDAY, alerts: [ALERT] });
    expect((await s.getJob('eval-weekly'))?.origin).toBeUndefined();
    await s.runJobNow('eval-weekly');
    expect(sent).toEqual([]);
    expect(await persisted('eval-weekly')).toContain('SOFT');
  });
});

describe('monthly SWE-bench job delivery (plan 02b D11)', () => {
  const MONTHLY = { public: { swebenchVerified: { enabled: true } }, alert: { origin: ORIGIN } };

  it('a clean run with an alert row on file delivers nothing', async () => {
    const { s, sent } = await setup(config(MONTHLY), { today: MONDAY, alerts: [ALERT] });
    await s.runJobNow('eval-public-swebench-verified');
    expect(sent).toEqual([]);
    expect(await persisted('eval-public-swebench-verified')).toContain('No regression alert.');
  });

  it('a refused pre-flight is delivered and persisted, and the job records no failure', async () => {
    const { s, sent } = await setup(config(MONTHLY), {
      today: MONDAY,
      run: async () => {
        throw new EthosError({
          code: 'INVALID_INPUT',
          cause: 'SWE-bench grading mounts the Docker socket',
          action: 'Set evalSuite.public.swebenchVerified.allowDockerSocket: true.',
        });
      },
    });
    await s.runJobNow('eval-public-swebench-verified');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/^eval-public-swebench-verified refused: SWE-bench grading/);
    expect(await persisted('eval-public-swebench-verified')).toContain('refused');
    expect((await s.getJob('eval-public-swebench-verified'))?.lastError).toBeUndefined();
  });
});
