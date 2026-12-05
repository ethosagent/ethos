// @vitest-environment jsdom
//
// CheckApproval: one row per drafted check with its exact run/url/query, the tier badge, the
// warnings that matter before approving, and the Approve / Edit JSON / Reject actions.

import type { GoalCheckDraftWire } from '@ethosagent/web-contracts';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CheckApproval, type CheckApprovalProps, ChecksUnavailable } from '../CheckApproval';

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

const SHA = 'ab'.repeat(32);

const draft: GoalCheckDraftWire = {
  goalId: 'g1',
  rev: 2,
  draftSha256: SHA,
  draftedBy: 'agent',
  notes: null,
  createdAt: 1,
  spec: {
    version: 1,
    threshold: 0.8,
    checks: [
      {
        id: 'migration-test',
        kind: 'test',
        description: 'migration adds the column',
        run: 'pnpm vitest run src/db/users.migration.test.ts',
        lockFiles: ['src/db/users.migration.test.ts'],
        report: 'junit',
        baseline: 'fail_to_pass',
      },
      {
        id: 'column-exists',
        kind: 'sql',
        description: 'column exists',
        driver: 'postgres',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference, not a template
        dsn: '${secrets:STAGING_DSN}',
        query: "SELECT count(*) FROM information_schema.columns WHERE column_name='email_verified'",
        expect: { op: 'number', cmp: '==', value: 1 },
      },
      {
        id: 'rollback-file',
        kind: 'file',
        description: 'down migration exists',
        path: 'migrations/down.sql',
        exists: true,
      },
      {
        id: 'health',
        kind: 'http',
        description: 'health is up',
        method: 'GET',
        url: 'https://staging.example.com/health',
        expectStatus: 200,
      },
    ],
    rubric: [
      {
        id: 'rollback-safe',
        description: 'The down migration drops only email_verified',
        weight: 1,
        evidence: ['diff'],
      },
    ],
  },
};

// The server's `describeCheck` lines (goals.checks.get `facts`); the card renders them verbatim.
const facts: Record<string, string[]> = {
  'migration-test': [
    'pnpm vitest run src/db/users.migration.test.ts',
    'locks: src/db/users.migration.test.ts   report: junit',
  ],
  'column-exists': [
    "postgres  SELECT count(*) FROM information_schema.columns WHERE column_name='email_verified'",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference, not a template
    'expect: number == 1   dsn: ${secrets:STAGING_DSN}',
  ],
  'rollback-file': ['migrations/down.sql exists'],
  health: ['GET https://staging.example.com/health', 'expect status 200'],
};

function render(over: Partial<CheckApprovalProps> = {}) {
  const props: CheckApprovalProps = {
    draft,
    tier: 'T2',
    warnings: [],
    strengths: {
      'migration-test': 'strong',
      'column-exists': 'strong',
      'rollback-file': 'weak',
      health: 'weak',
    },
    facts,
    t2Triggers: ['a SQL check', 'a timeout over 300 s'],
    busy: false,
    onApprove: vi.fn(),
    onEdit: vi.fn(),
    onReject: vi.fn(),
    ...over,
  };
  act(() => root.render(createElement(CheckApproval, props)));
  return props;
}

const text = () => container.textContent ?? '';
const byId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const button = (label: string): HTMLButtonElement => {
  const b = [...container.querySelectorAll('button')].find((x) => x.textContent?.trim() === label);
  if (!b) throw new Error(`no button "${label}"`);
  return b;
};
const click = (el: HTMLElement) => act(() => el.click());

describe('CheckApproval', () => {
  it('shows the tier, revision and short hash the approver is binding to', () => {
    render();
    expect(byId('check-tier')?.textContent).toBe('T2');
    expect(text()).toContain('rev 2');
    expect(text()).toContain(SHA.slice(0, 8));
  });

  it('renders one row per check with the exact command, query and url', () => {
    render();
    expect(container.querySelectorAll('[data-testid="check-row"]')).toHaveLength(5); // 4 checks + 1 rubric item
    expect(text()).toContain('pnpm vitest run src/db/users.migration.test.ts');
    expect(text()).toContain('src/db/users.migration.test.ts');
    expect(text()).toContain(
      "SELECT count(*) FROM information_schema.columns WHERE column_name='email_verified'",
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference, not a template
    expect(text()).toContain('${secrets:STAGING_DSN}');
    expect(text()).toContain('GET https://staging.example.com/health');
    expect(text()).toContain('migrations/down.sql');
    expect(text()).toContain('rollback-safe');
    expect(text()).toContain('The down migration drops only email_verified');
  });

  it('shows each check strength from the server', () => {
    render();
    const chips = [...container.querySelectorAll('[data-testid="check-strength"]')].map(
      (e) => e.textContent,
    );
    expect(chips).toEqual(['strong', 'strong', 'weak', 'weak']);
  });

  it('warns up front about docker, an already-passing check and a weak spec', () => {
    render({ warnings: ['weak_spec', 'docker_unavailable', 'already_passing:rollback-file'] });
    const w = byId('check-warnings')?.textContent ?? '';
    expect(w).toContain('Docker is not available');
    expect(w).toContain('needs review');
    expect(w).toContain('rollback-file');
    expect(w).toContain('no strong check');
  });

  it('renders workspace_modified as the upgrade warning', () => {
    render({ warnings: ['workspace_modified:3'] });
    const w = byId('check-warnings')?.textContent ?? '';
    expect(w).toContain('already modified by 3 attempt(s)');
    expect(w).toContain('a check may already pass');
  });

  it('shows no warning block when there is nothing to warn about', () => {
    render();
    expect(byId('check-warnings')).toBeNull();
  });

  it('approves the shown rev and hash', () => {
    const props = render();
    click(button('Approve'));
    expect(props.onApprove).toHaveBeenCalledWith({
      rev: 2,
      draftSha256: SHA,
      acknowledgeWeak: false,
    });
  });

  it('a weak spec cannot be approved until it is acknowledged', () => {
    const props = render({ warnings: ['weak_spec'] });
    expect(button('Approve').disabled).toBe(true);
    const box = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (!box) throw new Error('no acknowledge checkbox');
    click(box);
    expect(button('Approve').disabled).toBe(false);
    click(button('Approve'));
    expect(props.onApprove).toHaveBeenCalledWith({
      rev: 2,
      draftSha256: SHA,
      acknowledgeWeak: true,
    });
  });

  it('offers run unverified and cancel as the two ways to reject', () => {
    const props = render();
    click(button('Run unverified'));
    expect(props.onReject).toHaveBeenLastCalledWith({ runUnverified: true, reason: '' });
    click(button('Cancel goal'));
    // Cancelling is terminal: the first click only asks.
    expect(props.onReject).toHaveBeenCalledTimes(1);
    click(button('Yes, cancel goal'));
    expect(props.onReject).toHaveBeenLastCalledWith({ runUnverified: false, reason: '' });
  });

  it('keeping the goal after the cancel prompt rejects nothing', () => {
    const props = render();
    click(button('Cancel goal'));
    click(button('Keep goal'));
    expect(props.onReject).not.toHaveBeenCalled();
    expect(text()).not.toContain('Yes, cancel goal');
  });

  it('sends the reason typed for a rejection (CLI --reason parity)', () => {
    const props = render();
    const input = container.querySelector<HTMLInputElement>('input[data-testid="reject-reason"]');
    if (!input) throw new Error('no reason field');
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    act(() => {
      set?.call(input, 'too weak');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    click(button('Run unverified'));
    expect(props.onReject).toHaveBeenLastCalledWith({ runUnverified: true, reason: 'too weak' });
  });

  it('the T2 tooltip lists every trigger the server sent', () => {
    render({ tier: 'T2', t2Triggers: ['a SQL check', 'a secret in env', 'a timeout over 300 s'] });
    const title = byId('check-tier')?.parentElement?.getAttribute('title') ?? '';
    for (const t of ['a SQL check', 'a secret in env', 'a timeout over 300 s']) {
      expect(title).toContain(t);
    }
    render({ tier: 'T1' });
    expect(byId('check-tier')?.parentElement?.getAttribute('title')).not.toContain('SQL');
  });

  it('shows the tier chip for each tier with its own tone', () => {
    for (const [tier, tone] of [
      ['T0', 'var(--info)'],
      ['T1', 'var(--info)'],
      ['T2', 'var(--warning)'],
    ] as const) {
      render({ tier });
      const chip = byId('check-tier');
      expect(chip?.textContent).toBe(tier);
      expect(chip?.style.color).toBe(tone);
    }
  });

  it('shows the server facts: private network, timeout, env and headers', () => {
    render({
      facts: {
        ...facts,
        health: [
          'GET https://10.0.0.5/health',
          'expect status 200',
          // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference, not a template
          'header Authorization: ${secrets:API}',
          'private network allowed',
          'timeout 900s',
        ],
      },
    });
    expect(text()).toContain('private network allowed');
    expect(text()).toContain('timeout 900s');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference, not a template
    expect(text()).toContain('header Authorization: ${secrets:API}');
  });

  it('a new revision resets the acknowledgement and the editor', () => {
    render({ warnings: ['weak_spec'] });
    const box = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (!box) throw new Error('no acknowledge checkbox');
    click(box);
    expect(button('Approve').disabled).toBe(false);
    const props = render({
      warnings: ['weak_spec'],
      draft: { ...draft, rev: 3, draftSha256: 'cd'.repeat(32) },
    });
    expect(button('Approve').disabled).toBe(true);
    expect(props.onApprove).not.toHaveBeenCalled();

    click(button('Edit JSON'));
    expect(container.querySelector('textarea')).not.toBeNull();
    render({ draft: { ...draft, rev: 4, draftSha256: 'ef'.repeat(32) } });
    expect(container.querySelector('textarea')).toBeNull();
  });

  it('the load-failure notice says why there is no card', () => {
    act(() =>
      root.render(
        createElement(ChecksUnavailable, {
          message: 'Goal check approval is not available on this server.',
        }),
      ),
    );
    expect(byId('checks-unavailable')?.textContent).toContain('not available on this server');
    act(() => root.render(createElement(ChecksUnavailable, { message: null })));
    expect(byId('checks-unavailable')?.textContent).toContain('No drafted checks');
  });

  it('Edit JSON shows the spec and refuses text that is not a valid spec', () => {
    const props = render();
    click(button('Edit JSON'));
    const area = container.querySelector<HTMLTextAreaElement>('textarea');
    expect(area?.value).toContain('"migration-test"');
    if (!area) throw new Error('no editor');
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    act(() => {
      set?.call(area, '{ nope');
      area.dispatchEvent(new Event('input', { bubbles: true }));
    });
    click(button('Save as new revision'));
    expect(props.onEdit).not.toHaveBeenCalled();
    expect(byId('check-edit-error')?.textContent).toMatch(/JSON/);
  });

  it('Edit JSON saves a valid spec', () => {
    const props = render();
    click(button('Edit JSON'));
    click(button('Save as new revision'));
    expect(props.onEdit).toHaveBeenCalledWith(draft.spec);
  });

  it('disables every action while busy', () => {
    render({ busy: true });
    for (const label of ['Approve', 'Edit JSON', 'Run unverified', 'Cancel goal']) {
      expect(button(label).disabled).toBe(true);
    }
  });
});
