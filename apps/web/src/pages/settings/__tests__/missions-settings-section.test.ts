import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { missionsKeys } from '../../../features/missions/api/keys';
import { isNonOwnerError, MissionsSection } from '../panes/automation-missions';

// Settings → Automation → Missions: what the section renders for a given server answer.

const LEVELS = [{ level: 0, label: 'Plans only', means: 'Nothing is shipped.' }];

function client(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}
function markup(qc: QueryClient): string {
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(AntApp, null, createElement(MissionsSection)),
    ),
  );
}

describe('Settings Missions section', () => {
  it('missions are off by default and an unset ceiling is empty', () => {
    const qc = client();
    qc.setQueryData(missionsKeys.settings(), {
      settings: {},
      sha256: 'x',
      levels: LEVELS,
      modes: [],
    });
    const html = markup(qc);
    expect(html).toMatch(/aria-label="Missions enabled"[^>]*aria-checked="false"/);
    expect(html).toContain('Limits apply on the next tick.');
    expect(html).toContain('Save mission limits');
  });

  it('shows the stored ceilings', () => {
    const qc = client();
    qc.setQueryData(missionsKeys.settings(), {
      settings: { enabled: true, maxUsdPerDay: 12 },
      sha256: 'x',
      levels: LEVELS,
      modes: [],
    });
    const html = markup(qc);
    expect(html).toMatch(/aria-label="Missions enabled"[^>]*aria-checked="true"/);
    expect(html).toContain('aria-valuenow="12"');
  });

  it('is hidden for a non-owner and before the answer arrives', () => {
    expect(isNonOwnerError(Object.assign(new Error('no'), { code: 'FORBIDDEN' }))).toBe(true);
    expect(isNonOwnerError(Object.assign(new Error('boom'), { code: 'UNKNOWN' }))).toBe(false);
    expect(markup(client())).not.toContain('settings-section-heading');

    const qc = client();
    qc.getQueryCache()
      .build(qc, { queryKey: missionsKeys.settings() })
      .setState({
        status: 'error',
        error: Object.assign(new Error('forbidden'), { code: 'FORBIDDEN' }),
        fetchStatus: 'idle',
      });
    expect(markup(qc)).not.toContain('data-mission-settings-key');
  });
});
