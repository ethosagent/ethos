export { createDesktopEvalRunner, type DesktopEvalRunner, desktopSessionKey } from './environment';
export {
  buildReport,
  type DesktopReport,
  formatReport,
  type GroupReport,
  metricsJsonl,
} from './report';
export { loadDesktopTasks, runDesktopSuite, type SuiteOptions, type TaskLoadError } from './suite';
export {
  DESKTOP_EXEC_ALLOWLIST,
  DESKTOP_LAUNCH_ALLOWLIST,
  type DesktopSetupStep,
  type DesktopTask,
  type DesktopVerifier,
  EVAL_HOME,
  groupOf,
  type ParsedDesktopTask,
  parseDesktopTask,
} from './task';
export type {
  DesktopEvalDeps,
  DesktopEvalPort,
  DesktopTaskResult,
  EvalStepRow,
  TaskMetrics,
  VerifierResult,
} from './types';
