// Settings > Execution > Sandbox (plan 08-sandbox-providers Task 0.10, S15).
//
// Every Wave 0 key is an ordinary page-Save row: `config.get` / `config.update` carry the
// `executionSandbox` block and `formName` is the dotted path. Controls the selected provider
// cannot honour are DISABLED from its declared capabilities (`execution.sandboxProviders`), not
// hidden, and say why. Credentials are write-only: the env value field is a password input that
// never holds the stored value; the stored one shows only as a redacted preview placeholder.
// The per-personality provider is edited on the personality's Execution tab.

import {
  SandboxActivityBufferLines,
  SandboxBounds,
  SandboxEnvNameRegex,
  SandboxMaxCostUsd,
  SandboxProviderFields,
} from '@ethosagent/web-contracts';
import { Alert, Button, Form, Input, InputNumber, Select, Typography } from 'antd';
import { useState } from 'react';
import { useSandboxProviders } from '../../../features/settings/api/execution';
import { SectionHeading } from '../components/section-heading';
import { SettingRow } from '../components/setting-row';
import type { FormShape } from '../lib/form-shape';
import { sandboxControlState, sandboxProviderOption } from '../lib/sandbox';
import { ProviderSection } from './execution-sandbox-provider';
import { SandboxProxyRows } from './execution-sandbox-proxy';
import { SandboxMetrics, SeedSection, WorkloadsRow } from './execution-sandbox-seed';
import { SandboxTrustRows } from './execution-sandbox-trust';

const B = SandboxBounds;
const NO_BOTTOM = { marginBottom: 0 } as const;

function EnvRows() {
  const form = Form.useFormInstance<FormShape>();
  const env = Form.useWatch(['executionSandbox', 'env'], form) ?? {};
  const previews = Form.useWatch(['executionSandbox', 'envPreviews'], form) ?? {};
  const [newName, setNewName] = useState('');
  const [newValue, setNewValue] = useState('');
  const nameError = newName !== '' && !SandboxEnvNameRegex.test(newName);

  const add = () => {
    if (!SandboxEnvNameRegex.test(newName) || newValue === '') return;
    form.setFieldValue(['executionSandbox', 'env', newName], newValue);
    setNewName('');
    setNewValue('');
  };

  return (
    <>
      {Object.keys(env)
        .sort()
        .map((name) => {
          const removed = env[name] === null;
          return (
            <SettingRow
              key={name}
              label={name}
              formName="executionSandbox.env.<NAME>"
              help={
                removed
                  ? 'Will be removed on save, along with its stored value.'
                  : 'Write-only. Leave blank to keep the stored value; type to replace it.'
              }
            >
              {removed ? (
                <Button onClick={() => form.setFieldValue(['executionSandbox', 'env', name], '')}>
                  Undo remove
                </Button>
              ) : (
                <div style={{ display: 'flex', gap: 8 }}>
                  <Form.Item name={['executionSandbox', 'env', name]} style={NO_BOTTOM}>
                    <Input.Password
                      autoComplete="new-password"
                      placeholder={previews[name] ?? 'stored'}
                    />
                  </Form.Item>
                  <Button
                    danger
                    onClick={() => form.setFieldValue(['executionSandbox', 'env', name], null)}
                  >
                    Remove
                  </Button>
                </div>
              )}
            </SettingRow>
          );
        })}
      <div className="settings-row">
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', width: '100%' }}>
          <Input
            aria-label="New variable name"
            placeholder="GITHUB_TOKEN"
            value={newName}
            status={nameError ? 'error' : undefined}
            onChange={(e) => setNewName(e.target.value)}
            style={{ width: 220, fontFamily: 'Geist Mono, monospace' }}
          />
          <Input.Password
            aria-label="New variable value"
            autoComplete="new-password"
            placeholder="value (stored in the secret vault)"
            value={newValue}
            onChange={(e) => setNewValue(e.target.value)}
            style={{ width: 280 }}
          />
          <Button onClick={add} disabled={!SandboxEnvNameRegex.test(newName) || newValue === ''}>
            Add variable
          </Button>
        </div>
        {nameError ? (
          <Typography.Text type="danger" style={{ fontSize: 12 }}>
            Use UPPER_SNAKE_CASE: letters, digits and underscores, not starting with a digit.
          </Typography.Text>
        ) : null}
      </div>
    </>
  );
}

export function SandboxSection() {
  const form = Form.useFormInstance<FormShape>();
  const providers = useSandboxProviders();
  const selected = Form.useWatch(['executionSandbox', 'provider'], form);
  const overrides = Form.useWatch(['executionSandbox', 'for'], form) ?? {};
  const chosen = providers.data?.find((p) => p.name === selected);
  const state = sandboxControlState(chosen);
  const unavailable = chosen !== undefined && !chosen.available;
  const overrideList = Object.entries(overrides);
  const providerSettings = Form.useWatch(['executionSandbox', 'providerSettings'], form) ?? {};

  return (
    <>
      <SectionHeading id="sandbox">sandbox</SectionHeading>
      <div className="settings-execution-help">
        Run a personality's tools in a cloud sandbox instead of over ssh. Choose a provider and its
        policy here; a personality opts in on its own Execution tab. Provider credentials are stored
        in the secret vault, never in config.yaml.
      </div>

      <SettingRow
        label="Remote execution runs on"
        formName="executionSandbox.remote"
        help="Where a personality that declares a remote posture runs (execution.remote, default ssh). Applies at gateway restart."
      >
        <Form.Item name={['executionSandbox', 'remote']} style={NO_BOTTOM}>
          <Select
            options={[
              { value: 'ssh', label: 'ssh target' },
              { value: 'sandbox', label: 'cloud sandbox' },
            ]}
          />
        </Form.Item>
      </SettingRow>

      <SettingRow
        label="Sandbox provider"
        formName="executionSandbox.provider"
        help="The deployment default (execution.sandbox.provider). Blank = none chosen. A personality can override it on its Execution tab."
      >
        <Form.Item name={['executionSandbox', 'provider']} style={NO_BOTTOM}>
          <Select
            allowClear
            placeholder="None chosen"
            loading={providers.isLoading}
            options={(providers.data ?? []).map(sandboxProviderOption)}
          />
        </Form.Item>
      </SettingRow>
      {unavailable ? (
        <Alert
          type="warning"
          showIcon
          message={`${chosen?.name} is not available`}
          description="Its credentials are missing or the provider cannot be reached. Personalities routed to it will refuse to run tools."
          style={{ marginBottom: 12 }}
        />
      ) : null}
      {providers.isError ? (
        <Alert
          type="error"
          showIcon
          message="Could not load the provider list"
          description={providers.error.message}
          style={{ marginBottom: 12 }}
        />
      ) : null}
      {overrideList.length > 0 ? (
        <div className="settings-execution-help">
          Per-personality providers:{' '}
          {overrideList.map(([id, provider]) => `${id} → ${provider}`).join(', ')}. Edit them on
          each personality's Execution tab.
        </div>
      ) : null}

      <SandboxTrustRows />

      <WorkloadsRow />

      <SettingRow
        label="Idle minutes before hibernate"
        formName="executionSandbox.idleMinutes"
        help="A box idle this long is hibernated (execution.sandbox.idleMinutes, 2 to 120, default 5). Applies live."
      >
        <Form.Item name={['executionSandbox', 'idleMinutes']} style={NO_BOTTOM}>
          <InputNumber
            min={B.idleMinutes.min}
            max={B.idleMinutes.max}
            precision={0}
            style={{ width: '100%' }}
          />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Backstop extra minutes"
        formName="executionSandbox.backstopExtraMinutes"
        help={
          state.backstopDisabled
            ? 'Disabled: this provider has no idle backstop of its own, so there is nothing to extend (execution.sandbox.backstopExtraMinutes).'
            : 'Minutes added to the idle time for the provider-side backstop (execution.sandbox.backstopExtraMinutes, 1 to 60, default 5). Applies live.'
        }
      >
        <Form.Item name={['executionSandbox', 'backstopExtraMinutes']} style={NO_BOTTOM}>
          <InputNumber
            min={B.backstopExtraMinutes.min}
            max={B.backstopExtraMinutes.max}
            precision={0}
            disabled={state.backstopDisabled}
            style={{ width: '100%' }}
          />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Keep a finished workspace (hours)"
        formName="executionSandbox.retainHours"
        help="How long a finished workspace is kept before it is destroyed; 0 destroys it at once (execution.sandbox.retainHours, 0 to 8760, default 24). Applies live."
      >
        <Form.Item name={['executionSandbox', 'retainHours']} style={NO_BOTTOM}>
          <InputNumber
            min={B.retainHours.min}
            max={B.retainHours.max}
            precision={0}
            style={{ width: '100%' }}
          />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Snapshot lifetime (hours)"
        formName="executionSandbox.snapshotTtlHours"
        help="How long a snapshot lives (execution.sandbox.snapshotTtlHours, 1 to 8760). Blank = the keep time times 7. Applies live."
      >
        <Form.Item name={['executionSandbox', 'snapshotTtlHours']} style={NO_BOTTOM}>
          <InputNumber
            min={B.snapshotTtlHours.min}
            max={B.snapshotTtlHours.max}
            precision={0}
            style={{ width: '100%' }}
          />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Cost cap per workspace (USD)"
        formName="executionSandbox.maxCostUsd"
        help="A workspace whose compute cost passes this is hibernated and refuses further commands (execution.sandbox.maxCostUsd). Blank = no cap. Applies live."
      >
        <Form.Item name={['executionSandbox', 'maxCostUsd']} style={NO_BOTTOM}>
          <InputNumber min={0.01} max={SandboxMaxCostUsd} style={{ width: '100%' }} />
        </Form.Item>
      </SettingRow>

      <SettingRow
        label="Activity buffer (lines per workspace)"
        formName="executionSandbox.activity.bufferLines"
        help="Output lines the live activity feed keeps per workspace; shrinking trims on the next command (execution.sandbox.activity.bufferLines, 50 to 5000, default 500). Applies live."
      >
        <Form.Item name={['executionSandbox', 'activity', 'bufferLines']} style={NO_BOTTOM}>
          <InputNumber
            min={SandboxActivityBufferLines.min}
            max={SandboxActivityBufferLines.max}
            precision={0}
            style={{ width: '100%' }}
          />
        </Form.Item>
      </SettingRow>

      <SettingRow
        label="Allowed egress hosts"
        formName="executionSandbox.egressAllow"
        help="An operator ceiling: a personality's network allowlist is narrowed to these hosts, never widened (execution.sandbox.egress.allow). Hostnames or *.suffix. Blank = no ceiling."
      >
        <Form.Item name={['executionSandbox', 'egressAllow']} style={NO_BOTTOM}>
          <Select mode="tags" tokenSeparators={[',', ' ']} placeholder="github.com, *.npmjs.org" />
        </Form.Item>
      </SettingRow>
      {state.egressUnhonoured ? (
        <Alert
          type="warning"
          showIcon
          message="This provider cannot allow named hosts"
          description="Its egress control does not carry hostnames, so a personality's allowlist falls back to block-all (honoured: false) until you choose a provider that can."
          style={{ marginBottom: 12 }}
        />
      ) : null}

      <SettingRow
        label="Region"
        formName="executionSandbox.region"
        help={
          state.regionDisabled
            ? 'Disabled: this provider cannot pin a region, and a pin would make it refuse to start (execution.sandbox.region).'
            : 'Pin boxes to a region (execution.sandbox.region). Blank = the provider default.'
        }
      >
        <Form.Item name={['executionSandbox', 'region']} style={NO_BOTTOM}>
          <Input disabled={state.regionDisabled} placeholder="us-east-1" />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Template"
        formName="executionSandbox.template"
        help="The image or template boxes start from (execution.sandbox.template). Blank = the provider default."
      >
        <Form.Item name={['executionSandbox', 'template']} style={NO_BOTTOM}>
          <Input placeholder="base" />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="CPUs"
        formName="executionSandbox.cpu"
        help="Cores per box (execution.sandbox.cpu, 1 to 8, default 2)."
      >
        <Form.Item name={['executionSandbox', 'cpu']} style={NO_BOTTOM}>
          <InputNumber min={B.cpu.min} max={B.cpu.max} precision={0} style={{ width: '100%' }} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Memory (MB)"
        formName="executionSandbox.memoryMb"
        help="Memory per box (execution.sandbox.memoryMb, 512 to 65536, default 4096)."
      >
        <Form.Item name={['executionSandbox', 'memoryMb']} style={NO_BOTTOM}>
          <InputNumber
            min={B.memoryMb.min}
            max={B.memoryMb.max}
            precision={0}
            style={{ width: '100%' }}
          />
        </Form.Item>
      </SettingRow>

      <div className="settings-execution-help">
        Environment variables are injected into each command, never into the box when it is created.
        Values are write-only: only a redacted preview is shown.
      </div>
      <EnvRows />
      <SandboxProxyRows selected={chosen} />
      <SeedSection reuseDisabled={state.seedReuseDisabled} />
      {[...Object.keys(SandboxProviderFields), ...Object.keys(providerSettings)].map((provider) => (
        <ProviderSection
          key={provider}
          provider={provider}
          available={providers.data?.find((p) => p.name === provider)}
          providerSettings={providerSettings}
        />
      ))}
      <SandboxMetrics providers={providers.data ?? []} />
    </>
  );
}
