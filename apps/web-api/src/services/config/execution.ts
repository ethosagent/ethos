import { SSH_STRICT_HOST_KEYS } from './constants';
import type { ConfigGetResult } from './get-result';
import { passBoundedInt, passPositiveNum, passStr, pickEnumOrNull } from './parse';
import { readTrustList, setTrustList } from './trust-list';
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

/** `execution.docker.*`: container caps; `cpu` defaults to 2 and `diskMb` null = no quota. */
export function readExecutionDocker(p: Record<string, string>): ConfigGetResult['executionDocker'] {
  return {
    cpu: passPositiveNum(p, 'execution.docker.cpu') ?? 2,
    diskMb: passBoundedInt(p, 'execution.docker.diskMb', 1),
  };
}

export function setExecutionDocker(
  set: (key: string, v: string | number | boolean | null | undefined) => void,
  docker: NonNullable<ConfigUpdateInput['executionDocker']>,
): void {
  set('execution.docker.cpu', docker.cpu);
  set('execution.docker.diskMb', docker.diskMb);
}

/** `execution.trustedExecutionPlugins` (./trust-list.ts, the rule both trust lists share). */
export function readExecutionTrust(p: Record<string, string>): ConfigGetResult['executionTrust'] {
  return { trustedExecutionPlugins: readTrustList(p, 'execution.trustedExecutionPlugins') };
}

export function setExecutionTrust(
  setList: (key: string, v: string[] | null | undefined, sep?: string) => void,
  trust: NonNullable<ConfigUpdateInput['executionTrust']>,
): void {
  setTrustList(setList, 'execution.trustedExecutionPlugins', trust.trustedExecutionPlugins);
}
