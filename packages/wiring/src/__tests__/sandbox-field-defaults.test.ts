// The Settings defaults in `SANDBOX_PROVIDER_FIELDS` (packages/config/src/builders/sandbox.ts) are
// display text: each must equal what the adapter really uses when the key is unset, so the pane
// never shows a default the provider does not apply. Pins each against the adapter's constant.
import { SANDBOX_PROVIDER_FIELDS } from '@ethosagent/config';
import {
  AGENTCORE_DEFAULT_INTERPRETER,
  AGENTCORE_DEFAULT_NETWORK_MODE,
} from '@ethosagent/execution-agentcore';
import { DAYTONA_DEFAULT_HIBERNATE, DAYTONA_REGIONS } from '@ethosagent/execution-daytona';
import { FLY_DEFAULT_IMAGE, FLY_DEFAULT_VOLUME_GB } from '@ethosagent/execution-fly-machines';
import { MODAL_DEFAULT_APP, MODAL_DEFAULT_SNAPSHOT_TTL_MS } from '@ethosagent/execution-modal';
import { VERCEL_DEFAULT_PLAN, VERCEL_PLAN_MAX_MS } from '@ethosagent/execution-vercel';
import { describe, expect, it } from 'vitest';

const field = (provider: string, key: string) => SANDBOX_PROVIDER_FIELDS[provider]?.[key];

describe('SANDBOX_PROVIDER_FIELDS defaults equal the adapters', () => {
  it('fly-machines: image and volume size', () => {
    expect(field('fly-machines', 'image')?.default).toBe(FLY_DEFAULT_IMAGE);
    expect(field('fly-machines', 'volumeSizeGb')?.default).toBe(String(FLY_DEFAULT_VOLUME_GB));
  });

  it('modal: app and snapshot ttl', () => {
    expect(field('modal', 'app')?.default).toBe(MODAL_DEFAULT_APP);
    expect(field('modal', 'snapshotTtlHours')?.default).toBe(
      String(MODAL_DEFAULT_SNAPSHOT_TTL_MS / 3_600_000),
    );
  });

  it('agentcore: interpreter and network mode', () => {
    expect(field('agentcore', 'codeInterpreterId')?.default).toBe(AGENTCORE_DEFAULT_INTERPRETER);
    expect(field('agentcore', 'networkMode')?.default).toBe(AGENTCORE_DEFAULT_NETWORK_MODE);
  });

  it('daytona: regions and hibernate', () => {
    expect(field('daytona', 'target')?.options).toEqual([...DAYTONA_REGIONS]);
    expect(field('daytona', 'hibernate')?.default).toBe(DAYTONA_DEFAULT_HIBERNATE);
  });

  it('vercel: plan', () => {
    expect(field('vercel', 'plan')?.default).toBe(VERCEL_DEFAULT_PLAN);
    expect(field('vercel', 'plan')?.options).toEqual(Object.keys(VERCEL_PLAN_MAX_MS));
  });
});
