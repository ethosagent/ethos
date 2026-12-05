// @vitest-environment jsdom
//
// plan actionable-failures §4.8 / Phase 3: an `apply_remedy` approval renders in the existing modal
// as "Fix", with the remedy summary and the exact command (both server-derived: `ApprovalRequest.fix`).
// Hardline, so only "Just this command" is offered. Same harness as `approval-modal-redirect.test.ts`.

import type { ApprovalRequest } from '@ethosagent/web-contracts';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalModal } from '../chat/ApprovalModal';

vi.mock('../../rpc', () => ({
  rpc: {
    tools: { approve: vi.fn().mockResolvedValue({}), deny: vi.fn().mockResolvedValue({}) },
  },
}));

const fixRequest: ApprovalRequest = {
  approvalId: 'ap1',
  sessionId: 'sess-1',
  toolCallId: 'tc1',
  toolName: 'apply_remedy',
  args: { id: 'DOCKER_IMAGE_NOT_PULLED' },
  reason: 'apply_remedy requires explicit approval',
  alwaysAsk: true,
  hardline: true,
  fix: {
    summary: 'Pull the sandbox image on the host that runs Ethos.',
    command: 'docker pull node@sha256:abc123',
  },
};

let container: HTMLDivElement;
let root: Root;

async function render(request: ApprovalRequest) {
  await act(async () => {
    root.render(createElement(ApprovalModal, { request }));
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('ApprovalModal — apply_remedy', () => {
  it('titles the request "Fix" and shows the summary and the exact command', async () => {
    await render(fixRequest);
    expect(container.querySelector('#approval-modal-title')?.textContent).toBe('Fix');
    expect(container.textContent).toContain('Pull the sandbox image on the host that runs Ethos.');
    expect(container.querySelector('.approval-modal-args')?.textContent).toBe(
      'docker pull node@sha256:abc123',
    );
  });

  it('offers only the once scope (hardline)', async () => {
    await render(fixRequest);
    expect(container.querySelectorAll('input[name="scope"]')).toHaveLength(1);
  });

  it('other tools keep the "wants to run" title and their args', async () => {
    await render({
      ...fixRequest,
      toolName: 'terminal',
      args: { command: 'ls' },
      fix: undefined,
      hardline: false,
    });
    expect(container.querySelector('#approval-modal-title')?.textContent).toContain('wants to run');
    expect(container.querySelector('.approval-modal-args')?.textContent).toContain('ls');
  });
});
