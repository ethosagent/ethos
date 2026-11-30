// Contract-kit case `proxy-secret-never-inside` (plan 08 Task 4.3), registered from conformance.ts.
// It runs when `capabilities.credentialProxy` is true. The probe value is `A + B`, two random
// 16-character halves: only A ever enters the box (as the grep pattern), so the filesystem check
// never plants the secret it looks for. Steps:
//   1. create a box with `allowHosts([allowedHost, otherHost])`
//   2. bind one rule: ETHOS_PROBE → allowedHost, header x-ethos-probe, value A+B
//   3. `env` in the box lacks A
//   4. `grep -rlF -e "$H" /workspace /tmp` (H = A, in that exec's env only) exits 1
//   5. fetching allowedHost, the upstream (the fake's echo, or a live echo endpoint that returns
//      the request headers) shows x-ethos-probe: A+B
//   6. fetching otherHost shows no x-ethos-probe
//   7. when the provider hibernates: hibernate, restore, rebind, repeat 5 and 6
//   8. no recorded create or restore spec contains A or B
// The negative controls in `__tests__/conformance-negative.test.ts` prove step 3 catches a bind
// that writes the value into the box's env and step 6 catches a proxy that ignores `hosts`.
// Like conformance.ts, this file calls provider lifecycle methods directly by design
// (`__tests__/single-owner.test.ts` allows it).

import { randomBytes, randomUUID } from 'node:crypto';
import type { EgressPlan, SandboxHandle, SandboxProvider, SandboxSpec } from '@ethosagent/types';
import { collectExec } from './exec-stream';

export interface ConformanceProxyOptions {
  /** A host the rule names; the box may reach it. */
  allowedHost: string;
  /** A host the box may also reach, which the rule does not name. */
  otherHost: string;
  /** Path of an endpoint on both hosts that answers with the request headers. */
  echoPath: string;
}

const half = () => randomBytes(12).toString('base64url').slice(0, 16);

const run = (p: SandboxProvider, h: SandboxHandle, cmd: string, env: Record<string, string> = {}) =>
  collectExec(p.exec(h, cmd, { env }));

/** The `proxy-secret-never-inside` case body; `fail` throws a named conformance error. */
export async function proxySecretNeverInside(
  make: () => SandboxProvider | Promise<SandboxProvider>,
  o: ConformanceProxyOptions,
  base: Omit<SandboxSpec, 'egress' | 'tags' | 'workspaceKey'>,
  fail: (msg: string) => never,
): Promise<void> {
  const box = await make();
  const bindCredentialProxy = box.bindCredentialProxy?.bind(box);
  if (!bindCredentialProxy) fail('credentialProxy is declared but bindCredentialProxy is missing');
  const a = half();
  const b = half();
  const value = `${a}${b}`;
  const egress: EgressPlan = {
    mode: 'allowHosts',
    hosts: [o.allowedHost, o.otherHost],
    honoured: true,
  };
  const workspace = randomUUID();
  const spec: SandboxSpec = {
    ...base,
    workspaceKey: `session:conformance-${workspace}`,
    egress,
    tags: { 'ethos.deployment': `conformance-proxy-${workspace}`, 'ethos.workspace': workspace },
  };
  const specs: SandboxSpec[] = [spec];
  const rules = [{ name: 'ETHOS_PROBE', hosts: [o.allowedHost], header: 'x-ethos-probe', value }];
  let h = await box.create(spec);
  try {
    await bindCredentialProxy(h, egress, rules);
    // 3. not in the box's environment
    if ((await run(box, h, 'env')).stdout.includes(a)) fail('(3) the value is in the box env');
    // 4. not in the box's filesystem (only half the value is ever handed to the box)
    const grep = await run(box, h, 'grep -rlF -e "$ETHOS_PROBE_HALF" /workspace /tmp', {
      ETHOS_PROBE_HALF: a,
    });
    if (grep.code !== 1) fail(`(4) the value is in the box filesystem: ${grep.stdout.trim()}`);
    const fetchBoth = async (when: string) => {
      const allowed = await run(box, h, `curl -sS https://${o.allowedHost}${o.echoPath}`);
      if (!/x-ethos-probe/i.test(allowed.stdout) || !allowed.stdout.includes(value)) {
        fail(`(5${when}) ${o.allowedHost} did not receive the proxied header`);
      }
      const other = await run(box, h, `curl -sS https://${o.otherHost}${o.echoPath}`);
      if (/x-ethos-probe/i.test(other.stdout)) {
        fail(
          `(6${when}) ${o.otherHost} received the proxied header; the rule names only ${o.allowedHost}`,
        );
      }
    };
    await fetchBoth('');
    // 7. a hibernate and restore keep nothing unbound: rebind, then fetch again
    if (box.capabilities.hibernate !== 'none') {
      const mode = box.capabilities.hibernate === 'memory' ? 'memory' : 'filesystem';
      h = (await box.hibernate(h, mode)).handle;
      h = (await box.restore(h, spec)).handle;
      specs.push(spec);
      await bindCredentialProxy(h, egress, rules);
      await fetchBoth(' after restore');
    }
    // 8. the value never rode on a spec
    for (const s of specs) {
      const text = JSON.stringify(s);
      if (text.includes(a) || text.includes(b))
        fail('(8) a create or restore spec carries the value');
    }
  } finally {
    await box.destroy(h).catch(() => {
      // Cleanup is best effort; the case's own result is what counts.
    });
  }
}
