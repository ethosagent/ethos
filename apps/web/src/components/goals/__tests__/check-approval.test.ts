// @vitest-environment jsdom
//
// CheckApproval: one row per drafted check with its exact run/url/query, the tier badge, the
// warnings that matter before approving, and the Approve / Edit JSON / Reject actions.

import type { GoalCheckDraftWire } from '@ethosagent/web-contracts';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CheckApproval, type CheckApprovalProps } from '../CheckApproval';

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
    expect(props.onReject).toHaveBeenLastCalledWith({ runUnverified: true });
    click(button('Cancel goal'));
    expect(props.onReject).toHaveBeenLastCalledWith({ runUnverified: false });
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
