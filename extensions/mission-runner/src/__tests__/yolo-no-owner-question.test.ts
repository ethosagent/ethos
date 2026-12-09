// The single choke point for "a YOLO mission never opens an owner question" (G-MSN-YOLO):
// `MissionDecisionService.ask` (tell/questions.ts) is the ONLY writer of a `question` event, and under
// YOLO (`yoloActive`) it writes an FYI with the default applied by `mission:auto` instead, parking
// nothing. This file pins both halves:
// 1. no other mission source writes a `question` event (a second writer would bypass the choke point);
// 2. under YOLO `ask` refuses to open a question for every input shape the mission uses (a tool
//    approval with its call and item, a version sign-off, a breaker or milestone FYI).
// The callers' own YOLO decisions are pinned by `yolo-decision-table.test.ts`,
// `circuit-breaker-yolo-auto-resume.test.ts`, `milestone-yolo.test.ts` and
// `mission-yolo-never-waits.test.ts`.

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { world } from './question-fixtures';

const ROOT = join(__dirname, '..', '..', '..', '..');
/** Every package that touches mission events. The gateway's `kind: 'question'` is a card, not an event. */
const DIRS = [
  'extensions/mission-runner/src',
  'extensions/tools-missions/src',
  'packages/wiring/src',
  'apps/web-api/src',
  'apps/ethos/src',
];
const ONLY_WRITER = 'extensions/mission-runner/src/tell/questions.ts';

function sources(dir: string): string[] {
  const out: string[] = [];
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (['__tests__', 'node_modules', 'dist'].includes(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...sources(p));
    else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
}

describe('the owner-question choke point', () => {
  it('MissionDecisionService.ask is the only writer of a question event', () => {
    const writers = DIRS.flatMap((d) => sources(join(ROOT, d)))
      .filter((f) => /kind:\s*['"`]question['"`]/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(ROOT, f));
    expect(writers).toEqual([ONLY_WRITER]);
  });

  it('under YOLO ask opens no question and parks nothing, whatever the input', async () => {
    const w = world('yolo');
    w.addAdopted('item-a');
    const inputs = [
      {
        text: 'Allow terminal?',
        options: [{ label: 'Allow once', approve: true }, { label: 'Do not allow' }],
        key: 'k1',
        itemId: 'item-a',
        call: { tool: 'terminal', argsSha: 'a'.repeat(64) },
      },
      {
        text: 'Start version v1?',
        options: [{ label: 'Start', approve: true }, { label: 'Not yet' }],
        version: { id: 'v1', specSha256: 'b'.repeat(64) },
      },
      { text: 'Deploying is paused.', options: [{ label: 'Wait' }, { label: 'Resume now' }] },
    ];
    for (const i of inputs) {
      const r = await w.questions.ask({ missionId: 'm1', ...i });
      expect(r.kind).toBe('fyi');
    }
    expect(w.questions.open('m1')).toEqual([]);
    expect(w.h.store.listEvents('m1').some((e) => e.kind === 'question')).toBe(false);
    expect(w.h.store.listBacklog('m1', 'parked')).toEqual([]);
    expect(w.h.store.listEvents('m1').filter((e) => e.kind === 'fyi')).toHaveLength(inputs.length);
  });

  it('with YOLO off the same ask is a question (the check is mode-dependent, not a blanket ban)', async () => {
    const w = world('yolo', { allowYolo: false });
    const r = await w.questions.ask({
      missionId: 'm1',
      text: 'Start version v1?',
      options: [{ label: 'Start', approve: true }, { label: 'Not yet' }],
    });
    expect(r.kind).toBe('asked');
  });
});
