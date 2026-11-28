import { EthosError, type EthosErrorCode } from '@ethosagent/types';

/**
 * Codes shared by desktopd replies (daemon/PROTOCOL.md), the host channel and
 * the session manager. Tools map `desktopCode` to model-visible tool failures.
 */
export type DesktopErrorCode =
  | 'input_invalid'
  | 'unknown_op'
  | 'forbidden'
  | 'not_found'
  | 'too_large'
  | 'timeout'
  | 'aborted'
  | 'channel_closed'
  | 'exec_failed'
  | 'eval_disabled'
  | 'lock_held'
  | 'not_available'
  | 'invalid_image'
  | 'host_failed';

function surfaceCode(code: DesktopErrorCode): EthosErrorCode {
  if (code === 'input_invalid' || code === 'invalid_image') return 'INVALID_INPUT';
  if (code === 'lock_held' || code === 'not_available' || code === 'forbidden') {
    return 'TOOL_REJECTED';
  }
  return 'TOOL_EXECUTION_FAILED';
}

export class DesktopError extends EthosError {
  readonly desktopCode: DesktopErrorCode;

  constructor(desktopCode: DesktopErrorCode, cause: string, action?: string) {
    super({
      code: surfaceCode(desktopCode),
      cause,
      action: action ?? 'Re-read the screen and retry; if it repeats, stop the desktop session.',
      details: { desktopCode },
    });
    this.name = 'DesktopError';
    this.desktopCode = desktopCode;
  }
}
