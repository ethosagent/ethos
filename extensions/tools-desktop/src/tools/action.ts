import type { Tool } from '@ethosagent/types';
import { DesktopError } from '../errors';
import type { SessionOps } from '../manager';
import {
  type Args,
  asArgs,
  boolArg,
  DESKTOP_CAPABILITIES,
  type DesktopToolDeps,
  EFFECTS,
  effectArg,
  guarded,
  type PreparedAction,
  runAction,
} from './common';

/** Schema fragments every action tool shares: the honest `effect` and the post-action screenshot flag. */
export const EFFECT_SCHEMA = {
  type: 'string',
  enum: [...EFFECTS],
  description:
    'What this action will do. none and navigate are safe; edit, submit, send, pay, delete, install and irreversible have consequences.',
} as const;

export const SCREENSHOT_SCHEMA = {
  type: 'boolean',
  description: 'Return a screenshot after the action. Default true.',
} as const;

export const POINT_SCHEMA = { type: 'integer', minimum: 0 } as const;

export interface ActionDef {
  name: string;
  description: string;
  /** Properties beyond `effect` and `screenshot`. */
  properties: Record<string, unknown>;
  required: string[];
  /** Parses the args, validates against the screen and returns what to run. Throws `input_invalid`. */
  prepare(args: Args, ops: SessionOps, signal: AbortSignal): PreparedAction;
}

/** Builds one action tool from its definition; the lock, budget, settle, frame and recording are shared. */
export function actionTool(deps: DesktopToolDeps, def: ActionDef): Tool {
  return {
    name: def.name,
    description: def.description,
    toolset: 'desktop',
    maxResultChars: 8_000,
    outputIsUntrusted: true,
    capabilities: DESKTOP_CAPABILITIES,
    isAvailable: () => deps.availability?.().ok ?? true,
    schema: {
      type: 'object',
      required: ['effect', ...def.required],
      properties: { ...def.properties, effect: EFFECT_SCHEMA, screenshot: SCREENSHOT_SCHEMA },
    },
    execute: guarded(deps, async (raw, ctx) => {
      const args = asArgs(raw);
      const effect = effectArg(args);
      const screenshot = boolArg(args, 'screenshot', true);
      return runAction(deps, ctx, {
        tool: def.name,
        effect,
        screenshot,
        riskArgs: args,
        prepare: (ops, signal) => def.prepare(args, ops, signal),
      });
    }),
  };
}

export function inputInvalid(msg: string): never {
  throw new DesktopError('input_invalid', msg);
}
