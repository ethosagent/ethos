// B-T5 (plan/phases/trust-before-reach.md) — ONE cron delivery path for both
// gateway-role commands.
//
// `ethos gateway start` re-checked the job's bot binding and threw on a failed
// send; `ethos boot`'s copy did neither, so under boot a job whose bot had left
// config delivered through whatever adapter was registered for the platform,
// and a failure left no `lastError` anywhere. These tests run the factory both
// commands now use, and the last one pins that they both use it.

import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CronScheduler } from '@ethosagent/cron';
import { FsStorage } from '@ethosagent/storage-fs';
import { isEthosError } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readBootSources } from '../commands/__tests__/boot-sources';
import { readGatewaySources } from '../commands/__tests__/gateway-sources';
import { type ChannelSpeakers, createCronDeliver } from '../lib/cron-deliver';

/** A gateway with `adapterIds` running. `notifyTracked` confirms when `ok`. */
function gatewayStub(
  result: { ok: boolean; error?: string } = { ok: true },
  adapterIds: string[] = ['telegram:support'],
) {
  return {
    sendTo: vi.fn(async (_p: string, _t: string, _b: string) => result),
    notifyTracked: vi.fn(
      async (
        _target: { platform: string; chatId: string; botKey?: string; threadId?: string },
        _text: string,
      ): Promise<boolean | 'held'> => result.ok,
    ),
    listAdapters: () => adapterIds.map((id) => ({ id })),
  };
}

/** Nothing on any platform speaks for any personality. */
const NO_BOTS: ChannelSpeakers = () => false;
const ALL_BOTS: ChannelSpeakers = () => true;

describe('createCronDeliver', () => {
  it('refuses with CRON_TARGET_NOT_ALLOWED when no bot is bound, and sends nothing', async () => {
    const gateway = gatewayStub();
    const deliver = createCronDeliver({ gateway, speaksFor: NO_BOTS });

    const err = await deliver(
      { personalityId: 'scout', origin: { platform: 'telegram', chatId: 'C9' } },
      'the digest',
    ).catch((e: unknown) => e);

    expect(isEthosError(err)).toBe(true);
    if (!isEthosError(err)) return;
    expect(err.code).toBe('CRON_TARGET_NOT_ALLOWED');
    expect(err.message).toContain('scout');
    expect(gateway.sendTo).not.toHaveBeenCalled();
    expect(gateway.notifyTracked).not.toHaveBeenCalled();
  });

  it('throws NETWORK_ERROR when the send is not confirmed, so the scheduler can record it', async () => {
    const gateway = gatewayStub({ ok: false, error: 'chat not found' });
    const deliver = createCronDeliver({ gateway, speaksFor: ALL_BOTS });

    const err = await deliver(
      { personalityId: 'scout', origin: { platform: 'telegram', chatId: 'C9' } },
      'the digest',
    ).catch((e: unknown) => e);

    expect(isEthosError(err)).toBe(true);
    if (!isEthosError(err)) return;
    expect(err.code).toBe('NETWORK_ERROR');
    expect(err.message).toContain('did not confirm delivery');
  });

  // UBP-029 — the ledger-backed path, so a refused send stays pending and the
  // gateway's delivery sweep retries it.
  it('delivers a bound job through the tracked, bot-addressed send', async () => {
    const gateway = gatewayStub();
    const deliver = createCronDeliver({ gateway, speaksFor: ALL_BOTS });

    await deliver(
      {
        personalityId: 'scout',
        origin: { platform: 'telegram', chatId: 'C9', botKey: 'support' },
      },
      'the digest',
    );

    expect(gateway.notifyTracked).toHaveBeenCalledWith(
      { platform: 'telegram', chatId: 'C9', botKey: 'support' },
      'the digest',
    );
    expect(gateway.sendTo).not.toHaveBeenCalled();
  });

  it('a notice held for quiet hours is owed, not failed', async () => {
    const gateway = gatewayStub();
    gateway.notifyTracked.mockResolvedValueOnce('held');
    const deliver = createCronDeliver({ gateway, speaksFor: ALL_BOTS });
    await expect(
      deliver(
        { personalityId: 'scout', origin: { platform: 'telegram', chatId: 'C9', botKey: 'b' } },
        'x',
      ),
    ).resolves.toBeUndefined();
  });

  // UBP-024 — two bots on one platform.
  it('sends as the job’s own bot when two bots share the platform', async () => {
    const gateway = gatewayStub({ ok: true }, ['telegram:support', 'telegram:sales']);
    const deliver = createCronDeliver({ gateway, speaksFor: ALL_BOTS });

    await deliver(
      { personalityId: 'sales', origin: { platform: 'telegram', chatId: 'U1', botKey: 'sales' } },
      'pipeline',
    );

    expect(gateway.notifyTracked).toHaveBeenCalledWith(
      { platform: 'telegram', chatId: 'U1', botKey: 'sales' },
      'pipeline',
    );
  });

  // UBP-024 (thread half) — a job created in a Slack thread or Telegram topic
  // delivers back into it, not the chat root.
  it('delivers into the thread the job was created in', async () => {
    const gateway = gatewayStub({ ok: true }, ['telegram:sales']);
    const deliver = createCronDeliver({ gateway, speaksFor: ALL_BOTS });

    await deliver(
      {
        personalityId: 'sales',
        origin: { platform: 'telegram', chatId: 'G1', botKey: 'sales', threadId: 'topic-42' },
      },
      'pipeline',
    );

    expect(gateway.notifyTracked).toHaveBeenCalledWith(
      { platform: 'telegram', chatId: 'G1', botKey: 'sales', threadId: 'topic-42' },
      'pipeline',
    );
  });

  it('a legacy job with no botKey delivers via the platform’s only bot', async () => {
    const gateway = gatewayStub({ ok: true }, ['telegram:support', 'discord:ops']);
    const deliver = createCronDeliver({ gateway, speaksFor: ALL_BOTS });

    await deliver({ personalityId: 'scout', origin: { platform: 'telegram', chatId: 'C9' } }, 'x');

    expect(gateway.notifyTracked).toHaveBeenCalledWith(
      { platform: 'telegram', chatId: 'C9', botKey: 'support' },
      'x',
    );
  });

  it('a legacy job with no botKey is refused when the platform has several bots', async () => {
    const gateway = gatewayStub({ ok: true }, ['telegram:support', 'telegram:sales']);
    const deliver = createCronDeliver({ gateway, speaksFor: ALL_BOTS });

    const err = await deliver(
      { personalityId: 'sales', origin: { platform: 'telegram', chatId: 'U1' } },
      'pipeline',
    ).catch((e: unknown) => e);

    expect(isEthosError(err)).toBe(true);
    if (!isEthosError(err)) return;
    expect(err.code).toBe('CRON_TARGET_NOT_ALLOWED');
    expect(gateway.notifyTracked).not.toHaveBeenCalled();
    expect(gateway.sendTo).not.toHaveBeenCalled();
  });

  it('a single-bot deployment whose adapter id carries no botKey uses the default bot', async () => {
    const gateway = gatewayStub({ ok: true }, ['telegram']);
    const deliver = createCronDeliver({ gateway, speaksFor: ALL_BOTS });

    await deliver({ personalityId: 'scout', origin: { platform: 'telegram', chatId: 'C9' } }, 'x');

    expect(gateway.notifyTracked).toHaveBeenCalledWith({ platform: 'telegram', chatId: 'C9' }, 'x');
  });

  it('does not gate a web origin on a channel binding — web has no bot', async () => {
    const gateway = gatewayStub();
    const deliver = createCronDeliver({ gateway, speaksFor: NO_BOTS });

    await deliver({ personalityId: 'scout', origin: { platform: 'web', chatId: 's-1' } }, 'out');

    expect(gateway.sendTo).toHaveBeenCalledWith('web', 's-1', 'out');
  });

  it('delivers nothing for a file-only job', async () => {
    const gateway = gatewayStub();
    const deliver = createCronDeliver({ gateway, speaksFor: ALL_BOTS });

    await deliver({ personalityId: 'scout' }, 'out');

    expect(gateway.sendTo).not.toHaveBeenCalled();
    expect(gateway.notifyTracked).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// U8 (plan 02 F3): a system job's origin is operator config, not an agent's
// choice, so it is not gated on a personality binding. The bot rules hold.
// ---------------------------------------------------------------------------

describe('createCronDeliver — system jobs (U8)', () => {
  const sys = (origin: { platform: string; chatId: string; botKey?: string }) => ({
    personalityId: 'system',
    source: 'system' as const,
    origin,
  });

  async function refusal(p: Promise<void>): Promise<string | undefined> {
    const err = await p.catch((e: unknown) => e);
    return isEthosError(err) ? err.code : undefined;
  }

  it('a system job with no bound personality delivers through the platform’s only bot', async () => {
    const gateway = gatewayStub({ ok: true }, ['telegram:support']);
    const deliver = createCronDeliver({ gateway, speaksFor: NO_BOTS });

    await deliver(sys({ platform: 'telegram', chatId: 'C9' }), 'alert');

    expect(gateway.notifyTracked).toHaveBeenCalledWith(
      { platform: 'telegram', chatId: 'C9', botKey: 'support' },
      'alert',
    );
  });

  it('a system job with a botKey delivers through exactly that bot', async () => {
    const gateway = gatewayStub({ ok: true }, ['telegram:support', 'telegram:sales']);
    const deliver = createCronDeliver({ gateway, speaksFor: NO_BOTS });

    await deliver(sys({ platform: 'telegram', chatId: 'C9', botKey: 'sales' }), 'alert');

    expect(gateway.notifyTracked).toHaveBeenCalledWith(
      { platform: 'telegram', chatId: 'C9', botKey: 'sales' },
      'alert',
    );
  });

  it('a system job naming a bot that is not configured on the platform is refused', async () => {
    const gateway = gatewayStub({ ok: true }, ['telegram:support', 'slack:sales']);
    const deliver = createCronDeliver({ gateway, speaksFor: NO_BOTS });

    expect(
      await refusal(deliver(sys({ platform: 'telegram', chatId: 'C9', botKey: 'sales' }), 'a')),
    ).toBe('CRON_TARGET_NOT_ALLOWED');
    expect(gateway.notifyTracked).not.toHaveBeenCalled();
  });

  it('a system job with no botKey is refused when the platform has several bots', async () => {
    const gateway = gatewayStub({ ok: true }, ['telegram:support', 'telegram:sales']);
    const deliver = createCronDeliver({ gateway, speaksFor: NO_BOTS });

    expect(await refusal(deliver(sys({ platform: 'telegram', chatId: 'C9' }), 'a'))).toBe(
      'CRON_TARGET_NOT_ALLOWED',
    );
    expect(gateway.notifyTracked).not.toHaveBeenCalled();
  });

  it('a non-system job with no bound personality is still refused (regression guard)', async () => {
    const gateway = gatewayStub({ ok: true }, ['telegram:support']);
    const deliver = createCronDeliver({ gateway, speaksFor: NO_BOTS });

    for (const source of ['user', undefined] as const) {
      expect(
        await refusal(
          deliver(
            {
              personalityId: 'system',
              ...(source ? { source } : {}),
              origin: { platform: 'telegram', chatId: 'C9' },
            },
            'a',
          ),
        ),
      ).toBe('CRON_TARGET_NOT_ALLOWED');
    }
    expect(gateway.notifyTracked).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Through the real scheduler: the throw is what puts the refusal on the job.
// ---------------------------------------------------------------------------

describe('createCronDeliver under CronScheduler', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = join(
      tmpdir(),
      `ethos-cron-deliver-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    await mkdir(join(testDir, 'scripts'), { recursive: true });
  });

  afterEach(async () => {
    await rm(testDir, { recursive: true, force: true });
  });

  function scheduler(speaksFor: ChannelSpeakers, send: { ok: boolean; error?: string }) {
    const gateway = gatewayStub(send);
    return {
      gateway,
      cron: new CronScheduler({
        cronDir: testDir,
        scriptsDir: join(testDir, 'scripts'),
        tickIntervalMs: 999_999,
        storage: new FsStorage(),
        runJob: async (job) => ({
          jobId: job.id,
          ranAt: new Date().toISOString(),
          output: 'the digest',
          sessionKey: `cron:${job.id}`,
        }),
        deliver: createCronDeliver({ gateway, speaksFor }),
      }),
    };
  }

  it('records the unbound-bot refusal as the job’s lastError', async () => {
    const { cron, gateway } = scheduler(NO_BOTS, { ok: true });
    const job = await cron.createJob({
      name: 'digest',
      schedule: '0 8 * * *',
      prompt: 'summarize',
      personalityId: 'scout',
      missedRunPolicy: 'skip',
      origin: { platform: 'telegram', chatId: 'C9' },
    });

    await cron.runJobNow(job.id);

    expect(gateway.notifyTracked).not.toHaveBeenCalled();
    expect((await cron.getJob(job.id))?.lastError).toContain(
      'no telegram bot is bound to personality "scout"',
    );
  });

  it('records a failed send as the job’s lastError', async () => {
    const { cron } = scheduler(ALL_BOTS, { ok: false, error: 'chat not found' });
    const job = await cron.createJob({
      name: 'digest',
      schedule: '0 8 * * *',
      prompt: 'summarize',
      personalityId: 'scout',
      missedRunPolicy: 'skip',
      origin: { platform: 'telegram', chatId: 'C9' },
    });

    await cron.runJobNow(job.id);

    expect((await cron.getJob(job.id))?.lastError).toContain('did not confirm delivery');
  });
});

// ---------------------------------------------------------------------------
// Drift guard: two copies is what caused this.
// ---------------------------------------------------------------------------

describe('both gateway-role commands use the one factory', () => {
  for (const file of ['gateway.ts', 'boot.ts']) {
    it(`${file} builds its cron deliver with createCronDeliver`, () => {
      const src = file === 'boot.ts' ? readBootSources() : readGatewaySources();
      expect(src).toContain('cronDeliverFn = createCronDeliver({');
      // The hand-rolled copy this replaced.
      expect(src).not.toContain('await gateway.sendTo(job.origin');
    });
  }
});
