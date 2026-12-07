import { ORPCError } from '@orpc/server';
import { os } from './context';

// Missions namespace (plan missions Task 1.9). Owner cookie + CSRF only: `missions` is not a
// SCOPE_MAP namespace, so a bearer API key gets 403 from middleware/dual-auth.ts, and every
// handler repeats the check here (a session that is not the owner's cookie is 403 FORBIDDEN).
// The actor of every write is the service's constant `web:admin`; the body never names one.
// All logic lives in MissionsService. Pinned by __tests__/routes/missions-rpc.test.ts.

/**
 * Fails closed: only a request the cookie middleware marked `_authMethod === 'cookie'` passes
 * (as `features/chat/rpc/send.ts` reads it); absent, `bearer` or anything else is 403.
 */
function requireAdminSession(context: unknown): void {
  const method = (context as { _authMethod?: unknown })._authMethod;
  if (method === 'cookie') return;
  throw new ORPCError('FORBIDDEN', {
    status: 403,
    message: 'missions are controlled from the owner session only',
  });
}

export const missionsRouter = {
  list: os.missions.list.handler(({ input, context }) => {
    requireAdminSession(context);
    return context.missions.list(input);
  }),
  get: os.missions.get.handler(({ input, context }) => {
    requireAdminSession(context);
    return context.missions.get(input.id);
  }),
  timeline: os.missions.timeline.handler(({ input, context }) => {
    requireAdminSession(context);
    return context.missions.timeline(input);
  }),
  reports: os.missions.reports.handler(({ input, context }) => {
    requireAdminSession(context);
    return context.missions.reports(input);
  }),
  ideaDecide: os.missions.ideaDecide.handler(({ input, context }) => {
    requireAdminSession(context);
    return context.missions.ideaDecide(input);
  }),
  activate: os.missions.activate.handler(({ input, context }) => {
    requireAdminSession(context);
    return context.missions.activate(input.id, input.expectedCharterSha256);
  }),
  pause: os.missions.pause.handler(({ input, context }) => {
    requireAdminSession(context);
    return context.missions.pause(input.id, input.reason);
  }),
  resume: os.missions.resume.handler(({ input, context }) => {
    requireAdminSession(context);
    return context.missions.resume(input.id);
  }),
  stop: os.missions.stop.handler(({ input, context }) => {
    requireAdminSession(context);
    return context.missions.stop(input.id, input.reason);
  }),
  charterSave: os.missions.charterSave.handler(({ input, context }) => {
    requireAdminSession(context);
    return context.missions.charterSave(input);
  }),
  settings: os.missions.settings.handler(({ context }) => {
    requireAdminSession(context);
    return context.missions.settings();
  }),
  settingsSave: os.missions.settingsSave.handler(({ input, context }) => {
    requireAdminSession(context);
    return context.missions.settingsSave(input.settings, input.expectedSha256);
  }),
  preflight: os.missions.preflight.handler(({ input, context }) => {
    requireAdminSession(context);
    return context.missions.preflight(input.charterYaml);
  }),
  questions: os.missions.questions.handler(({ input, context }) => {
    requireAdminSession(context);
    return context.missions.questions(input.id);
  }),
  answerQuestion: os.missions.answerQuestion.handler(({ input, context }) => {
    requireAdminSession(context);
    return context.missions.answerQuestion(input);
  }),
  undo: os.missions.undo.handler(({ input, context }) => {
    requireAdminSession(context);
    return context.missions.undo(input.actionId);
  }),
  promote: os.missions.promote.handler(({ input, context }) => {
    requireAdminSession(context);
    return context.missions.moveLevel(input.id, 'promote');
  }),
  demote: os.missions.demote.handler(({ input, context }) => {
    requireAdminSession(context);
    return context.missions.moveLevel(input.id, 'demote');
  }),
  resumeClass: os.missions.resumeClass.handler(({ input, context }) => {
    requireAdminSession(context);
    return context.missions.resumeClass(input.id, input.class);
  }),
};
