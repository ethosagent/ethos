import { createDesktopEvalRunner } from '../environment';
import { type DesktopTask, parseDesktopTask } from '../task';
import type { DesktopEvalDeps } from '../types';
import { fakeBox, fakeLoop, fakePort, HOME, type ScriptedTurn } from './helpers';

export function task(over: Record<string, unknown> = {}): DesktopTask {
  const r = parseDesktopTask({
    id: 'write-note',
    instruction: 'Save the text hello into ~/Outbox/note.txt',
    variant: 'base',
    network: 'none',
    setup: [],
    verifier: [{ type: 'file_exists', path: 'Outbox/note.txt' }],
    tags: ['text'],
    ...over,
  });
  if (!r.ok) throw new Error(r.error);
  return r.task;
}

export function rig(turns: ScriptedTurn[], opts: Partial<DesktopEvalDeps> = {}) {
  const box = fakeBox();
  const { loop, runs } = fakeLoop(turns);
  const runner = createDesktopEvalRunner({
    loop,
    port: fakePort(box),
    readFixture: async (src) => Buffer.from(`fixture:${src}`),
    ...opts,
  });
  return { box, runs, runner };
}

export const writes = (box: ReturnType<typeof fakeBox>, path: string, text: string) => () =>
  box.files.set(`${HOME}/${path}`, text);

export const RUN_KEY_ID = /^sid:eval:desktop:[0-9a-f]{8}:write-note$/;
