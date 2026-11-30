// Plan 08 Wave 1.5 end to end through the REAL composition root, on the dev
// `fake` provider (the `ETHOS_SANDBOX_FAKE=1` path: `devSandboxProviders`):
//
//   1. A goal on `inspector` runs a command in its fake workspace that prints
//      and writes the bound `GITHUB_TOKEN`.
//   2. While it runs, `/goal ask`'s executor path (`GoalRunner.ask`, which ends
//      in `steer`) reaches the live attempt: the next model call carries
//      `[USER STEER] [QUESTION q_…]`, and the scripted answer is found.
//   3. A chat session on the same personality calls `sandbox_inspect` with
//      `activity` and `cat` (wake) on `goal:<id>`: the output is wrapped as
//      untrusted and the token appears only masked.
//
// The provider's `complete` is stubbed; no network, nothing on the host.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalExecutionBackend } from '@ethosagent/execution-local';
import { AnthropicProvider } from '@ethosagent/llm-anthropic';
import type {
  CompletionChunk,
  Message,
  SecretsResolver,
  ToolDefinitionLite,
} from '@ethosagent/types';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createAgentLoop } from '../index';

const TOKEN = 'ghp_e2e_bound_token_0123456789';
const P = 'inspector';
let home: string;
let dataDir: string;
const prevEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'ethos-sandbox-inspect-e2e-'));
  dataDir = join(home, '.ethos');
  const dir = join(dataDir, 'personalities', P);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.yaml'), `name: ${P}\n`);
  writeFileSync(join(dir, 'SOUL.md'), '# Core\nI build and I look.\n');
  writeFileSync(join(dir, 'toolset.yaml'), '- terminal\n- sandbox_inspect\n');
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

const secrets: SecretsResolver = {
  get: async (ref) => (ref === 'vault/gh' ? TOKEN : null),
  set: async () => undefined,
  delete: async () => undefined,
  list: async () => ['vault/gh'],
};

const text = (m: Message | undefined) =>
  typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? '');

interface Script {
  goalId: string;
  gate: Promise<void>;
  atGate: boolean;
  goalCalls: string[];
  chatResults: string[];
}

function stubLLM(s: Script) {
  return vi.spyOn(AnthropicProvider.prototype, 'complete').mockImplementation(async function* (
    messages: Message[],
    tools: ToolDefinitionLite[],
  ): AsyncGenerator<CompletionChunk> {
    const all = messages.map(text).join('\n');
    const last = messages.at(-1);
    const results = Array.isArray(last?.content)
      ? last.content.filter((c) => c.type === 'tool_result')
      : [];
    const use = function* (calls: Array<{ name: string; args: unknown }>) {
      for (const [i, c] of calls.entries()) {
        const id = `call-${c.name}-${i}-${messages.length}`;
        const json = JSON.stringify(c.args);
        yield { type: 'tool_use_start', toolCallId: id, toolName: c.name } as const;
        yield { type: 'tool_use_delta', toolCallId: id, partialJson: json } as const;
        yield { type: 'tool_use_end', toolCallId: id, inputJson: json } as const;
      }
      yield { type: 'done', finishReason: 'tool_use' } as const;
    };
    const say = function* (t: string) {
      yield { type: 'text_delta', text: t } as const;
      yield { type: 'done', finishReason: 'end_turn' } as const;
    };
    if (!tools.some((t) => t.name === 'terminal')) return yield* say('1. write t.txt');
    if (all.includes('inspect the goal workspace')) {
      if (results.length > 0) {
        s.chatResults.push(...results.map((r) => String(r.content)));
        return yield* say('looked');
      }
      const workspace = `goal:${s.goalId}`;
      return yield* use([
        { name: 'sandbox_inspect', args: { workspace, op: 'activity' } },
        {
          name: 'sandbox_inspect',
          args: { workspace, op: 'cat', path: '/workspace/t.txt', wake: true },
        },
      ]);
    }
    s.goalCalls.push(all);
    if (results.length === 0) {
      s.atGate = true;
      await s.gate;
      return yield* use([
        {
          name: 'terminal',
          args: { command: 'printf "%s\\n" "$GITHUB_TOKEN" > t.txt; echo wrote $GITHUB_TOKEN' },
        },
      ]);
    }
    const qid = /\[QUESTION (q_[0-9a-z]+)\]/.exec(all)?.[1];
    return yield* say(qid ? `ANSWER ${qid}: I wrote t.txt` : 'done');
  });
}

async function waitFor(pred: () => boolean, ms = 20_000) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('Wave 1.5 end to end on the fake provider', () => {
  it('a goal is asked through steer; a chat inspects its workspace, scrubbed and untrusted', async () => {
    let open: () => void = () => undefined;
    const s: Script = {
      goalId: '',
      gate: new Promise<void>((r) => {
        open = r;
      }),
      atGate: false,
      goalCalls: [],
      chatResults: [],
    };
    stubLLM(s);
    const hostExec = vi.spyOn(LocalExecutionBackend.prototype, 'exec');
    const rt = await createAgentLoop(
      {
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        apiKey: 'sk-test',
        personality: P,
        secretsResolver: secrets,
        executionSandbox: {
          for: { [P]: 'fake' },
          env: { GITHUB_TOKEN: ['${', 'secrets:vault/gh', '}'].join('') },
        },
      },
      {
        dataDir,
        workingDir: home,
        profile: 'web',
        disableDocker: true,
        devSandboxProviders: ['fake'],
      },
    );
    try {
      const { store, executor } = rt.goals;
      const goal = store.create({
        userId: 'u1',
        personalityId: P,
        origin: 'cli',
        title: 'write the token',
        goalText: 'write the token into t.txt',
        acceptanceCriteria: {
          checks: [{ id: 'c0', description: 't.txt exists', command: 'cat t.txt' }],
          rubric: [],
          threshold: 0.8,
        },
        maxAttempts: 1,
        allowDangerousToolCalls: true,
      });
      s.goalId = goal.id;
      await executor.startGoal(goal.id);
      await waitFor(() => s.atGate);

      // `/goal ask` → GoalRunner.ask → steer, into the live attempt.
      const asked = executor.ask?.(goal.id, 'what have you written so far?');
      expect(asked).toMatchObject({ ok: true });
      const qid = asked?.ok ? asked.qid : '';
      expect(store.getEvents(goal.id).some((e) => e.eventType === 'steer')).toBe(true);
      open();
      await waitFor(
        () =>
          !['running', 'planning', 'judging', 'retrying'].includes(
            store.get(goal.id)?.status ?? '',
          ),
      );
      expect(s.goalCalls.some((c) => c.includes(`[USER STEER] [QUESTION ${qid}]`))).toBe(true);
      expect(executor.answer?.(goal.id, qid)).toContain('I wrote t.txt');

      // The live feed saw the goal's command, scrubbed.
      const feed = JSON.stringify(rt.sandbox.activity.tail(`goal:${goal.id}`, 500));
      expect(feed).toContain('exec-start');
      expect(feed).not.toContain(TOKEN);

      // A chat on the same personality inspects the goal's workspace.
      for await (const _ of rt.loop.run('inspect the goal workspace', {
        sessionKey: 'web:chat-1',
        personalityId: P,
        roomAudience: 'private',
      }))
        void _;
      expect(s.chatResults).toHaveLength(2);
      const [activity, cat] = s.chatResults;
      expect(activity).toContain('tool="sandbox_inspect"');
      expect(activity).toContain('$ printf');
      expect(activity).toContain('‹secret:GITHUB_TOKEN›');
      expect(cat).toContain('tool="sandbox_inspect"');
      expect(cat).toContain('‹secret:GITHUB_TOKEN›');
      expect(s.chatResults.join('\n')).not.toContain(TOKEN);
    } finally {
      open();
      await rt.dispose();
    }
    expect(hostExec).not.toHaveBeenCalled();
  }, 60_000);
});
