import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SETTING_APPLIES } from '../lib/applies';
import { buildSandboxPatch, sandboxFormFromConfig } from '../lib/sandbox';
import { SETTINGS_INDEX } from '../lib/settings-index';
import { configGetFixture } from './config-get-fixture';

// Plan 08-sandbox-providers Task 1.5.1: the activity buffer row in Settings -> Execution -> Sandbox.

const pane = readFileSync(
  join(import.meta.dirname, '..', 'panes', 'execution-sandbox.tsx'),
  'utf8',
);

describe('execution.sandbox.activity.bufferLines in Settings', () => {
  it('has a page-Save index row, a control, and a live badge', () => {
    const row = SETTINGS_INDEX.find((e) => e.key === 'execution.sandbox.activity.bufferLines');
    expect(row).toMatchObject({
      formName: 'executionSandbox.activity.bufferLines',
      label: 'Activity buffer (lines per workspace)',
      category: 'execution',
      section: 'sandbox',
      saves: 'page',
    });
    expect(pane).toContain("name={['executionSandbox', 'activity', 'bufferLines']}");
    expect(SETTING_APPLIES['executionSandbox.activity.bufferLines']).toBe('live');
  });

  it('an untouched page saves the default as null; a changed value is sent', () => {
    const form = sandboxFormFromConfig(configGetFixture().executionSandbox);
    expect(form.activity.bufferLines).toBe(500);
    expect(buildSandboxPatch(form).activity).toEqual({ bufferLines: null });
    form.activity.bufferLines = 900;
    expect(buildSandboxPatch(form).activity).toEqual({ bufferLines: 900 });
  });
});
