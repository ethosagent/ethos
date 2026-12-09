// @vitest-environment jsdom
//
// EvidencePage: one row per criterion (status, strength, method, judge votes, evidence links), worker claims
// apart, the lock header, and the Reopen action. Evidence is worker-influenced, so it renders as text only.

import type {
  EvidenceRowWire,
  GoalAttemptWire,
  GoalCheckLockWire,
} from '@ethosagent/web-contracts';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EvidencePage, type EvidencePageProps } from '../EvidencePage';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const ev = (id: string, over: Partial<EvidenceRowWire> = {}): EvidenceRowWire => ({
  id,
  goalId: 'g1',
  attemptN: 1,
  criterionId: 'build',
  kind: 'check_stdout',
  producer: 'runner',
  contentSha256: 'a'.repeat(64),
  bytes: 12,
  mime: 'text/plain',
  redacted: false,
  truncated: false,
  createdAt: 1,
  purgedAt: null,
  ...over,
});

const lock: GoalCheckLockWire = {
  goalId: 'g1',
  payload: {
    v: 1,
    goalId: 'g1',
    goalTextSha256: 'b'.repeat(64),
    spec: { version: 1, checks: [], rubric: [], threshold: 0.8 },
    lockedFiles: [],
    baseline: { gitHead: null, manifestSha256: 'c'.repeat(64) },
    sandbox: { image: 'img', imagesByDriver: {} },
    judge: { panel: [] },
    tier: 'T1',
  },
  payloadSha256: 'f00dfeed'.repeat(8),
  approvedBy: 'web',
  approvedVia: 'web',
  tier: 'T1',
  approvedAt: Date.UTC(2026, 11, 1),
};

const attempt: GoalAttemptWire = {
  id: 'a1',
  goalId: 'g1',
  n: 1,
  sessionKey: 's',
  outputMd: null,
  artifacts: null,
  strategyUsed: 'first',
  costUsd: null,
  traceId: null,
  startedAt: 1,
  completedAt: 2,
  verdict: {
    score: 0.5,
    flags: [],
    perCriterion: [
      {
        id: 'build',
        pass: true,
        evidence: 'exit 0',
        status: 'pass',
        method: 'sandbox',
        strength: 'strong',
        evidenceIds: ['e_run'],
      },
      {
        id: 'readable',
        pass: false,
        evidence: 'judges split',
        status: 'contested',
        method: 'panel',
        strength: 'weak',
        judges: [
          {
            alias: 'j0',
            family: 'anthropic',
            met: true,
            score: null,
            rationale: 'clear',
            evidenceIds: [],
          },
          {
            alias: 'j1',
            family: 'openai',
            met: false,
            score: null,
            rationale: 'messy',
            evidenceIds: [],
          },
        ],
      },
    ],
  },
};

function render(over: Partial<EvidencePageProps> = {}) {
  const props: EvidencePageProps = {
    goal: { id: 'g1', status: 'completed', verificationLevel: 'verified' },
    lock,
    facts: { build: ['runs: pnpm test'] },
    attempts: [attempt],
    evidence: [ev('e_run'), ev('e_claim', { producer: 'worker', kind: 'worker_summary' })],
    reopened: false,
    blob: null,
    busy: false,
    onOpen: vi.fn(),
    onCloseBlob: vi.fn(),
    onReopen: vi.fn(),
    ...over,
  };
  act(() => root.render(createElement(EvidencePage, props)));
  return props;
}

const text = () => container.textContent ?? '';
const byId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const button = (label: string): HTMLButtonElement | undefined =>
  [...container.querySelectorAll('button')].find((x) => x.textContent?.trim() === label);
const click = (el: HTMLElement) => act(() => el.click());

describe('EvidencePage criteria', () => {
  it('shows a row per criterion with status, strength, method and judge votes with family badges', () => {
    render();
    const contested = byId('criterion-readable');
    expect(contested?.textContent).toContain('contested');
    expect(contested?.textContent).toContain('weak');
    expect(contested?.textContent).toContain('panel');
    expect(contested?.textContent).toContain('anthropic');
    expect(contested?.textContent).toContain('openai');
    expect(contested?.textContent).toContain('messy');
    expect(byId('criterion-build')?.textContent).toContain('sandbox');
    expect(byId('criterion-build')?.textContent).toContain('runs: pnpm test');
  });

  it('R7 worker evidence renders as claimed, never as a criterion proof', () => {
    render();
    const claimed = byId('claimed-by-agent');
    expect(claimed?.textContent).toContain('Claimed by the agent');
    expect(claimed?.textContent).toContain('worker_summary');
    expect(byId('criterion-build')?.textContent).not.toContain('worker_summary');
    expect(byId('criterion-evidence-build')?.textContent).toContain('check_stdout');
  });

  it('opens a blob by id from an evidence link', () => {
    const p = render();
    click(
      container.querySelector<HTMLElement>('[data-testid="evidence-link-e_run"]') as HTMLElement,
    );
    expect(p.onOpen).toHaveBeenCalledWith('e_run');
  });
});

// Pins for F1 review survivors W6, W7, W15, W16.
describe('EvidencePage pins', () => {
  it('W15: a judge that found the criterion met reads "met", one that did not reads "not met"', () => {
    render();
    const row = byId('criterion-readable')?.textContent ?? '';
    expect(row).toMatch(/j0\s*anthropic\s*met · clear/);
    expect(row).toMatch(/j1\s*openai\s*not met · messy/);
  });

  it('W16: a redacted row marks its link "(redacted)"; a plain one does not', () => {
    render({
      evidence: [ev('e_run', { redacted: true }), ev('e_plain', { criterionId: 'readable' })],
    });
    expect(byId('evidence-link-e_run')?.textContent).toContain('(redacted)');
    expect(byId('evidence-link-e_plain')?.textContent).not.toContain('(redacted)');
  });

  const attempt2: GoalAttemptWire = {
    ...attempt,
    id: 'a2',
    n: 2,
    verdict: {
      score: 0.9,
      flags: [],
      perCriterion: [
        { id: 'lint', pass: true, evidence: 'clean', status: 'pass', evidenceIds: ['e_two'] },
      ],
    },
  };
  const rowsTwo = [
    ev('e_run'),
    ev('e_two', { attemptN: 2, criterionId: 'lint' }),
    ev('e_claim2', { attemptN: 2, producer: 'worker', kind: 'worker_summary' }),
  ];

  it('W6: the latest attempt is shown, with only its own evidence rows', () => {
    render({ attempts: [attempt, attempt2], evidence: rowsTwo });
    expect(byId('criterion-lint')).not.toBeNull();
    expect(byId('criterion-build')).toBeNull();
    expect(byId('evidence-link-e_two')).not.toBeNull();
    expect(byId('evidence-link-e_run')).toBeNull();
    expect(byId('claimed-by-agent')?.textContent).toContain('worker_summary');
  });

  it('W7: picking an earlier attempt switches the criteria and rows to that attempt', () => {
    render({ attempts: [attempt, attempt2], evidence: rowsTwo });
    click(button('attempt 1 · 50%') as HTMLElement);
    expect(byId('criterion-build')).not.toBeNull();
    expect(byId('criterion-lint')).toBeNull();
    expect(byId('evidence-link-e_run')).not.toBeNull();
    expect(byId('evidence-link-e_two')).toBeNull();
    expect(byId('claimed-by-agent')).toBeNull();
  });
});

describe('EvidencePage blob panel', () => {
  const ok = {
    status: 'ok',
    mime: 'text/plain',
    text: 'hello',
    redacted: false,
    truncated: false,
  } as const;

  it('renders hostile evidence as text, not markup', () => {
    render({ blob: { ...ok, text: '<img src=x onerror=alert(1)><script>1</script>' } });
    const panel = byId('evidence-blob');
    expect(panel?.querySelector('img,script')).toBeNull();
    expect(panel?.textContent).toContain('<img src=x onerror=alert(1)>');
  });

  it('redacted blob shows the operator-only notice', () => {
    render({ blob: { ...ok, redacted: true } });
    expect(byId('evidence-blob')?.textContent).toContain('redacted');
    expect(byId('evidence-blob')?.textContent).toContain('operator');
  });

  it('shows a truncation marker', () => {
    render({ blob: { ...ok, truncated: true } });
    expect(byId('evidence-blob')?.textContent).toContain('truncated');
  });

  it('purged shows 410 message', () => {
    render({ blob: { status: 'error', httpStatus: 410, message: 'gone' } });
    expect(byId('evidence-blob')?.textContent).toContain('purged');
  });

  it('another failure shows its message', () => {
    render({ blob: { status: 'error', httpStatus: 500, message: 'could not be read safely' } });
    expect(byId('evidence-blob')?.textContent).toContain('could not be read safely');
  });
});

describe('EvidencePage header', () => {
  it('shows level, lock sha, tier, approver and copies the sha', () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render();
    expect(byId('verification-badge')?.textContent).toBe('verified');
    expect(text()).toContain('f00dfeed');
    expect(text()).toContain('T1');
    expect(text()).toContain('web');
    click(button('Copy') as HTMLElement);
    expect(writeText).toHaveBeenCalledWith(lock.payloadSha256);
  });

  it('shows banners for test_infra_changed, infra_changed and lock_violation', () => {
    const flagged = {
      ...attempt,
      verdict: {
        ...(attempt.verdict as NonNullable<typeof attempt.verdict>),
        flags: ['test_infra_changed', 'infra_changed', 'lock_violation'],
      },
    };
    render({ attempts: [flagged] });
    expect(byId('banner-infra_changed')?.textContent).toContain('no locked file depends on it');
    expect(byId('banner-test_infra_changed')).not.toBeNull();
    expect(byId('banner-lock_violation')).not.toBeNull();
  });

  it('shows banners for deps_changed, runner_config_changed and locked_tests_unseen', () => {
    const flagged = {
      ...attempt,
      verdict: {
        ...(attempt.verdict as NonNullable<typeof attempt.verdict>),
        flags: ['deps_changed', 'runner_config_changed', 'locked_tests_unseen'],
      },
    };
    render({ attempts: [flagged] });
    expect(byId('banner-deps_changed')?.textContent).toContain('Dependencies');
    expect(byId('banner-runner_config_changed')).not.toBeNull();
    expect(byId('banner-locked_tests_unseen')).not.toBeNull();
  });

  it('lists the attempts', () => {
    render();
    expect(byId('attempts')?.textContent).toContain('1');
    expect(byId('attempts')?.textContent).toContain('50%');
  });
});

describe('EvidencePage reopen', () => {
  it('reopen button only on completed', () => {
    for (const status of ['running', 'failed', 'needs_review', 'exhausted']) {
      render({ goal: { id: 'g1', status, verificationLevel: 'verified' } });
      expect(button('Reopen (not actually done)')).toBeUndefined();
    }
    render();
    expect(button('Reopen (not actually done)')).toBeDefined();
  });

  it('is hidden once the goal was reopened (P15)', () => {
    render({ reopened: true });
    expect(button('Reopen (not actually done)')).toBeUndefined();
    expect(text()).toContain('Reopened');
  });

  it('asks for a reason, then calls onReopen with it', () => {
    const p = render();
    click(button('Reopen (not actually done)') as HTMLElement);
    const input = byId('reopen-reason') as HTMLInputElement;
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    act(() => {
      set?.call(input, 'tests were skipped');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    click(button('Confirm reopen') as HTMLElement);
    expect(p.onReopen).toHaveBeenCalledWith('tests were skipped');
  });

  it('Confirm is disabled without a reason', () => {
    render();
    click(button('Reopen (not actually done)') as HTMLElement);
    expect(button('Confirm reopen')?.disabled).toBe(true);
  });
});

describe('wasReopened', () => {
  it('is true only for a review_decided event of kind reopen', async () => {
    const { wasReopened } = await import('../../../features/goals/api/evidence');
    const e = (eventType: string, kind: string) =>
      ({ id: 1, goalId: 'g1', seq: 1, eventType, payload: { kind }, createdAt: 1 }) as never;
    expect(wasReopened([e('review_decided', 'accept')])).toBe(false);
    expect(wasReopened([e('verify_done', 'reopen')])).toBe(false);
    expect(wasReopened([e('review_decided', 'reopen')])).toBe(true);
  });
});
