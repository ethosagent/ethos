export {
  applyReversals,
  CLEAR_OUTCOME_MIN_CONFIDENCE,
  CONFLICT_FLOOR,
  labelSession,
  labelTurns,
} from './labeller';
export type { MinedTurn } from './miner';
export { MINABLE_OUTCOMES, minedCaseTurns } from './miner';
export { jaccardSets, tokenJaccard, tokenSet } from './similarity';
export type { FeedbackRead, FeedbackReadRow, GoalVerdictRead, UndoRead } from './sources';
export { feedbackSource, goalVerdictSource, transcriptSource, undoSource } from './sources';
export {
  EXPERIENCE_DB_RELATIVE,
  experienceDbPath,
  labelId,
  SQLiteExperienceStore,
} from './store';
export type { TextSignalMatch, TextSignals } from './text-signals';
export {
  APPROVAL_CONFIDENCE,
  CORRECTION_CONFIDENCE,
  correctionKey,
  detectAll,
  detectApproval,
  detectCorrection,
  detectReversal,
  EVIDENCE_MAX,
  evidenceOf,
  REVERSAL_CONFIDENCE,
} from './text-signals';
export type {
  CorrectionRecord,
  CounterUpdate,
  FeedbackInput,
  LessonExposure,
  LessonStats,
  OutcomeLabel,
  OutcomeSignal,
  OutcomeSignalSource,
  OutcomeSource,
  Polarity,
  SessionOutcome,
  SessionOutcomeRow,
  SignalWindow,
  TurnOutcome,
  TurnOutcomeKind,
} from './types';
