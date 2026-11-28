// ---------------------------------------------------------------------------
// Native provider toolsets (plan 08 Task 7.1, D1). The Anthropic provider receives the
// desktop member map as provider config only when `desktop.native` is `auto`; the default `off`
// sends nothing, so the generic `desktop_*` schemas go out unchanged. llm-anthropic and
// tools-desktop never import each other: this file is where they meet.
// Pinned by __tests__/native-toolsets.test.ts.
// ---------------------------------------------------------------------------

import { resolveDesktop } from '@ethosagent/config';
import { DESKTOP_NATIVE_DISABLED_MEMBERS, DESKTOP_NATIVE_MAP } from '@ethosagent/tools-desktop';

/** The factory-config fragment for `provider`, empty unless it is Anthropic and `desktop.native` is `auto`. */
export function nativeToolsetsConfig(
  provider: string,
  desktop: Parameters<typeof resolveDesktop>[0],
): { nativeToolsets?: unknown[] } {
  if (provider !== 'anthropic' || resolveDesktop(desktop).native !== 'auto') return {};
  return {
    nativeToolsets: [
      {
        toolset: 'desktop',
        type: 'computer_toolset_20260801',
        map: DESKTOP_NATIVE_MAP,
        disabled: DESKTOP_NATIVE_DISABLED_MEMBERS,
      },
    ],
  };
}
