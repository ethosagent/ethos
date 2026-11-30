// Hibernate a set of keys with bounded concurrency inside a time budget: the
// body of `SandboxLifecycleManager.hibernateAll` (manager.ts), which picks the
// keys and supplies `hibernate`, so every provider call still goes through
// the manager. Pinned by `__tests__/manager.test.ts` ("hibernateAll").

export async function hibernateKeys(
  keys: readonly string[],
  hibernate: (key: string) => Promise<boolean>,
  opts: { concurrency: number; budgetMs: number; onPending: (key: string) => void },
): Promise<{ hibernated: string[]; pending: string[] }> {
  const done = new Set<string>();
  const queue = [...keys];
  const worker = async () => {
    for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
      if (await hibernate(key)) done.add(key);
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<void>((r) => {
    timer = setTimeout(r, opts.budgetMs);
    timer.unref?.();
  });
  const limit = Math.max(1, opts.concurrency);
  await Promise.race([Promise.all(Array.from({ length: limit }, worker)), budget]);
  if (timer) clearTimeout(timer);
  const pending = keys.filter((k) => !done.has(k));
  for (const key of pending) opts.onPending(key);
  return { hibernated: keys.filter((k) => done.has(k)), pending };
}
