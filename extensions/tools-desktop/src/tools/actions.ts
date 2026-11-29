import type { Tool } from '@ethosagent/types';
import { parseKeyCombo } from '../daemon/keysym';
import { DESKTOP_DESCRIPTIONS } from '../descriptions';
import { DesktopError } from '../errors';
import { actionTool, inputInvalid, POINT_SCHEMA } from './action';
import {
  type Args,
  type DesktopToolDeps,
  enumArg,
  intArg,
  numArg,
  objArg,
  pointArgs,
  SETTLE_MAX_MS,
  settleRequest,
  strArg,
} from './common';

const BUTTONS = ['left', 'middle', 'right'] as const;
const MODIFIERS = ['ctrl', 'alt', 'shift', 'super'] as const;
const DIRECTIONS = ['up', 'down', 'left', 'right'] as const;

function modifiersArg(a: Args): string[] {
  const v = a.modifiers;
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > 4) return inputInvalid('modifiers must be a list of up to 4');
  return v.map((m) => {
    const hit = MODIFIERS.find((x) => x === m);
    return hit ?? inputInvalid(`modifiers entries must be one of ${MODIFIERS.join(', ')}`);
  });
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new DesktopError('aborted', 'desktop_wait aborted'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function createActionTools(deps: DesktopToolDeps): Tool[] {
  return [
    actionTool(deps, {
      name: 'desktop_click',
      description: DESKTOP_DESCRIPTIONS.desktop_click,
      required: ['x', 'y'],
      properties: {
        x: POINT_SCHEMA,
        y: POINT_SCHEMA,
        button: { type: 'string', enum: [...BUTTONS], description: 'Default left.' },
        clicks: { type: 'integer', minimum: 1, maximum: 3, description: 'Default 1.' },
        modifiers: {
          type: 'array',
          items: { type: 'string', enum: [...MODIFIERS] },
          description: 'Keys held during the click.',
        },
      },
      prepare(a, ops, signal) {
        const p = pointArgs(a, ops);
        const button = enumArg(a, 'button', BUTTONS, 'left');
        const count = intArg(a, 'clicks', 1, 3, 1);
        const modifiers = modifiersArg(a);
        return {
          recordArgs: { x: a.x, y: a.y, button, clicks: count, modifiers },
          act: async () => {
            await ops.request(
              {
                op: 'pointer',
                action: 'click',
                x: p.x,
                y: p.y,
                button,
                count,
                ...(modifiers.length > 0 ? { modifiers } : {}),
              },
              signal,
            );
          },
        };
      },
    }),
    actionTool(deps, {
      name: 'desktop_move',
      description: DESKTOP_DESCRIPTIONS.desktop_move,
      required: ['x', 'y'],
      properties: { x: POINT_SCHEMA, y: POINT_SCHEMA },
      prepare(a, ops, signal) {
        const p = pointArgs(a, ops);
        return {
          recordArgs: { x: a.x, y: a.y },
          act: async () => {
            await ops.request({ op: 'pointer', action: 'move', x: p.x, y: p.y }, signal);
          },
        };
      },
    }),
    actionTool(deps, {
      name: 'desktop_drag',
      description: DESKTOP_DESCRIPTIONS.desktop_drag,
      required: ['from', 'to'],
      properties: {
        from: {
          type: 'object',
          required: ['x', 'y'],
          properties: { x: POINT_SCHEMA, y: POINT_SCHEMA },
        },
        to: {
          type: 'object',
          required: ['x', 'y'],
          properties: { x: POINT_SCHEMA, y: POINT_SCHEMA },
        },
      },
      prepare(a, ops, signal) {
        const from = objArg(a, 'from');
        const to = objArg(a, 'to');
        const f = pointArgs(from, ops);
        const t = pointArgs(to, ops);
        return {
          recordArgs: { from: { x: from.x, y: from.y }, to: { x: to.x, y: to.y } },
          act: async () => {
            await ops.request({ op: 'drag', from: f, to: t }, signal);
          },
        };
      },
    }),
    actionTool(deps, {
      name: 'desktop_scroll',
      description: DESKTOP_DESCRIPTIONS.desktop_scroll,
      required: ['x', 'y', 'direction', 'amount'],
      properties: {
        x: POINT_SCHEMA,
        y: POINT_SCHEMA,
        direction: { type: 'string', enum: [...DIRECTIONS] },
        amount: { type: 'integer', minimum: 1, maximum: 15 },
      },
      prepare(a, ops, signal) {
        const p = pointArgs(a, ops);
        const direction = enumArg(a, 'direction', DIRECTIONS);
        const amount = intArg(a, 'amount', 1, 15);
        const dy = direction === 'down' ? amount : direction === 'up' ? -amount : 0;
        const dx = direction === 'right' ? amount : direction === 'left' ? -amount : 0;
        return {
          recordArgs: { x: a.x, y: a.y, direction, amount },
          act: async () => {
            await ops.request({ op: 'scroll', x: p.x, y: p.y, dx, dy }, signal);
          },
        };
      },
    }),
    actionTool(deps, {
      name: 'desktop_type',
      description: DESKTOP_DESCRIPTIONS.desktop_type,
      required: ['text'],
      properties: {
        text: { type: 'string', minLength: 1, maxLength: 2000 },
        x: POINT_SCHEMA,
        y: POINT_SCHEMA,
      },
      prepare(a, ops, signal) {
        const text = strArg(a, 'text', 1, 2000);
        if (text.includes('\0')) inputInvalid('text must not contain NUL');
        if ((a.x === undefined) !== (a.y === undefined))
          inputInvalid('give both x and y, or neither');
        const at = a.x !== undefined ? pointArgs(a, ops) : undefined;
        return {
          recordArgs: { text, ...(a.x !== undefined ? { x: a.x, y: a.y } : {}) },
          act: async () => {
            if (at) {
              await ops.request({ op: 'pointer', action: 'click', x: at.x, y: at.y }, signal);
            }
            // desktopd types at 12 ms per character; the channel default of 10 s is too short for long text.
            await ops.request({ op: 'type', text, timeoutMs: text.length * 12 + 10_000 }, signal);
          },
        };
      },
    }),
    actionTool(deps, {
      name: 'desktop_key',
      description: DESKTOP_DESCRIPTIONS.desktop_key,
      required: ['keys'],
      properties: {
        keys: {
          type: 'string',
          minLength: 1,
          maxLength: 200,
          description: 'For example Return, ctrl+s, alt+F4.',
        },
        repeat: { type: 'integer', minimum: 1, maximum: 20, description: 'Default 1.' },
      },
      prepare(a, ops, signal) {
        const keys = strArg(a, 'keys', 1, 200);
        const repeat = intArg(a, 'repeat', 1, 20, 1);
        const parsed = parseKeyCombo(keys);
        if (!parsed.ok) inputInvalid(parsed.error);
        return {
          recordArgs: { keys, repeat },
          act: async () => {
            for (let i = 0; i < repeat; i++)
              await ops.request({ op: 'key', combo: keys, timeoutMs: 20_000 }, signal);
          },
        };
      },
    }),
    actionTool(deps, {
      name: 'desktop_wait',
      description: DESKTOP_DESCRIPTIONS.desktop_wait,
      required: [],
      properties: {
        seconds: { type: 'number', minimum: 0.5, maximum: 30 },
        until: { type: 'string', enum: ['stable'] },
      },
      prepare(a, ops, signal) {
        const until = a.until === undefined ? undefined : enumArg(a, 'until', ['stable'] as const);
        const seconds = a.seconds === undefined ? undefined : numArg(a, 'seconds', 0.5, 30);
        if (seconds === undefined && until === undefined)
          inputInvalid('give seconds, or until: "stable" (optionally with seconds as the cap)');
        // Both given: settle, with `seconds` as the cap (the model often sends the pair).
        const maxMs = Math.min((seconds ?? SETTLE_MAX_MS / 1000) * 1000, SETTLE_MAX_MS);
        return {
          recordArgs: {
            ...(seconds !== undefined ? { seconds } : {}),
            ...(until !== undefined ? { until } : {}),
          },
          act: async () => {
            if (until === undefined && seconds !== undefined) await sleep(seconds * 1000, signal);
            else await ops.request(settleRequest(deps.settle.pollMs, maxMs), signal);
          },
        };
      },
    }),
  ];
}
