import { os } from './context';

// Sandboxes namespace (plan 08 Task 1.5.4, S17): one service call per handler
// (`web-api-rpc-is-thin`). The logic is packages/wiring/src/sandbox-admin.ts,
// shared with `ethos sandbox` and `ethos doctor`.
//
// Auth posture: deliberately ABSENT from `dual-auth.ts`'s `SCOPE_MAP`, like
// `execution` and `goals`: with no entry, `dualAuth` refuses the whole
// namespace to a Bearer caller before a handler runs, so `hibernate` and
// `destroy` (and the read-only peek into a box) need the signed-in web
// operator's cookie, the same gate as `goals.steer`. Pinned by
// `__tests__/routes/sandboxes-rpc.test.ts` ("a Bearer key is refused").

export const sandboxesRouter = {
  list: os.sandboxes.list.handler(({ context }) => context.sandboxes.list()),
  get: os.sandboxes.get.handler(({ input, context }) => context.sandboxes.get(input.key)),
  activityTail: os.sandboxes.activityTail.handler(({ input, context }) =>
    context.sandboxes.activityTail(input.key, input.n),
  ),
  inspect: os.sandboxes.inspect.handler(({ input, context }) => context.sandboxes.inspect(input)),
  hibernate: os.sandboxes.hibernate.handler(({ input, context }) =>
    context.sandboxes.hibernate(input.key),
  ),
  destroy: os.sandboxes.destroy.handler(({ input, context }) =>
    context.sandboxes.destroy(input.key, input.force === true),
  ),
  reapDryRun: os.sandboxes.reapDryRun.handler(({ context }) => context.sandboxes.reapDryRun()),
  health: os.sandboxes.health.handler(({ context }) => context.sandboxes.health()),
};
