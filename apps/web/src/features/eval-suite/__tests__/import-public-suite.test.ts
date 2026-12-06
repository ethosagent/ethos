import type { EvalSuiteImportState, EvalSuiteSummary } from '@ethosagent/web-contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { gradingText } from '../format';
import {
  ImportPublicSuite,
  importInput,
  importRefreshNeeded,
  importStatusText,
  parseLimit,
} from '../ImportPublicSuite';

// plan 02b S6: the Import control on a public suite row. apps/web has no jsdom, so: static markup for
// "the button shows only when not imported", pure functions for the limit sent and the status line.

const publicRow = (imported: boolean): EvalSuiteSummary => ({
  suiteId: 'swebench-verified',
  source: 'public',
  personality: 'engineer',
  version: null,
  tasks: { train: 0, heldout: imported ? 500 : 0 },
  personalityInstalled: true,
  loadError: imported ? null : 'suite swebench-verified is not imported',
  public: {
    imported,
    revision: 'abcdef1234567890',
    instances: imported ? 500 : 0,
    importedAt: imported ? '2026-12-01T00:00:00.000Z' : null,
  },
  latest: null,
  taskCounts: { flaky: 0, saturated: 0, retired: 0 },
});

function html(suite: EvalSuiteSummary): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(ImportPublicSuite, { suite })),
  );
}

describe('ImportPublicSuite', () => {
  it('shows the Import button and a limit input on a not-imported public row', () => {
    const out = html(publicRow(false));
    expect(out).toContain('Import');
    expect(out).toContain('aria-label="Import limit"');
    expect(out).toContain('every instance');
  });

  it('shows no Import button once imported, only the instance count', () => {
    const out = html(publicRow(true));
    expect(out).not.toContain('<button');
    expect(out).not.toContain('Import limit');
    expect(out).toContain('500 instances');
  });

  it('renders nothing for a built-in or user suite', () => {
    const { public: _p, ...rest } = publicRow(false);
    expect(html({ ...rest, source: 'builtin' })).toBe('');
    expect(html({ ...rest, source: 'user' })).toBe('');
  });
});

describe('the limit sent', () => {
  it('sends the suite id alone when the limit is empty (all instances)', () => {
    expect(importInput('swebench-verified', null)).toEqual({ suiteId: 'swebench-verified' });
  });

  it('sends an integer limit of 1 or more', () => {
    expect(importInput('swebench-verified', 25)).toEqual({
      suiteId: 'swebench-verified',
      limit: 25,
    });
  });

  it('reads a limit only as an integer of 1 or more; empty or bad means all', () => {
    expect(parseLimit('')).toBeNull();
    expect(parseLimit(' ')).toBeNull();
    expect(parseLimit('0')).toBeNull();
    expect(parseLimit('-3')).toBeNull();
    expect(parseLimit('1.5')).toBeNull();
    expect(parseLimit('12')).toBe(12);
  });
});

describe('the status line', () => {
  const base = { suiteId: 'swebench-verified' as const };
  it('says nothing while idle', () => {
    expect(importStatusText({ state: 'idle' })).toBeNull();
  });

  it('reports running, done with the row count, and failed with the error', () => {
    const running: EvalSuiteImportState = { ...base, state: 'running', startedAt: 1 };
    const done: EvalSuiteImportState = { ...base, state: 'done', imported: 25, rows: 500 };
    const failed: EvalSuiteImportState = {
      ...base,
      state: 'failed',
      error: 'the SWE-bench harness image is not published yet. Publish it.',
    };
    expect(importStatusText(running)).toBe('Importing swebench-verified…');
    expect(importStatusText(done)).toBe('Imported 25 of 500 rows.');
    expect(importStatusText(failed)).toBe(
      'Import failed: the SWE-bench harness image is not published yet. Publish it.',
    );
  });
});

describe('gradingText', () => {
  it('is null until wiring reports a grading batch', () => {
    expect(gradingText(null)).toBeNull();
  });

  it('is null when an older server omits the field', () => {
    expect(gradingText(undefined)).toBeNull();
  });

  it('names the batch size', () => {
    expect(gradingText(12)).toBe('grading 12 attempts');
    expect(gradingText(1)).toBe('grading 1 attempt');
  });
});

describe('importRefreshNeeded', () => {
  const done = (finishedAt?: number): EvalSuiteImportState => ({
    state: 'done',
    suiteId: 'swebench-verified',
    imported: 1,
    rows: 1,
    ...(finishedAt !== undefined ? { finishedAt } : {}),
  });

  it('refreshes on the first mount when the import finished after the list was fetched', () => {
    expect(importRefreshNeeded(done(2_000), 'done', 1_000)).toBe(true);
  });

  it('does not refresh a stale done the list already reflects', () => {
    expect(importRefreshNeeded(done(1_000), 'done', 2_000)).toBe(false);
    expect(importRefreshNeeded(done(1_000), 'running', 2_000)).toBe(false);
  });

  it('falls back to the transition when finishedAt is missing', () => {
    expect(importRefreshNeeded(done(), 'running', 2_000)).toBe(true);
    expect(importRefreshNeeded(done(), 'done', 0)).toBe(false);
  });

  it('never refreshes for a state other than done', () => {
    expect(importRefreshNeeded({ state: 'failed', finishedAt: 9 }, 'running', 0)).toBe(false);
    expect(importRefreshNeeded({ state: 'running' }, 'idle', 0)).toBe(false);
  });
});
