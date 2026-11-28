import { oc } from '@orpc/contract';
import {
  DesktopHandbackInputSchema,
  DesktopHandbackOutputSchema,
  DesktopStatusInputSchema,
  DesktopStatusOutputSchema,
  DesktopStepsInputSchema,
  DesktopStepsOutputSchema,
  DesktopStopInputSchema,
  DesktopStopOutputSchema,
  DesktopTakeoverInputSchema,
  DesktopTakeoverOutputSchema,
} from '../schemas';

// ---------------------------------------------------------------------------
// Desktop — live view and take-over of the computer-use desktop
// (plan/phases/08-desktop-computer-use.md Task 6.1). See schema/desktop.ts for
// the shapes and the error table (`DESKTOP_RPC_ERRORS`). `stop` is mutating, so
// CSRF applies. The frames route `GET /desktop/frames/:sessionId/:runSeq/:step.png`
// is a plain HTTP route, not an RPC procedure, and is not part of this contract.
// ---------------------------------------------------------------------------

/** @experimental */
export const desktop = {
  status: oc.input(DesktopStatusInputSchema).output(DesktopStatusOutputSchema),
  takeover: oc.input(DesktopTakeoverInputSchema).output(DesktopTakeoverOutputSchema),
  handback: oc.input(DesktopHandbackInputSchema).output(DesktopHandbackOutputSchema),
  stop: oc.input(DesktopStopInputSchema).output(DesktopStopOutputSchema),
  steps: oc.input(DesktopStepsInputSchema).output(DesktopStepsOutputSchema),
};
