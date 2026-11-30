// The Execution category's rows that live outside `settings-index.ts` (at its size baseline).

import { DESKTOP_SETTINGS_ENTRIES } from './settings-index-desktop';
import { SANDBOX_SETTINGS_ENTRIES } from './settings-index-sandbox';

export const EXECUTION_EXTRA_ENTRIES = [...DESKTOP_SETTINGS_ENTRIES, ...SANDBOX_SETTINGS_ENTRIES];
