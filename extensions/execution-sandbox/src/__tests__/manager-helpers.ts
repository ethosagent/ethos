// Shared fixtures for the manager and backend tests (not a test file itself).
import type { SandboxHandle, SandboxProvider } from '@ethosagent/types';
import { SandboxLifecycleManager, type SandboxManagerOptions } from '../manager';
import {
  createFakeSandboxProvider,
  createMemoryLedger,
  type FakeSandboxOptions,
  type FakeSandboxProvider,
} from '../testing';

export interface Clock {
  now: number;
  fn: () => number;
}

export function clock(start = 1_000_000): Clock {
  const c: Clock = { now: start, fn: () => c.now };
  return c;
}

export const BASE_SPEC: SandboxManagerOptions['spec'] = {
  template: 'base',
  cpu: 2,
  memoryMb: 4096,
  egress: { mode: 'block', honoured: true },
  backstopIdleMs: 600_000,
};

export function setup(
  fakeOpts: Partial<FakeSandboxOptions> = {},
  over: Partial<SandboxManagerOptions> = {},
) {
  const c = clock();
  const fake = createFakeSandboxProvider({ mode: 'memory', clock: c.fn, ...fakeOpts });
  const ledger = over.ledger ?? createMemoryLedger();
  const lost: Array<[string, string]> = [];
  const manager = new SandboxLifecycleManager({
    provider: fake,
    ledger,
    spec: BASE_SPEC,
    processHolder: 'process:1:boot',
    clock: c.fn,
    onLost: (key, reason) => lost.push([key, reason]),
    ...over,
  });
  return { c, fake, ledger, manager, lost };
}

export const lifecycleCalls = (fake: FakeSandboxProvider) =>
  fake.calls.filter((x) =>
    ['create', 'hibernate', 'restore', 'destroy', 'snapshot'].includes(x.method),
  );

/** A provider whose `exec` waits on a gate and whose `hibernate` can hang for chosen ids. */
export function gated(inner: FakeSandboxProvider) {
  let open: () => void = () => undefined;
  let gate = new Promise<void>((r) => {
    open = r;
  });
  const hang = new Set<string>();
  const provider: SandboxProvider = {
    ...inner,
    capabilities: inner.capabilities,
    exec(h, cmd, o) {
      return (async function* () {
        await gate;
        yield* inner.exec(h, cmd, o);
      })();
    },
    hibernate(h: SandboxHandle, mode) {
      if (hang.has(h.providerId)) return new Promise(() => undefined);
      return inner.hibernate(h, mode);
    },
  };
  return {
    provider,
    hang,
    release: () => open(),
    reset: () => {
      gate = new Promise<void>((r) => {
        open = r;
      });
    },
  };
}
