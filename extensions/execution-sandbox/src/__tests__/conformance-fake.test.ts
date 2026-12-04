// The contract kit over the fake provider in all three modes, with and
// without snapshots, with a seed (fake git remote) and a token (plan 08 S6,
// Task 0.9). Every non-live case runs; live cases are skipped by design.
import { runSandboxProviderConformance } from '../conformance';
import { fakeFactory, seedFixture } from './conformance-fixtures';

for (const mode of ['memory', 'filesystem', 'none'] as const) {
  for (const snapshot of [true, false]) {
    runSandboxProviderConformance(
      fakeFactory({ mode, snapshot }),
      { live: false, seed: seedFixture() },
      `fake mode=${mode} snapshot=${snapshot}`,
    );
  }
}

runSandboxProviderConformance(
  fakeFactory({ mode: 'filesystem', resumeIdentity: 'new', stdin: false, egress: 'cidr' }),
  { live: false, seed: seedFixture() },
  'fake resumeIdentity=new stdin=false egress=cidr',
);

// Wave 4: `proxy-secret-never-inside` over the fake's provider-side proxy, in all three modes.
for (const mode of ['memory', 'filesystem', 'none'] as const) {
  runSandboxProviderConformance(
    fakeFactory({ mode, credentialProxy: true }),
    { live: false },
    `fake mode=${mode} credentialProxy`,
  );
}

// Sandbox closeout T10: `snapshot-delete-idempotent` and `restore-applies-changed-egress`.
for (const mode of ['memory', 'filesystem'] as const) {
  runSandboxProviderConformance(
    fakeFactory({ mode, snapshot: true, deleteSnapshot: true, credentialProxy: true }),
    { live: false, fakeNetwork: true },
    `fake mode=${mode} deleteSnapshot fakeNetwork`,
  );
}
