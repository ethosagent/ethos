// Providers parity (plan 08 Task 1.2, S17): every `execution.sandbox.providers.<name>.<field>`
// in the web-contracts table `SandboxProviderFields` has labels, a Settings index row, an
// applies badge, a form value, a patch value and a rendered control. Adding a Wave 2 provider
// is a table entry plus its labels; a missing piece fails here. The web-api read side and the
// mirror's equality to @ethosagent/config's `SANDBOX_PROVIDER_FIELDS` are pinned by
// apps/web-api/src/__tests__/services/sandbox-contract-parity.test.ts.
// `renderToStaticMarkup`/createElement because the vitest glob runs `.test.ts` only.

import { SandboxProviderFields } from '@ethosagent/web-contracts';
import { Form } from 'antd';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SETTING_APPLIES } from '../lib/applies';
import { buildSandboxPatch, sandboxFormFromConfig } from '../lib/sandbox';
import { SANDBOX_PROVIDER_LABELS, sandboxProviderFieldRefs } from '../lib/sandbox-providers';
import { SETTINGS_INDEX } from '../lib/settings-index';
import { ProviderSection } from '../panes/execution-sandbox-provider';
import { configGetFixture } from './config-get-fixture';

const refs = sandboxProviderFieldRefs();
const form = sandboxFormFromConfig(configGetFixture().executionSandbox);
const patch = buildSandboxPatch(form);
const html = Object.fromEntries(
  Object.keys(SandboxProviderFields).map((name) => [
    name,
    renderToStaticMarkup(
      createElement(
        Form,
        { initialValues: { executionSandbox: form } },
        createElement(ProviderSection, { provider: name, available: undefined }),
      ),
    ),
  ]),
);

describe('every provider field is wired through Settings', () => {
  it('the table is not empty', () => {
    expect(refs.length).toBeGreaterThan(0);
  });

  it.each(refs.map((r) => [r.key, r] as const))('%s', (_key, r) => {
    expect(SANDBOX_PROVIDER_LABELS[r.provider]?.fields[r.field], 'no label').toBeDefined();
    expect(
      SETTINGS_INDEX.find((e) => e.key === r.key),
      'no settings-index row',
    ).toMatchObject({ formName: r.formName, category: 'execution', section: 'sandbox' });
    expect(SETTING_APPLIES[r.formName], 'no applies entry').toBe('gateway-restart');
    expect(form.providers[r.provider], 'no form block').toHaveProperty(r.field);
    expect(patch.providers?.[r.provider], 'no patch value').toHaveProperty(r.field);
    expect(html[r.provider], 'no rendered control').toContain(
      `id="${r.formName.replaceAll('.', '_')}"`,
    );
    if (r.spec.secret) {
      expect(form.providerPreviews[r.provider], 'no preview slot').toHaveProperty(r.field);
      expect(patch.providers?.[r.provider]?.[r.field], 'untouched secret keeps').toBe('');
    }
  });

  it('every labelled provider is in the table (no stale labels)', () => {
    for (const [name, labels] of Object.entries(SANDBOX_PROVIDER_LABELS)) {
      expect(Object.keys(labels.fields).sort()).toEqual(
        Object.keys(SandboxProviderFields[name] ?? {}).sort(),
      );
    }
  });
});
