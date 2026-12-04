// Funnel, install-scan and execution-posture surface of `@ethosagent/wiring`, re-exported by the
// barrel (index.ts) so the barrel stays within its size ceiling.

export {
  FUNNEL_STATE_FILE,
  type FunnelObservability,
  type FunnelState,
  FunnelTracker,
  type FunnelTrackerOptions,
  type FunnelWizardPath,
  type KeylessPath,
  mergeFunnelState,
  readFunnelState,
} from './observability/funnel';
export {
  type InstallScanEvent,
  type InstallScanInput,
  type InstallScanVerdict,
  installScanEvent,
} from './observability/install-scan';
export { resolveExecutionBackendName } from './resolve-execution-backend';
export {
  type BuildExecutionPostureInput,
  buildExecutionPosture,
  type ContainerizedDetection,
  type ContainerizedDetectionInput,
  type ContainerizedSignal,
  constitutionForbidsLocal,
  detectContainerized,
  formatSshTarget,
  hasExecTool,
  isExecTool,
  type ResolveExecutionPostureInput,
  resolveExecutionPosture,
} from './resolve-execution-posture';
