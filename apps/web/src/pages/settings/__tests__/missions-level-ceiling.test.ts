import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { missionsKeys } from '../../../features/missions/api/keys';
import {
  levelOption,
  levelSelectOptions,
  UNAVAILABLE_LEVEL_TEXT,
} from '../../../features/missions/levels';
import { MissionsSection } from '../panes/automation-missions';

// The level pickers mark a level above the server's release ceiling (`maxAvailableLevel`) as
// "not available in this release" and do not let it be chosen.

const LEVELS = [0, 1, 2, 3, 4].map((level) => ({
  level,
  label: `Level ${level}`,
  means: `means ${level}`,
}));

describe('levelOption', () => {
  it('a level above the ceiling is flagged and disabled; at or below it is plain', () => {
    expect(levelOption(LEVELS[3]!, 3)).toEqual({
      value: 3,
      label: 'Level 3. means 3',
      available: true,
    });
    expect(levelOption(LEVELS[4]!, 3)).toEqual({
      value: 4,
      label: `Level 4. means 4 (${UNAVAILABLE_LEVEL_TEXT})`,
      available: false,
    });
  });

  it('an answer with no ceiling (an older server) leaves every level selectable', () => {
    expect(levelOption(LEVELS[4]!, undefined).available).toBe(true);
  });
});

describe('Settings ceiling picker', () => {
  it('lists every server level; only level 4 is disabled and marked, at ceiling 3', () => {
    const options = levelSelectOptions(LEVELS, 3);
    expect(options.map((o) => o.disabled)).toEqual([false, false, false, false, true]);
    expect(options[4]?.label).toContain(UNAVAILABLE_LEVEL_TEXT);
    expect(options[3]?.label).not.toContain(UNAVAILABLE_LEVEL_TEXT);
  });

  it('the section renders from an answer that carries the ceiling', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(missionsKeys.settings(), {
      settings: { maxLevel: 4 },
      sha256: 'x',
      levels: LEVELS,
      maxAvailableLevel: 3,
      modes: [],
    });
    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(AntApp, null, createElement(MissionsSection)),
      ),
    );
    expect(html).toContain('data-mission-settings-key="maxLevel"');
  });
});
