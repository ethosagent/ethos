// Funnel, install-scan, execution-posture and remedy surface of `@ethosagent/wiring`, re-exported by the
// barrel (index.ts) so the barrel stays within its size ceiling.

// Doctor probes image presence through the wiring barrel: apps depend on wiring, not on execution-docker (plan actionable-failures §7).
export {
  type ImagePresence,
  inspectDockerImage,
  probeDockerInfo,
} from '@ethosagent/execution-docker';
export * from './eval-exports';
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
export {
  describeRemedyFix,
  planRemedyFix,
  REMEDY_FIXERS,
  type RemedyFixerDeps,
  type RemedyFixIO,
  type RemedyFixPlan,
  type RemedyFixResult,
} from './remedy-fixers';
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
export {
  checkDockerSandbox,
  type DiagnoseRuntimeDeps,
  type DockerSandboxReport,
  diagnoseRuntime,
  type PreflightFinding,
  type RuntimeDiagnosis,
  type RuntimeDiagnosisCheck,
  type RuntimeExecutionContext,
  runtimePreflight,
} from './runtime-diagnostics';
