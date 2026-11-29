import type { Tool } from '@ethosagent/types';
import { createActionTools } from './actions';
import type { DesktopToolDeps } from './common';
import { createFileTools } from './files';
import { createRequestTakeoverTool } from './request-takeover';
import { createScreenshotTool } from './screenshot';
import { createZoomTool } from './zoom';

/**
 * The `desktop_*` tools of plan 08 M3 and M6. `desktop_request_takeover` is a clarify, so it is
 * registered only when a `ClarifyBridge` is passed (as tools-browser does). Every tool shares `toolset: 'desktop'`, so a personality gets them only when
 * its toolset.yaml lists them (registry filter, packages/core/src/tool-registry.ts).
 */
export function createDesktopTools(deps: DesktopToolDeps): Tool[] {
  return [
    createScreenshotTool(deps),
    ...createActionTools(deps),
    createZoomTool(deps),
    ...createFileTools(deps),
    ...(deps.clarifyBridge ? [createRequestTakeoverTool(deps, deps.clarifyBridge)] : []),
  ];
}
