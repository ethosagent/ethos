// Plan 08 Task 0.14 — Wave 0 end to end through the REAL composition root:
// `createAgentLoop` with the dev `fake` provider (devSandboxProviders), a real
// SQLite `sandboxes.db` in a temp dataDir, and a goal on `engineer` whose
// attempts call `terminal`. The provider's `complete` is stubbed; no network.
//
// Asserts: both attempts share one providerId; the second attempt's `cat`
// prints what the first wrote; the exhausted goal parks (hibernate recorded
// with its performed mode); dispose destroys nothing; a rebuilt loop on the
// same dataDir resumes the same providerId; the end with `retainHours: 0`
// destroys; and nothing ran on the host.

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalExecutionBackend } from '@ethosagent/execution-local';
import { AnthropicProvider } from '@ethosagent/llm-anthropic';
import { SQLiteSandboxLedger } from '@ethosagent/sandbox-ledger';
import type { CompletionChunk, Message, ToolDefinitionLite } from '@ethosagent/types';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createAgentLoop } from '../index';
import { createSandboxGoalPort } from '../sandbox-goal-port';

let home: string;
let dataDir: string;
const prevEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'ethos-sandbox-e2e-'));
  dataDir = join(home, '.ethos');
  mkdirSync(dataDir, { recursive: true });
  for (const key of ['HOME', 'ETHOS_STATE_DIR'] as const) prevEnv[key] = process.env[key];
  process.env.HOME = home;
  process.env.ETHOS_STATE_DIR = dataDir;
});

afterAll(() => {
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(prevEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

/** Terminal commands the stub issues, in order, one per exec-capable turn. */
const COMMANDS = ['echo hi > a.txt', 'cat a.txt', 'cat a.txt'];
const toolOutputs: string[] = [];

function stubLLM() {
  let next = 0;
  return vi.spyOn(AnthropicProvider.prototype, 'complete').mockImplementation(async function* (
    messages: Message[],
    tools: ToolDefinitionLite[],
  ): AsyncGenerator<CompletionChunk> {
    const last = messages.at(-1);
    const results = Array.isArray(last?.content)
      ? last.content.filter((c) => c.type === 'tool_result')
      : [];
    if (results.length > 0) {
      toolOutputs.push(results.map((r) => String(r.content)).join('\n'));
      yield { type: 'text_delta', text: 'done' };
      yield { type: 'done', finishReason: 'end_turn' };
      return;
    }
    const command = COMMANDS[next];
    if (!tools.some((t) => t.name === 'terminal') || command === undefined) {
      yield { type: 'text_delta', text: '1. write a.txt\n2. read it back' };
      yield { type: 'done', finishReason: 'end_turn' };
      return;
    }
    next++;
    const id = `call-${next}`;
    const json = JSON.stringify({ command });
    yield { type: 'tool_use_start', toolCallId: id, toolName: 'terminal' };
    yield { type: 'tool_use_delta', toolCallId: id, partialJson: json };
    yield { type: 'tool_use_end', toolCallId: id, inputJson: json };
    yield { type: 'done', finishReason: 'tool_use' };
  });
}

const config = (retainHours: number) => ({
  provider: 'anthropic',
  model: 'claude-sonnet-4-5',
  apiKey: 'sk-test',
  personality: 'engineer',
  executionSandbox: { for: { engineer: 'fake' }, retainHours },
});
const opts = () => ({
  dataDir,
  workingDir: home,
  profile: 'web' as const,
  disableDocker: true,
  devSandboxProviders: ['fake'],
});

function ledgerView() {
  const ledger = new SQLiteSandboxLedger(join(dataDir, 'sandboxes.db'));
  try {
    const rows = ledger.listByState(['running', 'hibernated', 'destroyed', 'lost', 'error']);
    const events = rows.flatMap((r) => ledger.events(r.workspaceKey));
    return { rows, events };
  } finally {
    ledger.close();
  }
}

async function waitFor(pred: () => boolean, ms = 20_000) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('sandbox Wave 0 end to end', () => {
  it('a goal on engineer runs every attempt in one fake workspace that survives a restart', async () => {
    stubLLM();
    const hostExec = vi.spyOn(LocalExecutionBackend.prototype, 'exec');

    // Loop A: two attempts, the check never passes → exhausted → parked.
    const a = await createAgentLoop(config(24), opts());
    let goalId = '';
    try {
      const { store, executor } = a.goals;
      const goal = store.create({
        userId: 'u1',
        personalityId: 'engineer',
        origin: 'cli',
        title: 'write hi',
        goalText: 'write hi into a.txt then print it',
        acceptanceCriteria: {
          checks: [{ id: 'c0', description: 'b.txt exists', command: 'cat b.txt' }],
          rubric: [],
          threshold: 0.8,
        },
        maxAttempts: 2,
        allowDangerousToolCalls: true,
      });
      goalId = goal.id;
      await executor.startGoal(goal.id);
      await waitFor(
        () =>
          !['running', 'planning', 'judging', 'retrying'].includes(
            store.get(goal.id)?.status ?? '',
          ),
      );
      expect(store.get(goal.id)?.status).toBe('exhausted');
    } finally {
      await a.dispose();
    }

    const afterA = ledgerView();
    expect(afterA.rows).toHaveLength(1);
    const row = afterA.rows[0];
    expect(row?.workspaceKey).toBe(`goal:${goalId}`);
    expect(row?.state).toBe('hibernated');
    const providerId = row?.providerSandboxId;
    expect(afterA.events.filter((e) => e.kind === 'create')).toHaveLength(1);
    expect(
      afterA.events.some((e) => e.kind === 'hibernate' && e.detail === 'goal-exhausted:filesystem'),
    ).toBe(true);
    expect(afterA.events.some((e) => e.kind === 'destroy')).toBe(false);
    // Attempt 2's `cat a.txt` printed what attempt 1 wrote.
    expect(toolOutputs[1]).toMatch(/cmd:cat a\.txt" tool="terminal">\nhi\n/);

    // Loop B on the same dataDir: the same box, restored; then the end with retainHours 0.
    const b = await createAgentLoop(config(0), opts());
    try {
      for await (const _ of b.loop.run('read it back', {
        sessionKey: `goal:${goalId}:attempt-3`,
        personalityId: 'engineer',
        roomAudience: 'private',
      }))
        void _;
      expect((await b.sandbox.rows())[0]?.providerSandboxId).toBe(providerId);
      // One filesystem-restore note, then the file attempt 1 wrote.
      expect(toolOutputs.at(-1)).toMatch(/Workspace restored[\s\S]*\nhi\n/);
      await createSandboxGoalPort(b.sandbox).ended(goalId, 'completed');
      expect((await b.sandbox.rows())[0]?.state).toBe('destroyed');
    } finally {
      await b.dispose();
    }

    expect(hostExec).not.toHaveBeenCalled();
  }, 60_000);
});
