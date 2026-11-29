// Per-workspace-key serialisation and in-flight accounting for the lifecycle
// manager (plan 07 Task 2.4): one promise chain per key, so a create, a
// restore and a hibernate never interleave, and a count of running execs a
// hibernate or destroy drains first.

export class KeyLanes {
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly inFlight = new Map<string, number>();
  private readonly waiters = new Map<string, Array<() => void>>();

  /** Run `fn` after every earlier step for `key`; a failed step does not block later ones. */
  serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    // The chain must survive a failed step; the caller still sees the error.
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(key, tail);
    // Settled and still the key's newest step: nothing waits on it, so the entry goes.
    void tail.then(() => {
      if (this.chains.get(key) === tail) this.chains.delete(key);
    });
    return next;
  }

  count(key: string): number {
    return this.inFlight.get(key) ?? 0;
  }

  enter(key: string): void {
    this.inFlight.set(key, this.count(key) + 1);
  }

  leave(key: string): void {
    const n = this.count(key) - 1;
    if (n > 0) {
      this.inFlight.set(key, n);
      return;
    }
    this.inFlight.delete(key);
    const list = this.waiters.get(key) ?? [];
    this.waiters.delete(key);
    for (const w of list) w();
  }

  /** Resolves once no exec is in flight for `key`. */
  drained(key: string): Promise<void> {
    if (this.count(key) === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const list = this.waiters.get(key) ?? [];
      list.push(resolve);
      this.waiters.set(key, list);
    });
  }
}
