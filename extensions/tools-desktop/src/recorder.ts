import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { detectSecrets, redactString } from '@ethosagent/safety-redact';
import type { Logger, Storage } from '@ethosagent/types';

// ---------------------------------------------------------------------------
// DesktopRecorder (plan 08 D17, Tasks 5.2 and 4.4): rows through a step store,
// PNG frames through Storage.
//
// `DesktopStepStore` is the structural twin of session-sqlite's
// `SqliteDesktopSteps` (extensions/session-sqlite/src/desktop-steps.ts). The two
// extensions never import each other: packages/wiring passes one to the other,
// and `tsc` there checks the match.
// ---------------------------------------------------------------------------

export interface DesktopStepRow {
  sessionId: string;
  runSeq: number;
  step: number;
  /** Epoch milliseconds. */
  ts: number;
  actor: 'agent' | 'human' | 'system';
  tool: string;
  /** Already redacted. */
  argsJson: string;
  effect: string;
  approval: 'none' | 'asked' | 'granted' | 'denied';
  framePath: string | null;
  ocrSha: string | null;
  guarded: boolean;
  note: string | null;
}

export interface DesktopStepStore {
  appendStep(row: DesktopStepRow): Promise<void>;
  listSteps(sessionId: string, runSeq?: number): Promise<DesktopStepRow[]>;
  /** Newest row of the session that has a frame; null when none does. */
  latestFramedStep(sessionId: string): Promise<DesktopStepRow | null>;
  /** Deletes rows older than the epoch-ms cutoff; returns their frame paths. */
  prune(cutoffMs: number): Promise<string[]>;
  /** Highest recorded run sequence of a session; 0 when nothing is recorded. */
  maxRunSeq(sessionId: string): Promise<number>;
}

export interface RecordStepInput {
  sessionId: string;
  runSeq: number;
  step: number;
  actor?: DesktopStepRow['actor'];
  tool: string;
  /** The tool's validated args. The recorder redacts them; callers never pre-redact. */
  args: unknown;
  effect: string;
  approval?: DesktopStepRow['approval'];
  /** PNG bytes. Written only when the recorder was built with `frames: true`. */
  frame?: Uint8Array;
  ocrSha?: string;
  guarded: boolean;
  note?: string;
}

export interface DesktopRecorder {
  appendStep(input: RecordStepInput): Promise<DesktopStepRow>;
  listSteps(sessionId: string, runSeq?: number): Promise<DesktopStepRow[]>;
  /** Newest row of the session that has a frame; null when none does. */
  latestFramedStep(sessionId: string): Promise<DesktopStepRow | null>;
  /** The PNG of a recorded frame, read through Storage; null when it was never written or is pruned. */
  readFrame(sessionId: string, runSeq: number, step: number): Promise<Uint8Array | null>;
  /** Highest recorded run sequence of a session; 0 when nothing is recorded. */
  maxRunSeq(sessionId: string): Promise<number>;
  /** Deletes rows with `ts < cutoffMs` and their frames. Returns the number of rows' frames removed or attempted. */
  prune(cutoffMs: number): Promise<number>;
}

export interface DesktopRecorderOptions {
  store: DesktopStepStore;
  storage: Storage;
  /** Absolute directory that `desktop/recordings/...` hangs under (the Storage root, `dataDir`). */
  rootDir: string;
  /** `desktop.recording.frames`. False keeps rows and drops frames (`framePath` null). */
  frames: boolean;
  logger?: Logger;
  now?: () => number;
}

/** `<sha256(sessionKey)[:16]>`: the same hash the container name uses (docker-host.ts). */
export function recordingHash(sessionKey: string): string {
  return createHash('sha256').update(sessionKey).digest('hex').slice(0, 16);
}

/** Path of a frame relative to the Storage root. The web frames route reads the same path. */
export function framePathFor(sessionKey: string, runSeq: number, step: number): string {
  return `desktop/recordings/${recordingHash(sessionKey)}/${runSeq}/${step}.png`;
}

/**
 * Task 4.4. A `desktop_type` text that `detectSecrets` flags is stored as `[n chars]`; everything
 * else passes through `redactString`. Known limit (README, plan §Known limits): the frame still
 * shows whatever was on screen, so a secret typed into a visible field is in the PNG.
 * Pinned by src/__tests__/recorder.test.ts.
 */
export function redactArgs(tool: string, args: unknown): string {
  let value = args;
  if (tool === 'desktop_type' && typeof args === 'object' && args !== null && 'text' in args) {
    const text = args.text;
    if (typeof text === 'string' && detectSecrets(text).length > 0) {
      value = { ...args, text: `[${text.length} chars]` };
    }
  }
  return redactString(JSON.stringify(value ?? null));
}

export function createDesktopRecorder(opts: DesktopRecorderOptions): DesktopRecorder {
  const now = opts.now ?? Date.now;
  return {
    async appendStep(input) {
      const rel = framePathFor(input.sessionId, input.runSeq, input.step);
      let framePath: string | null = null;
      if (opts.frames && input.frame !== undefined) {
        const abs = join(opts.rootDir, rel);
        try {
          // Never overwrite: a frame already at this path belongs to an earlier step with the same
          // key (a refused duplicate row). Pinned by recorder.test.ts.
          if (!(await opts.storage.exists(abs))) {
            await opts.storage.mkdir(dirname(abs));
            await opts.storage.write(abs, input.frame);
            framePath = rel;
          }
        } catch (err) {
          // The row is still recorded, with a null frame path, so nothing points at a missing PNG.
          opts.logger?.warn('desktop frame write failed', {
            sessionId: input.sessionId,
            step: input.step,
            err,
          });
        }
      }
      const row: DesktopStepRow = {
        sessionId: input.sessionId,
        runSeq: input.runSeq,
        step: input.step,
        ts: now(),
        actor: input.actor ?? 'agent',
        tool: input.tool,
        argsJson: redactArgs(input.tool, input.args),
        effect: input.effect,
        approval: input.approval ?? 'none',
        framePath,
        ocrSha: input.ocrSha ?? null,
        guarded: input.guarded,
        note: input.note ?? null,
      };
      await opts.store.appendStep(row);
      return row;
    },
    listSteps: (sessionId, runSeq) => opts.store.listSteps(sessionId, runSeq),
    latestFramedStep: (sessionId) => opts.store.latestFramedStep(sessionId),
    maxRunSeq: (sessionId) => opts.store.maxRunSeq(sessionId),
    readFrame: (sessionId, runSeq, step) =>
      opts.storage.readBytes(join(opts.rootDir, framePathFor(sessionId, runSeq, step))),
    async prune(cutoffMs) {
      const paths = await opts.store.prune(cutoffMs);
      for (const rel of paths) {
        try {
          await opts.storage.remove(join(opts.rootDir, rel));
        } catch (err) {
          opts.logger?.warn('desktop frame removal failed', { path: rel, err });
        }
      }
      return paths.length;
    },
  };
}
