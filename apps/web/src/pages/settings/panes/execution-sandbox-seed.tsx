// Settings > Execution > Sandbox: workloads, git seeding and provider metrics
// (plan 08-sandbox-providers Tasks 1.3, 1.4, 1.6).
//
// `execution.sandbox.workloads` and `execution.sandbox.seed.*` are ordinary page-Save rows that
// apply at gateway restart. The clone token is write-only like the E2B key: a password input that
// never holds the stored value (its redacted preview is the placeholder), blank keeps it, "Remove
// token" sends null, which deletes the line and its vault entry (`execution/sandbox/git_token`).
// The reuse toggle is disabled when the selected provider cannot snapshot or hibernate
// (`sandboxControlState`). The metrics table is the same per-provider numbers `ethos sandbox ls
// --json` and `ethos doctor` print, served by `execution.sandboxProviders`.

import { SandboxSeedDepth, SandboxWorkloadKinds } from '@ethosagent/web-contracts';
import { Button, Form, Input, InputNumber, Select, Switch, Table } from 'antd';
import { SettingRow } from '../components/setting-row';
import type { FormShape } from '../lib/form-shape';
import { type SandboxProviderView, sandboxMetricsRows } from '../lib/sandbox';

const NO_BOTTOM = { marginBottom: 0 } as const;
const TOKEN = ['executionSandbox', 'seed', 'tokenSecret'] as const;

const WORKLOAD_LABELS: Record<(typeof SandboxWorkloadKinds)[number], string> = {
  goals: 'goals',
  evals: 'evals',
  jobs: 'background jobs',
  chat: 'chat sessions',
};

export function WorkloadsRow() {
  return (
    <SettingRow
      label="Work that runs in a sandbox"
      formName="executionSandbox.workloads"
      help="Which work of a sandbox personality runs in its cloud sandbox (execution.sandbox.workloads, default all four). Anything not listed runs on the personality's normal backend. Applies at gateway restart."
    >
      <Form.Item name={['executionSandbox', 'workloads']} style={NO_BOTTOM}>
        <Select
          mode="multiple"
          options={SandboxWorkloadKinds.map((k) => ({ value: k, label: WORKLOAD_LABELS[k] }))}
        />
      </Form.Item>
    </SettingRow>
  );
}

export function SeedSection({ reuseDisabled }: { reuseDisabled: boolean }) {
  const form = Form.useFormInstance<FormShape>();
  const token = Form.useWatch([...TOKEN], form);
  const preview = Form.useWatch(['executionSandbox', 'seed', 'tokenSecretPreview'], form);
  const removed = token === null;

  return (
    <>
      <div className="settings-execution-help">
        Seed each new workspace from git: the first one clones, later ones on the same commit start
        from a snapshot. The token is stored in the secret vault and only reaches the clone command.
        E2B seed snapshots never expire on the provider side; Ethos stops reusing them after
        snapshotTtlHours, delete them in the E2B dashboard.
      </div>
      <SettingRow
        label="Seed repository URL"
        formName="executionSandbox.seed.url"
        help="https://, ssh:// or user@host:path, never with credentials in it (execution.sandbox.seed.git.url). Blank = no seeding. Applies at gateway restart."
      >
        <Form.Item name={['executionSandbox', 'seed', 'url']} style={NO_BOTTOM}>
          <Input placeholder="https://github.com/acme/app.git" />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Seed branch or commit"
        formName="executionSandbox.seed.ref"
        help="A branch, tag or 40-hex commit (execution.sandbox.seed.git.ref, default main). Applies at gateway restart."
      >
        <Form.Item name={['executionSandbox', 'seed', 'ref']} style={NO_BOTTOM}>
          <Input placeholder="main" />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Seed clone depth"
        formName="executionSandbox.seed.depth"
        help="Commits fetched (execution.sandbox.seed.git.depth, 1 to 1000, default 1). Applies at gateway restart."
      >
        <Form.Item name={['executionSandbox', 'seed', 'depth']} style={NO_BOTTOM}>
          <InputNumber
            min={SandboxSeedDepth.min}
            max={SandboxSeedDepth.max}
            precision={0}
            style={{ width: '100%' }}
          />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Seed clone token"
        formName="executionSandbox.seed.tokenSecret"
        help={
          removed
            ? 'Will be removed on save, along with its stored value.'
            : 'Write-only (execution.sandbox.seed.git.tokenSecret). Leave blank to keep the stored token; type to replace it. Applies at gateway restart.'
        }
      >
        {removed ? (
          <Button onClick={() => form.setFieldValue([...TOKEN], '')}>Undo remove</Button>
        ) : (
          <div style={{ display: 'flex', gap: 8 }}>
            <Form.Item name={['executionSandbox', 'seed', 'tokenSecret']} style={NO_BOTTOM}>
              <Input.Password autoComplete="new-password" placeholder={preview ?? 'ghp_…'} />
            </Form.Item>
            {preview ? (
              <Button danger onClick={() => form.setFieldValue([...TOKEN], null)}>
                Remove token
              </Button>
            ) : null}
          </div>
        )}
      </SettingRow>
      <SettingRow
        label="Reuse seed snapshots"
        formName="executionSandbox.seed.reuseSnapshot"
        help={
          reuseDisabled
            ? 'Disabled: this provider cannot snapshot a box, so every workspace clones (execution.sandbox.seed.reuseSnapshot).'
            : 'Start a workspace from a snapshot taken at the same commit instead of cloning again (execution.sandbox.seed.reuseSnapshot, default on). Applies at gateway restart.'
        }
      >
        <Form.Item
          name={['executionSandbox', 'seed', 'reuseSnapshot']}
          valuePropName="checked"
          style={NO_BOTTOM}
        >
          <Switch disabled={reuseDisabled} />
        </Form.Item>
      </SettingRow>
    </>
  );
}

export function SandboxMetrics({ providers }: { providers: readonly SandboxProviderView[] }) {
  if (providers.length === 0) return null;
  return (
    <>
      <div className="settings-execution-help">
        Workspaces per provider, from the sandbox ledger. Restore is p50 / p95 (count). A downgrade
        is a memory hibernate that kept only files, or a restore that lost its processes.
      </div>
      <Table
        size="small"
        rowKey="name"
        pagination={false}
        dataSource={sandboxMetricsRows(providers)}
        columns={[
          { title: 'Provider', dataIndex: 'name' },
          { title: 'Workspaces', dataIndex: 'workspaces' },
          { title: 'Restore', dataIndex: 'restore' },
          { title: 'Pause refusals', dataIndex: 'pauseRefusals' },
          { title: 'Downgrades', dataIndex: 'downgrades' },
          { title: 'Seed snapshots', dataIndex: 'seedSnapshots' },
        ]}
      />
    </>
  );
}
