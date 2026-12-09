export { DESKTOP_DESCRIPTIONS } from './descriptions';
export { DesktopError, type DesktopErrorCode } from './errors';
export { createScreenGeometry, type Point, type ScreenGeometry } from './geometry';
export {
  buildDesktopRunArgs,
  containerNameFor,
  DockerDesktopHost,
  type DockerDesktopHostOptions,
  type ExecFn,
  type ExecResult,
  type SpawnedProcess,
  type SpawnFn,
} from './host/docker-host';
export { createNdjsonChannel, type NdjsonChannelOptions } from './host/ndjson-channel';
export type {
  DesktopChannel,
  DesktopHandle,
  DesktopHost,
  DesktopOp,
  DesktopStartSpec,
  DesktopVariant,
} from './host/types';
export { createInputLock, type HumanSpan, type InputLock, type LockState } from './input-lock';
export {
  createDesktopSessionManager,
  type DesktopManagerOptions,
  type DesktopSessionManager,
  type SessionInfo,
  type SessionOps,
  type StepRef,
} from './manager';
export {
  DESKTOP_NATIVE_DISABLED_MEMBERS,
  DESKTOP_NATIVE_MAP,
  type DesktopNativeMember,
} from './native-map';
export {
  createDesktopRecorder,
  type DesktopRecorder,
  type DesktopRecorderOptions,
  type DesktopStepRow,
  type DesktopStepStore,
  framePathFor,
  type RecordStepInput,
  recordingHash,
  redactArgs,
} from './recorder';
export {
  createDesktopRiskClassifier,
  type DesktopRiskPredicate,
  type DesktopRiskProbe,
} from './risk';
export {
  capScreenText,
  foldWordsIntoLines,
  type OcrWord,
  SCREEN_TEXT_MAX_CHARS,
  scanScreenText,
  screenTextBlock,
} from './screen-text';
export type { DesktopToolDeps } from './tools/common';
export { createDesktopTools } from './tools/index';
export type {
  DesktopLockListener,
  DesktopLockView,
  DesktopViewRegistry,
  DesktopViewSnapshot,
} from './view-registry';
