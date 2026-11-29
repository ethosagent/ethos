import { SSH_STRICT_HOST_KEYS } from './constants';
import type { ConfigGetResult } from './get-result';
import { passBoundedInt, passStr, pickEnumOrNull } from './parse';
import type { ConfigUpdateInput } from './update-input';

// `execution.ssh.*` read and write sides of ConfigService, pulled out of `config.service.ts`.

export function readExecutionSsh(p: Record<string, string>): ConfigGetResult['executionSsh'] {
  return {
    // RAW. No defaults anywhere in this block: a defaulted `user` or `port`
    // would render a target string the operator never wrote, and the pane
    // shows that string as the thing it just probed.
    host: passStr(p, 'execution.ssh.host'),
    user: passStr(p, 'execution.ssh.user'),
    port: passBoundedInt(p, 'execution.ssh.port', 1, 65535),
    identityFile: passStr(p, 'execution.ssh.identityFile'),
    knownHostsFile: passStr(p, 'execution.ssh.knownHostsFile'),
    strictHostKeys: pickEnumOrNull(p['execution.ssh.strictHostKeys'], SSH_STRICT_HOST_KEYS),
    remoteWorkdir: passStr(p, 'execution.ssh.remoteWorkdir'),
  };
}

export function setExecutionSsh(
  set: (key: string, v: string | number | boolean | null | undefined) => void,
  ssh: NonNullable<ConfigUpdateInput['executionSsh']>,
): void {
  set('execution.ssh.host', ssh.host);
  set('execution.ssh.user', ssh.user);
  set('execution.ssh.port', ssh.port);
  set('execution.ssh.identityFile', ssh.identityFile);
  set('execution.ssh.knownHostsFile', ssh.knownHostsFile);
  set('execution.ssh.strictHostKeys', ssh.strictHostKeys);
  set('execution.ssh.remoteWorkdir', ssh.remoteWorkdir);
}
