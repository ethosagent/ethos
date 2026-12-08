import { ORPCError } from '@orpc/server';
import { os } from './context';
import { viaOf } from './missions-via';

// Missions namespace (plan missions Task 1.9, 5.5). Owner cookie + CSRF, except nine methods a key
// with `missions:read` / `missions:write` may call (SCOPE_MAP.missions in middleware/dual-auth.ts,
// which answers 403 for a key without the scope). The other methods are COOKIE_ONLY there, and
// every handler repeats the check here (`requireAdminSession`: not the owner's cookie is 403).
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

/**
 * The nine SCOPE_MAP.missions-scoped methods: the owner cookie or a key that passed dual-auth.ts, else
 * 403; the key acts as `web:admin`. Methods that widen a mission, and `redo`, use `requireAdminSession`.
 */
function requireOwnerOrScopedKey(context: unknown): void {
  const method = (context as { _authMethod?: unknown })._authMethod;
  if (method === 'cookie' || method === 'bearer') return;
  throw new ORPCError('FORBIDDEN', {
    status: 403,
    message: 'missions are controlled from the owner session or a scoped key only',
  });
}

export const missionsRouter = {
  list: os.missions.list.handler(({ input, context }) => {
    requireOwnerOrScopedKey(context);
    return context.missions.list(input);
  }),
  get: os.missions.get.handler(({ input, context }) => {
    requireOwnerOrScopedKey(context);
    return context.missions.get(input.id);
  }),
  timeline: os.missions.timeline.handler(({ input, context }) => {
    requireOwnerOrScopedKey(context);
    return context.missions.timeline(input);
  }),
  reports: os.missions.reports.handler(({ input, context }) => {
    requireOwnerOrScopedKey(context);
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
    requireOwnerOrScopedKey(context);
    return context.missions.pause(input.id, input.reason, viaOf(context));
  }),
  resume: os.missions.resume.handler(({ input, context }) => {
    requireOwnerOrScopedKey(context);
    return context.missions.resume(input.id, viaOf(context));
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
    requireOwnerOrScopedKey(context);
    return context.missions.questions(input.id);
  }),
  answerQuestion: os.missions.answerQuestion.handler(({ input, context }) => {
    requireOwnerOrScopedKey(context);
    return context.missions.answerQuestion(input, viaOf(context));
  }),
  undo: os.missions.undo.handler(({ input, context }) => {
    requireOwnerOrScopedKey(context);
    return context.missions.undo(input.actionId, viaOf(context));
  }),
  redo: os.missions.redo.handler(({ input, context }) => {
    requireAdminSession(context);
    return context.missions.redo(input.actionId);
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
