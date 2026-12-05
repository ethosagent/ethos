// plan actionable-failures L2.2 / D9 — `diagnose` is registered by compose-tools OUTSIDE the
// `isDebugSession` gate, and reaches a personality whose toolset does not list it (alwaysInclude).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgentLoop, type WiringConfig } from '../index';

describe('diagnose registration', () => {
  let home: string;
  const prev: Record<string, string | undefined> = {};

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'ethos-diagnose-wiring-'));
    const dir = join(home, '.ethos', 'personalities', 'plain');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.yaml'), 'name: plain\n');
    writeFileSync(join(dir, 'SOUL.md'), '# Core\nPlain.\n');
    writeFileSync(join(dir, 'toolset.yaml'), '- read_file\n');
    for (const k of ['HOME', 'ETHOS_STATE_DIR'] as const) prev[k] = process.env[k];
    process.env.HOME = home;
    process.env.ETHOS_STATE_DIR = join(home, '.ethos');
  });

  afterAll(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(home, { recursive: true, force: true });
  });

  it('is registered, and offered to a personality that never listed it, when isDebugSession is false', async () => {
    const config: WiringConfig = {
      provider: 'ollama',
      model: 'offline-test',
      baseUrl: 'http://127.0.0.1:9',
      apiKey: 'sk-dummy',
      personality: 'plain',
      memory: 'markdown',
    };
    const runtime = await createAgentLoop(config, {
      dataDir: join(home, '.ethos'),
      workingDir: home,
      disableDocker: true,
      profile: 'cli',
    });
    try {
      const tool = runtime.toolRegistry.get('diagnose');
      expect(tool?.alwaysInclude).toBe(true);
      expect(
        runtime.toolRegistry.toolNamesForPersonality({ id: 'plain', name: 'plain' }),
      ).toContain('diagnose');
      expect(runtime.toolRegistry.get('run_doctor')).toBeUndefined();
      // Read-only and real: it resolves this personality's runtime (no docker here).
      const result = await tool?.execute({}, {
        sessionId: 's',
        sessionKey: 'cli:s',
        platform: 'cli',
        workingDir: home,
        currentTurn: 1,
        messageCount: 1,
        abortSignal: new AbortController().signal,
        emit: () => {},
        resultBudgetChars: 80_000,
        personalityId: 'plain',
      } as never);
      expect(result?.ok).toBe(true);
      if (result?.ok) expect(JSON.parse(result.value).execution.backend).toBeDefined();
    } finally {
      await runtime.dispose();
    }
  }, 60_000);
});
