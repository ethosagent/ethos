// C1 — redacted, criteria-bearing and goal-sourced cases.

import { InMemoryStorage } from '@ethosagent/storage-fs';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  CASE_MAX_CRITERIA,
  captureCases,
  caseFromGoal,
  caseFromSessionTurn,
  freezeCase,
  listCases,
  redactCaseText,
} from '../cases';
import { casePath } from '../paths';
import { MAX_CRITERIA_PER_CASE } from '../replay';

const DATA = '/ethos';
const PID = 'researcher';
const CORE = 'I am precise and I cite.';
const AT = '2026-09-12T00:00:00.000Z';

const SECRETS = [
  'sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789',
  'AKIAIOSFODNN7EXAMPLE',
  'jane@example.com',
  '415-555-0132',
];

let storage: InMemoryStorage;
beforeEach(() => {
  storage = new InMemoryStorage();
});

describe('redaction', () => {
  it('R4 session case is redacted before freeze', async () => {
    const dirty = `key ${SECRETS[0]} aws ${SECRETS[1]} mail ${SECRETS[2]} call ${SECRETS[3]}`;
    const c = caseFromSessionTurn(
      PID,
      { sessionKey: 'cli:a', messageId: 'm1', prompt: dirty, context: [dirty], criteria: [dirty] },
      CORE,
      AT,
    );
    expect(c).not.toBeNull();
    if (!c) return;
    await freezeCase(storage, DATA, c);
    const raw = (await storage.read(casePath(DATA, PID, c.id))) ?? '';
    for (const s of SECRETS) expect(raw).not.toContain(s);
    expect(raw).toContain('[REDACTED');
  });

  it('a shared-room turn is refused', () => {
    const c = caseFromSessionTurn(
      PID,
      { sessionKey: 'k', messageId: 'm', prompt: 'hello', shared: true },
      CORE,
      AT,
    );
    expect(c).toBeNull();
  });
});

describe('labelled turns', () => {
  it('freeze under a session-outcome id with an extra criterion', () => {
    const plain = caseFromSessionTurn(
      PID,
      { sessionKey: 'k', messageId: 'm', prompt: 'p' },
      CORE,
      AT,
    );
    const lab = caseFromSessionTurn(
      PID,
      {
        sessionKey: 'k',
        messageId: 'm',
        prompt: 'p',
        sourceRefPrefix: 'session-outcome',
        criteria: ['does not repeat the corrected mistake: x'],
      },
      CORE,
      AT,
    );
    expect(lab?.sourceRef).toBe('session-outcome:m');
    expect(lab?.id).not.toBe(plain?.id);
    expect(lab?.assertions).toHaveLength(3);
    expect(lab?.assertions[2]?.value).toBe('does not repeat the corrected mistake: x');
  });

  it('caps criteria so the total never exceeds MAX_CRITERIA_PER_CASE', () => {
    expect(CASE_MAX_CRITERIA).toBe(MAX_CRITERIA_PER_CASE);
    const c = caseFromSessionTurn(
      PID,
      { sessionKey: 'k', messageId: 'm', prompt: 'p', criteria: ['a', 'b', 'c'] },
      CORE,
      AT,
    );
    expect(c?.assertions.filter((a) => a.kind === 'criteria')).toHaveLength(MAX_CRITERIA_PER_CASE);
  });
});

describe('goal cases', () => {
  it('drops command checks; null when only commands', () => {
    const c = caseFromGoal(
      PID,
      {
        id: 'g1',
        goalText: 'Ship the report',
        checks: [
          { description: 'tests pass', command: 'pnpm test' },
          { description: 'report mentions Q3' },
        ],
        rubric: [{ description: 'reads clearly' }],
      },
      AT,
    );
    expect(c?.source).toBe('goal');
    expect(c?.sourceRef).toBe('goal:g1');
    expect(c?.assertions).toEqual([
      { kind: 'criteria', value: 'report mentions Q3\nreads clearly' },
    ]);
    expect(
      caseFromGoal(
        PID,
        { id: 'g2', goalText: 'x', checks: [{ description: 'd', command: 'c' }], rubric: [] },
        AT,
      ),
    ).toBeNull();
  });
});

describe('captureCases order', () => {
  it('puts goal before eval, labelled before generic, and never freezes a message twice', async () => {
    const res = await captureCases({
      storage,
      dataDir: DATA,
      personalityId: PID,
      core: CORE,
      now: () => Date.parse(AT),
      evalTasks: async () => [{ id: 'e1', prompt: 'ep', expected: 'x', match: 'contains' }],
      goalTasks: async () => [
        { id: 'g1', goalText: 'gp', checks: [{ description: 'ok' }], rubric: [] },
      ],
      labelledTurns: async () => [
        { sessionKey: 'k', messageId: 'm1', prompt: 'lp', sourceRefPrefix: 'session-outcome' },
      ],
      sessionTurns: async () => [
        { sessionKey: 'k', messageId: 'm1', prompt: 'lp' },
        { sessionKey: 'k', messageId: 'm2', prompt: 'sp' },
      ],
    });
    const refs = (await listCases(storage, DATA, PID)).map((c) => c.sourceRef).sort();
    expect(refs).toEqual(['eval:e1', 'goal:g1', 'session-outcome:m1', 'session:m2']);
    expect(res.frozen).toHaveLength(4);
    const byId = new Map((await listCases(storage, DATA, PID)).map((c) => [c.id, c.sourceRef]));
    expect(res.frozen.map((id) => byId.get(id))).toEqual([
      'goal:g1',
      'eval:e1',
      'session-outcome:m1',
      'session:m2',
    ]);
  });
});
