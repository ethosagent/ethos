// Experience flywheel contracts (plan experience-flywheel A1). Pure types; no runtime code.
import type { Session, StoredMessage } from '@ethosagent/types';

export type OutcomeSource =
  | 'goal_verdict'
  | 'user_feedback'
  | 'correction'
  | 'approval'
  | 'reversal'
  | 'tool_error'
  | 'retry'
  | 'undo'
  | 'rewind'
  | 'eval' // reserved for roadmap #2 / #3; no producer in this plan
  | 'verifier'; // reserved for roadmap #2 / #3; no producer in this plan

export type Polarity = 'success' | 'failure';

export interface OutcomeSignal {
  source: OutcomeSource;
  sessionId: string;
  /** The user message that OPENED the labelled turn; null = session-level (goal verdict). */
  messageId: string | null;
  /**
   * A 'reversal' carries 'success' and sits on the turn BEFORE the reversing message, like every
   * follow-up signal; `applyReversals` picks the corrected turn it neutralises.
   */
  polarity: Polarity;
  /** In [0, 1]. */
  confidence: number;
  /** Redacted, at most 200 characters. */
  evidence: string;
  /** Set on 'correction' only. */
  correctionKey?: string;
  /** ISO timestamp. */
  observedAt: string;
}

export interface OutcomeLabel extends OutcomeSignal {
  id: string;
  sessionKey: string;
  personalityId: string;
  labelledAt: string;
  /** A correction the user later reversed (preflight H6). Set by `applyReversals`, persisted here. */
  reversed: boolean;
}

export type TurnOutcomeKind = 'success' | 'failure' | 'mixed' | 'unclear';
export type SessionOutcome = TurnOutcomeKind | 'recovered';

export interface TurnOutcome {
  messageId: string;
  outcome: TurnOutcomeKind;
  confidence: number;
  labelIds: string[];
}

export interface SessionOutcomeRow {
  sessionId: string;
  personalityId: string;
  outcome: SessionOutcome;
  confidence: number;
  labelCount: number;
  windowEnd: string;
  caseIds: string[];
  reflectedAt: string | null;
  candidateId: string | null;
  updatedAt: string;
}

export interface FeedbackInput {
  sessionId: string;
  messageId: string;
  personalityId: string;
  rating: 'up' | 'down' | 'cleared';
  note?: string;
  surface: 'web' | 'cli' | 'tui';
}

export interface LessonExposure {
  id: string;
  sessionId: string;
  personalityId: string;
  lessonIds: string[];
  exposedAt: string;
}

export interface CounterUpdate {
  exposureId: string;
  personalityId: string;
  lessonIds: string[];
  as: 'success' | 'failure' | 'skipped';
  at: string;
}

export interface LessonStats {
  personalityId: string;
  lessonId: string;
  helpful: number;
  harmful: number;
  exposures: number;
  lastUsedAt: string | null;
  retiredAt: string | null;
  retiredReason: string | null;
}

/** A correction label as the repeat-correction detector reads it (preflight H11: carries evidence). */
export interface CorrectionRecord {
  key: string;
  sessionId: string;
  observedAt: string;
  reversed: boolean;
  evidence: string;
}

/** What a signal source sees: one session's live messages and the window being labelled. */
export interface SignalWindow {
  /** Reserved for the eval/verifier seam (#2/#3); no A4 source reads it. */
  personalityId: string;
  session: Session;
  messages: readonly StoredMessage[];
  /** Reserved for the eval/verifier seam (#2/#3); no A4 source reads it. */
  windowStart: string;
  windowEnd: string;
}

/** The seam roadmap #2 (eval) and #3 (verifier) plug into: register another source in wiring. */
export interface OutcomeSignalSource {
  readonly id: string;
  collect(w: SignalWindow): Promise<OutcomeSignal[]>;
}
