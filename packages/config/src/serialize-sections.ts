import { sandboxProxyLines } from './builders/sandbox-proxy';
import type { EthosConfig } from './config-types';

/** `world.*` lines for config.yaml. */
export function worldLines(w: EthosConfig['world']): string[] {
  const lines: string[] = [];
  if (!w) return lines;
  if (w.enabled !== undefined) lines.push(`world.enabled: ${w.enabled}`);
  if (w.contextMaxChars !== undefined) lines.push(`world.contextMaxChars: ${w.contextMaxChars}`);
  if (w.contextHops !== undefined) lines.push(`world.contextHops: ${w.contextHops}`);
  if (w.extraction !== undefined) lines.push(`world.extraction: ${w.extraction}`);
  if (w.proposals?.cap !== undefined) lines.push(`world.proposals.cap: ${w.proposals.cap}`);
  if (w.proposals?.ttlDays !== undefined)
    lines.push(`world.proposals.ttlDays: ${w.proposals.ttlDays}`);
  return lines;
}

/** `shareLinks.*` lines for config.yaml. */
export function shareLinksLines(sl: EthosConfig['shareLinks']): string[] {
  const lines: string[] = [];
  if (!sl) return lines;
  if (sl.enabled !== undefined) lines.push(`shareLinks.enabled: ${sl.enabled}`);
  if (sl.excludePersonalities && sl.excludePersonalities.length > 0)
    lines.push(`shareLinks.excludePersonalities: ${sl.excludePersonalities.join(',')}`);
  return lines;
}

/** `idleWatcher.*` lines for config.yaml (moved verbatim out of serialize.ts, size ratchet). */
export function idleWatcherLines(iw: EthosConfig['idleWatcher']): string[] {
  const lines: string[] = [];
  if (!iw) return lines;
  if (iw.enabled !== undefined) lines.push(`idleWatcher.enabled: ${iw.enabled}`);
  if (iw.idleThresholdMs !== undefined)
    lines.push(`idleWatcher.idleThresholdMs: ${iw.idleThresholdMs}`);
  if (iw.startupCooldownMs !== undefined)
    lines.push(`idleWatcher.startupCooldownMs: ${iw.startupCooldownMs}`);
  if (iw.checkIntervalMs !== undefined)
    lines.push(`idleWatcher.checkIntervalMs: ${iw.checkIntervalMs}`);
  if (iw.wakePathConfirmed !== undefined)
    lines.push(`idleWatcher.wakePathConfirmed: ${iw.wakePathConfirmed}`);
  return lines;
}

/** `desktop.*` lines for config.yaml, in the order of plan 08 §Config surfaces. */
export function desktopLines(d: EthosConfig['desktop']): string[] {
  const lines: string[] = [];
  if (!d) return lines;
  const put = (key: string, value: string | number | boolean | undefined) => {
    if (value !== undefined) lines.push(`desktop.${key}: ${value}`);
  };
  put('enabled', d.enabled);
  put('native', d.native);
  put('image', d.image);
  put('variant', d.variant);
  put('resolution.width', d.resolution?.width);
  put('resolution.height', d.resolution?.height);
  put('network', d.network);
  put('limits.memoryMb', d.limits?.memoryMb);
  put('limits.cpus', d.limits?.cpus);
  put('limits.shmMb', d.limits?.shmMb);
  put('limits.pids', d.limits?.pids);
  put('idleTimeoutMin', d.idleTimeoutMin);
  put('maxStepsPerRun', d.maxStepsPerRun);
  put('maxRunMinutes', d.maxRunMinutes);
  put('settle.pollMs', d.settle?.pollMs);
  put('settle.maxMs', d.settle?.maxMs);
  put('context.keepScreenshots', d.context?.keepScreenshots);
  put('context.ceiling', d.context?.ceiling);
  put('takeover.waitMs', d.takeover?.waitMs);
  put('recording.frames', d.recording?.frames);
  put('recording.video', d.recording?.video);
  put('recording.retainDays', d.recording?.retainDays);
  return lines;
}

/** `execution.docker.*`, `execution.ssh.*`, the two flags and the backend trust list, moved verbatim out of serialize.ts (size ratchet). */
export function executionLines(execution: EthosConfig['execution']): string[] {
  const lines: string[] = [];
  if (execution?.allowLocalFallback === true) lines.push('execution.allowLocalFallback: true');
  if (execution?.containerized === true) lines.push('execution.containerized: true');
  const trustedBackends = execution?.trustedExecutionPlugins ?? [];
  if (trustedBackends.length > 0) {
    lines.push(`execution.trustedExecutionPlugins: ${trustedBackends.join(',')}`);
  }
  if (execution?.docker) {
    const d = execution.docker;
    if (d.cpu !== undefined) lines.push(`execution.docker.cpu: ${d.cpu}`);
    if (d.diskMb !== undefined) lines.push(`execution.docker.diskMb: ${d.diskMb}`);
    if (d.image) lines.push(`execution.docker.image: ${d.image}`);
  }
  if (execution?.ssh) {
    const ssh = execution.ssh;
    lines.push(`execution.ssh.host: ${ssh.host}`);
    if (ssh.user) lines.push(`execution.ssh.user: ${ssh.user}`);
    if (ssh.port !== undefined) lines.push(`execution.ssh.port: ${ssh.port}`);
    if (ssh.identityFile) lines.push(`execution.ssh.identityFile: ${ssh.identityFile}`);
    if (ssh.knownHostsFile) lines.push(`execution.ssh.knownHostsFile: ${ssh.knownHostsFile}`);
    if (ssh.strictHostKeys) lines.push(`execution.ssh.strictHostKeys: ${ssh.strictHostKeys}`);
    if (ssh.remoteWorkdir) lines.push(`execution.ssh.remoteWorkdir: ${ssh.remoteWorkdir}`);
  }
  return lines;
}

/**
 * `execution.remote` and `execution.sandbox.*` lines for config.yaml. Env values and provider
 * credentials reaching here are `${secrets:...}` references: `writeConfig` externalized them.
 */
export function sandboxLines(c: EthosConfig['executionSandbox']): string[] {
  const lines: string[] = [];
  if (!c) return lines;
  const put = (key: string, value: string | number | undefined) => {
    if (value !== undefined) lines.push(`execution.${key}: ${value}`);
  };
  put('remote', c.remote);
  put('sandbox.provider', c.provider);
  for (const [id, provider] of Object.entries(c.for ?? {})) put(`sandbox.for.${id}`, provider);
  put('sandbox.idleMinutes', c.idleMinutes);
  put('sandbox.backstopExtraMinutes', c.backstopExtraMinutes);
  put('sandbox.retainHours', c.retainHours);
  put('sandbox.snapshotTtlHours', c.snapshotTtlHours);
  put('sandbox.maxCostUsd', c.maxCostUsd);
  put('sandbox.activity.bufferLines', c.activity?.bufferLines);
  if (c.egress?.allow && c.egress.allow.length > 0) {
    put('sandbox.egress.allow', c.egress.allow.join(','));
  }
  put('sandbox.region', c.region);
  put('sandbox.template', c.template);
  put('sandbox.cpu', c.cpu);
  put('sandbox.memoryMb', c.memoryMb);
  for (const [name, value] of Object.entries(c.env ?? {})) put(`sandbox.env.${name}`, value);
  lines.push(...sandboxProxyLines(c.proxy));
  for (const [name, fields] of Object.entries(c.providers ?? {})) {
    for (const [field, value] of Object.entries(fields))
      put(`sandbox.providers.${name}.${field}`, value);
  }
  if (c.workloads && c.workloads.length > 0) put('sandbox.workloads', c.workloads.join(','));
  if (c.trustedPlugins && c.trustedPlugins.length > 0) {
    put('sandbox.trustedPlugins', c.trustedPlugins.join(','));
  }
  if (c.probe !== undefined) put('sandbox.probe', `${c.probe}`);
  const git = c.seed?.git;
  put('sandbox.seed.git.url', git?.url);
  put('sandbox.seed.git.ref', git?.ref);
  put('sandbox.seed.git.depth', git?.depth);
  put('sandbox.seed.git.tokenSecret', git?.tokenSecret);
  if (c.seed?.reuseSnapshot !== undefined)
    put('sandbox.seed.reuseSnapshot', `${c.seed.reuseSnapshot}`);
  return lines;
}
