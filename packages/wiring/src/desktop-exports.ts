// The desktop container host, its container-name rule, the frame-pruning recorder and the step
// table, for `ethos desktop ls | stop | prune | replay` (plan 08 Task 5.3): the CLI reaches the same
// host, recorder and table the manager uses without importing the extensions (ARCHITECTURE.md Law 5,
// archcheck l5-apps-through-wiring).
export { SqliteDesktopSteps } from '@ethosagent/session-sqlite';
export { containerNameFor, createDesktopRecorder } from '@ethosagent/tools-desktop';
export { createDockerDesktopHost } from './desktop-docker-process';

// Desktop eval rig (plan 08 Task 8.2): `ethos eval desktop` composes through here (apps may not import
// extensions); the suite helpers are re-exported for the same reason.
export {
  buildReport,
  createDesktopEvalRig,
  type DesktopEvalRig,
  type DesktopEvalRigDeps,
  type DesktopEvalRunner,
  type DesktopReport,
  type DesktopTask,
  type DesktopTaskResult,
  formatReport,
  loadDesktopTasks,
  metricsJsonl,
  runDesktopSuite,
} from './eval-desktop';
