import { mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEvent, AgentLoop } from '@ethosagent/core';
import { FsStorage } from '@ethosagent/storage-fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AtroposRecord } from '../index';
import { BatchRunner } from '../index';

const storage = new FsStorage();

let testDir: string;

beforeEach(async () => {
  testDir = join(tmpdir(), `ethos-batch-usage-${Date.now()}`);
  await mkdir(testDir, { recursive: true });
});

afterEach(async () => {
  await rm(testDir, { recursive: true, force: true });
});

const multiUsageEvents: AgentEvent[] = [
  { type: 'usage', inputTokens: 100, outputTokens: 10, estimatedCostUsd: 0.01 },
  { type: 'usage', inputTokens: 200, outputTokens: 20, estimatedCostUsd: 0.02 },
  { type: 'text_delta', text: 'ok' },
  { type: 'done', text: 'ok', turnCount: 1 },
];

describe('BatchRunner usage summing', () => {
  it('sums usage across multiple LLM calls in one task', async () => {
    const loop = {
      run: async function* () {
        for (const e of multiUsageEvents) yield e;
      },
    } as unknown as AgentLoop;

    const outputPath = join(testDir, 'output.jsonl');
    const runner = new BatchRunner(
      loop,
      {
        concurrency: 1,
        defaultPersonalityId: 'researcher',
        outputPath,
        checkpointPath: join(testDir, 'checkpoint.json'),
      },
      storage,
    );

    await runner.run([{ id: 't1', prompt: 'test' }]);

    const src = await readFile(outputPath, 'utf-8');
    const assistant = src
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as AtroposRecord)
      .find((r) => r.role === 'assistant');

    expect(assistant?.usage).toEqual({
      input_tokens: 300,
      output_tokens: 30,
      estimated_cost_usd: 0.03,
    });
  });
});
