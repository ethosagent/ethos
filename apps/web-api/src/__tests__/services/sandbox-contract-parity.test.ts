// web-contracts cannot import @ethosagent/config (it is published with @ethosagent/types as its
// only workspace dependency), so it mirrors the sandbox bounds and the env-name grammar. This
// pins the mirror to the originals, so the RPC, the web pane and the config parser agree.
import { SANDBOX_BOUNDS, SANDBOX_ENV_NAME, SANDBOX_MAX_COST_USD } from '@ethosagent/config';
import { SandboxBounds, SandboxEnvNameRegex, SandboxMaxCostUsd } from '@ethosagent/web-contracts';
import { describe, expect, it } from 'vitest';

describe('web-contracts sandbox mirrors', () => {
  it('match @ethosagent/config', () => {
    expect(SandboxBounds).toEqual(SANDBOX_BOUNDS);
    expect(SandboxEnvNameRegex.source).toBe(SANDBOX_ENV_NAME.source);
    expect(SandboxMaxCostUsd).toBe(SANDBOX_MAX_COST_USD);
  });
});
