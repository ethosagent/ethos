// The ssh backend answers `isRemote`: the terminal and code tools read it to keep the host
// `ctx.workingDir` off the remote (D8), so dropping it would send a host path over ssh.
import type { Logger, SecretsResolver } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { SshExecutionBackend } from '../index';

describe('SshExecutionBackend.isRemote', () => {
  it('is remote for every workspace key', () => {
    const be = new SshExecutionBackend({
      config: { ssh: { host: 'build-01' } },
      secrets: {} as SecretsResolver,
      logger: {} as Logger,
    } as never);
    expect(be.isRemote()).toBe(true);
  });
});
