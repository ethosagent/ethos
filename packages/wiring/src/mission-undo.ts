// What a refused undo says, in one place for every surface (plan missions Task 3.4): the CLI, the
// web (`missions.undo`, 409 `CONFLICT` with `reason`) and the chat tap read it, so the three never
// word or classify a refusal differently. The codes are `MissionActionLedger.undo`'s; the one
// undo path is `MissionsRuntime.undoAction`. Pinned by `__tests__/mission-level.test.ts`, "undoRefusal".

export interface UndoRefusal {
  /** Stable reason on the wire (`irreversible`, `already_undone`, ...). */
  reason: string;
  /** A plain sentence for the owner. */
  message: string;
  /** `forbidden` and `not_found` are not conflicts; everything else is a 409 on the web. */
  kind: 'conflict' | 'forbidden' | 'not_found';
}

export function undoRefusal(code: string): UndoRefusal {
  switch (code) {
    case 'not_reversible':
    case 'no_undo_port':
      return {
        reason: 'irreversible',
        message: 'That action cannot be undone: nothing was recorded that could reverse it.',
        kind: 'conflict',
      };
    case 'already_undone':
      return {
        reason: 'already_undone',
        message: 'That action was already undone.',
        kind: 'conflict',
      };
    case 'not_found':
      return { reason: 'not_found', message: 'That action does not exist.', kind: 'not_found' };
    case 'owner_required':
      return {
        reason: 'owner_required',
        message: 'Only the owner can undo an action.',
        kind: 'forbidden',
      };
    case 'not_done':
      return {
        reason: 'not_done',
        message: 'That action did not finish, so there is nothing to undo.',
        kind: 'conflict',
      };
    case 'undo_failed':
      return {
        reason: 'undo_failed',
        message: 'The undo ran and failed. Check the outside service by hand.',
        kind: 'conflict',
      };
    case 'undo_in_flight':
    case 'undo_unresolved':
    case 'undo_already_attempted':
      return {
        reason: code,
        message: 'An undo of that action is already running or needs a look. Try again shortly.',
        kind: 'conflict',
      };
    default:
      return {
        reason: code.startsWith('guard:') ? 'guard_refused' : code,
        message: `The undo was refused (${code.replaceAll('_', ' ')}). Nothing was changed.`,
        kind: 'conflict',
      };
  }
}
