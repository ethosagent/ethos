import { DESKTOP_DEFAULTS } from '@ethosagent/config';
import type { ConfigGetResult } from './get-result';
import { passBool, passBoundedFloat, passBoundedInt, passStr, pickEnum } from './parse';
import type { ConfigUpdateInput } from './update-input';

// `desktop.*` read and write sides of ConfigService (plan 08 §Config surfaces), pulled out of
// `config.service.ts` to keep it under the source-size gate.

/**
 * Resolved, like the loader: bounds are `buildDesktop`'s, so an on-disk value outside them reads
 * as unset and the default is what is reported.
 */
export function readDesktop(p: Record<string, string>): ConfigGetResult['desktop'] {
  return {
    enabled: passBool(p, 'desktop.enabled', DESKTOP_DEFAULTS.enabled),
    native: pickEnum(p['desktop.native'], ['auto', 'off'], DESKTOP_DEFAULTS.native),
    image: passStr(p, 'desktop.image'),
    variant: pickEnum(p['desktop.variant'], ['base', 'office'], DESKTOP_DEFAULTS.variant),
    resolution: {
      width:
        passBoundedInt(p, 'desktop.resolution.width', 640, 1920) ??
        DESKTOP_DEFAULTS.resolution.width,
      height:
        passBoundedInt(p, 'desktop.resolution.height', 480, 1080) ??
        DESKTOP_DEFAULTS.resolution.height,
    },
    network: pickEnum(p['desktop.network'], ['none', 'proxy'], DESKTOP_DEFAULTS.network),
    limits: {
      memoryMb:
        passBoundedInt(p, 'desktop.limits.memoryMb', 256, 262_144) ??
        DESKTOP_DEFAULTS.limits.memoryMb,
      cpus: passBoundedFloat(p, 'desktop.limits.cpus', 0.25, 128) ?? DESKTOP_DEFAULTS.limits.cpus,
      shmMb: passBoundedInt(p, 'desktop.limits.shmMb', 64, 65_536) ?? DESKTOP_DEFAULTS.limits.shmMb,
      pids: passBoundedInt(p, 'desktop.limits.pids', 32, 65_536) ?? DESKTOP_DEFAULTS.limits.pids,
    },
    idleTimeoutMin:
      passBoundedInt(p, 'desktop.idleTimeoutMin', 1, 1440) ?? DESKTOP_DEFAULTS.idleTimeoutMin,
    maxStepsPerRun:
      passBoundedInt(p, 'desktop.maxStepsPerRun', 1, 1000) ?? DESKTOP_DEFAULTS.maxStepsPerRun,
    maxRunMinutes:
      passBoundedInt(p, 'desktop.maxRunMinutes', 1, 1440) ?? DESKTOP_DEFAULTS.maxRunMinutes,
    settle: {
      pollMs:
        passBoundedInt(p, 'desktop.settle.pollMs', 20, 1000) ?? DESKTOP_DEFAULTS.settle.pollMs,
      maxMs:
        passBoundedInt(p, 'desktop.settle.maxMs', 100, 10_000) ?? DESKTOP_DEFAULTS.settle.maxMs,
    },
    context: {
      keepScreenshots:
        passBoundedInt(p, 'desktop.context.keepScreenshots', 1, 50) ??
        DESKTOP_DEFAULTS.context.keepScreenshots,
      ceiling:
        passBoundedInt(p, 'desktop.context.ceiling', 2, 100) ?? DESKTOP_DEFAULTS.context.ceiling,
    },
    takeover: {
      waitMs:
        passBoundedInt(p, 'desktop.takeover.waitMs', 1000, 86_400_000) ??
        DESKTOP_DEFAULTS.takeover.waitMs,
    },
    recording: {
      frames: passBool(p, 'desktop.recording.frames', DESKTOP_DEFAULTS.recording.frames),
      video: passBool(p, 'desktop.recording.video', DESKTOP_DEFAULTS.recording.video),
      retainDays:
        passBoundedInt(p, 'desktop.recording.retainDays', 1, 3650) ??
        DESKTOP_DEFAULTS.recording.retainDays,
    },
  };
}

/** Per-field merge of a `desktop` patch into the passthrough `set` (null clears one key). */
export function setDesktop(
  set: (key: string, v: string | number | boolean | null | undefined) => void,
  d: NonNullable<ConfigUpdateInput['desktop']>,
): void {
  set('desktop.enabled', d.enabled);
  set('desktop.native', d.native);
  set('desktop.image', d.image);
  set('desktop.variant', d.variant);
  set('desktop.resolution.width', d.resolution?.width);
  set('desktop.resolution.height', d.resolution?.height);
  set('desktop.network', d.network);
  set('desktop.limits.memoryMb', d.limits?.memoryMb);
  set('desktop.limits.cpus', d.limits?.cpus);
  set('desktop.limits.shmMb', d.limits?.shmMb);
  set('desktop.limits.pids', d.limits?.pids);
  set('desktop.idleTimeoutMin', d.idleTimeoutMin);
  set('desktop.maxStepsPerRun', d.maxStepsPerRun);
  set('desktop.maxRunMinutes', d.maxRunMinutes);
  set('desktop.settle.pollMs', d.settle?.pollMs);
  set('desktop.settle.maxMs', d.settle?.maxMs);
  set('desktop.context.keepScreenshots', d.context?.keepScreenshots);
  set('desktop.context.ceiling', d.context?.ceiling);
  set('desktop.takeover.waitMs', d.takeover?.waitMs);
  set('desktop.recording.frames', d.recording?.frames);
  set('desktop.recording.video', d.recording?.video);
  set('desktop.recording.retainDays', d.recording?.retainDays);
}
