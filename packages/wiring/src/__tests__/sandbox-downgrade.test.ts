// A real user report: a goal on a cloud sandbox ran `pwd`, and every later
// command was refused by the post-read downgrade. Through the REAL composition
// root on the dev `fake` provider: on a sandbox posture terminal keeps running
// after its own untrusted output, and from then on the plain (non-proxied)
// `execution.sandbox.env` binding is withheld from the box with a note.
// Enforcers: `containedInSandbox` (../sandbox-workload-router.ts) feeding
// `InjectionDefenseKit.downgradeWindowExempt` (build-agent-loop.ts), and
// `SandboxExecutionBackend.exec` reading `runIsTainted` (compose-sandbox.ts).

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalExecutionBackend } from '@ethosagent/execution-local';
import { AnthropicProvider } from '@ethosagent/llm-anthropic';
import type {
  CompletionChunk,
  ExecutionPosture,
  Message,
  SecretsResolver,
} from '@ethosagent/types';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createAgentLoop } from '../index';
import { containedInSandbox } from '../sandbox-workload-router';

const TOKEN = 'ghp_downgrade_e2e_token_42';
const P = 'boxed';
let home: string;
let dataDir: string;
const prevEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'ethos-sandbox-downgrade-'));
  dataDir = join(home, '.ethos');
  const dir = join(dataDir, 'personalities', P);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.yaml'), `name: ${P}\n`);
  writeFileSync(join(dir, 'SOUL.md'), '# Core\nI run commands in my box.\n');
  writeFileSync(join(dir, 'toolset.yaml'), '- terminal\n');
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

const COMMANDS = ['printenv GITHUB_TOKEN', 'printenv GITHUB_TOKEN; echo second', 'pwd'];

function stubLLM(results: string[]) {
  let next = 0;
  return vi.spyOn(AnthropicProvider.prototype, 'complete').mockImplementation(async function* (
    messages: Message[],
  ): AsyncGenerator<CompletionChunk> {
    const last = messages.at(-1);
    if (Array.isArray(last?.content)) {
      for (const c of last.content) if (c.type === 'tool_result') results.push(String(c.content));
    }
    const command = COMMANDS[next];
    if (command === undefined) {
      yield { type: 'text_delta', text: 'done' };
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

describe('post-read downgrade on a cloud sandbox posture, end to end', () => {
  it('terminal keeps running after untrusted output; the plain secret is withheld after it', async () => {
    const results: string[] = [];
    stubLLM(results);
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
      for await (const _ of rt.loop.run('run three commands', {
        sessionKey: 'web:chat-dg',
        personalityId: P,
        roomAudience: 'private',
      }))
        void _;
    } finally {
      await rt.dispose();
    }
    expect(results).toHaveLength(3);
    const [first, second, third] = results;
    // Before the taint: bound (and scrubbed in output), as today; still wrapped as untrusted.
    expect(first).toContain('‹secret:GITHUB_TOKEN›');
    expect(first).toContain('<untrusted');
    // After it: not refused, the binding is gone, the note names it.
    expect(second).not.toContain('Tool blocked');
    expect(second).toContain(
      'note: secrets GITHUB_TOKEN were withheld from this command because this run read untrusted output',
    );
    expect(second).toContain('second');
    expect(second).not.toContain('‹secret:GITHUB_TOKEN›');
    expect(third).not.toContain('Tool blocked');
    expect(results.join('\n')).not.toContain(TOKEN);
    expect(hostExec).not.toHaveBeenCalled();
  }, 60_000);
});

describe('containedInSandbox', () => {
  const sandbox = { backend: 'sandbox', sandboxProvider: 'fake' } as ExecutionPosture;
  const call = (sessionKey: string, extra: { jobId?: string; rootSessionKey?: string } = {}) => ({
    toolName: 'terminal',
    personalityId: 'eng',
    sessionKey,
    ...extra,
  });

  it('true only for a sandbox posture whose workload kind the router sends to the box', () => {
    const goalsOnly = containedInSandbox(() => sandbox, { workloads: ['goals'] });
    expect(goalsOnly(call('goal:g1:a1'))).toBe(true);
    // A chat key runs on the normal (docker/local) backend here: not contained.
    expect(goalsOnly(call('web:chat-1'))).toBe(false);
    expect(goalsOnly(call('x', { jobId: 'j1' }))).toBe(false);
    const all = containedInSandbox(() => sandbox, {
      workloads: ['goals', 'evals', 'jobs', 'chat'],
    });
    expect(all(call('web:chat-1'))).toBe(true);
    expect(all(call('x', { jobId: 'j1' }))).toBe(true);
  });

  it('false for docker, ssh, local, a refused sandbox and an unknown personality', () => {
    const workloads = { workloads: ['chat'] as const };
    for (const backend of ['docker', 'ssh', 'local', 'none'] as const) {
      const posture = { backend } as ExecutionPosture;
      expect(containedInSandbox(() => posture, workloads)(call('web:c'))).toBe(false);
    }
    const refused = { ...sandbox, sandboxRefused: { reason: 'x', message: 'm' } } as never;
    expect(containedInSandbox(() => refused, workloads)(call('web:c'))).toBe(false);
    expect(containedInSandbox(() => undefined, workloads)(call('web:c'))).toBe(false);
  });
});
