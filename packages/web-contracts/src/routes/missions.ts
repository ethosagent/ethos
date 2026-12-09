import { oc } from '@orpc/contract';
import {
  MissionsActivateInputSchema,
  MissionsAnswerQuestionInputSchema,
  MissionsAnswerQuestionOutputSchema,
  MissionsCharterSaveInputSchema,
  MissionsCharterSaveOutputSchema,
  MissionsGetInputSchema,
  MissionsGetOutputSchema,
  MissionsIdeaDecideInputSchema,
  MissionsIdeaDecideOutputSchema,
  MissionsLevelInputSchema,
  MissionsLevelOutputSchema,
  MissionsListInputSchema,
  MissionsListOutputSchema,
  MissionsLiveInputSchema,
  MissionsLiveOutputSchema,
  MissionsPauseInputSchema,
  MissionsPreflightInputSchema,
  MissionsPreflightOutputSchema,
  MissionsQuestionsInputSchema,
  MissionsQuestionsOutputSchema,
  MissionsRedoInputSchema,
  MissionsRedoOutputSchema,
  MissionsReportsInputSchema,
  MissionsReportsOutputSchema,
  MissionsResumeClassInputSchema,
  MissionsResumeClassOutputSchema,
  MissionsResumeInputSchema,
  MissionsSettingsOutputSchema,
  MissionsSettingsSaveInputSchema,
  MissionsSettingsSaveOutputSchema,
  MissionsStateChangeOutputSchema,
  MissionsStopInputSchema,
  MissionsTimelineInputSchema,
  MissionsTimelineOutputSchema,
  MissionsUndoInputSchema,
  MissionsUndoOutputSchema,
} from '../schemas';

// ---------------------------------------------------------------------------
// Missions (plan missions Task 1.9; 5.5 adds the `missions:read`/`missions:write` scopes for nine
// methods, the rest stay cookie-only in SCOPE_MAP). Before 5.5: `missions` was not in SCOPE_MAP, so a
// bearer API key gets 403 (middleware/dual-auth.ts), and every handler also refuses a session that
// is not the owner's (apps/web-api/src/rpc/missions.ts). Pinned by
// apps/web-api/src/__tests__/routes/missions-rpc.test.ts.
// ---------------------------------------------------------------------------

/** @experimental */
export const missions = {
  list: oc.input(MissionsListInputSchema).output(MissionsListOutputSchema),
  get: oc.input(MissionsGetInputSchema).output(MissionsGetOutputSchema),
  timeline: oc.input(MissionsTimelineInputSchema).output(MissionsTimelineOutputSchema),
  /** The live view (plan B2): now line, item phases, mission feed. `/sse/missions/:id/live` streams it. */
  live: oc.input(MissionsLiveInputSchema).output(MissionsLiveOutputSchema),
  activate: oc.input(MissionsActivateInputSchema).output(MissionsStateChangeOutputSchema),
  pause: oc.input(MissionsPauseInputSchema).output(MissionsStateChangeOutputSchema),
  resume: oc.input(MissionsResumeInputSchema).output(MissionsStateChangeOutputSchema),
  ideaDecide: oc.input(MissionsIdeaDecideInputSchema).output(MissionsIdeaDecideOutputSchema),
  reports: oc.input(MissionsReportsInputSchema).output(MissionsReportsOutputSchema),
  stop: oc.input(MissionsStopInputSchema).output(MissionsStateChangeOutputSchema),
  charterSave: oc.input(MissionsCharterSaveInputSchema).output(MissionsCharterSaveOutputSchema),
  settings: oc.output(MissionsSettingsOutputSchema),
  settingsSave: oc.input(MissionsSettingsSaveInputSchema).output(MissionsSettingsSaveOutputSchema),
  preflight: oc.input(MissionsPreflightInputSchema).output(MissionsPreflightOutputSchema),
  questions: oc.input(MissionsQuestionsInputSchema).output(MissionsQuestionsOutputSchema),
  answerQuestion: oc
    .input(MissionsAnswerQuestionInputSchema)
    .output(MissionsAnswerQuestionOutputSchema),
  undo: oc.input(MissionsUndoInputSchema).output(MissionsUndoOutputSchema),
  redo: oc.input(MissionsRedoInputSchema).output(MissionsRedoOutputSchema),
  promote: oc.input(MissionsLevelInputSchema).output(MissionsLevelOutputSchema),
  demote: oc.input(MissionsLevelInputSchema).output(MissionsLevelOutputSchema),
  resumeClass: oc.input(MissionsResumeClassInputSchema).output(MissionsResumeClassOutputSchema),
};
