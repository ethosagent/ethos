// What a read lease hands its reader (plan 08 Task 1.5.2): the key's ledger
// row and, only when that row is `running`, a box that can `exec` and
// `readFile`. Nothing else of the provider is reachable from here, so a
// reader cannot create, restore, hibernate, destroy or write. Built by
// `SandboxLifecycleManager.withReadLease` (manager.ts), the only caller;
// used by `inspect.ts`. Pinned by `__tests__/single-owner.test.ts`
// ("inspect.ts reaches the provider only through a read lease").

import type { ExecChunk, ProviderExecOpts, SandboxProvider } from '@ethosagent/types';
import { handleOfRow } from './box-spec';
import type { SandboxRow } from './ledger-port';

export interface SandboxReadBox {
  /** The key's row (this provider's), or null when there is none. */
  readonly row: SandboxRow | null;
  /** Present only when the row is `running` with a provider id. */
  readonly box?: {
    exec(cmd: string, o: ProviderExecOpts): AsyncIterable<ExecChunk>;
    readFile(path: string): Promise<Uint8Array>;
  };
}

export function readBox(provider: SandboxProvider, row: SandboxRow | null): SandboxReadBox {
  if (row?.state !== 'running' || !row.providerSandboxId) return { row };
  const handle = handleOfRow(row);
  return {
    row,
    box: {
      exec: (cmd, o) => provider.exec(handle, cmd, o),
      readFile: (path) => provider.readFile(handle, path),
    },
  };
}
