// The one-line notes the backend prefixes to the next tool result for a
// workspace (plan 07 D6; plan 08 Task 0.7). Static text, delivered in a tool
// result and never in the system prompt (static-first prompt rule).

export const FILESYSTEM_RESTORE_NOTE =
  'Workspace restored from a filesystem snapshot; background processes from before the pause are not running.';

export const RECREATED_NO_HIBERNATE_NOTE =
  'Workspace was recreated; files from before were not kept (provider cannot hibernate)';

export const RECREATED_LOST_NOTE =
  'Workspace was recreated; files from before were not kept (the provider lost the workspace)';
