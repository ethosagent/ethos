// Execution — the deployment's single remote target
// (plan/phases/remote-execution-routing.md §6, T7).
//
// STATUS-FIRST, and the status is the probe. The header says whether this
// machine can reach the host that `execution: ssh` personalities run their
// terminal on, right now; the posture line under it says who routes there; the
// `execution.ssh.*` fields sit below as ordinary page-Save `SettingRow`s.
//
// Every state the header can be in is a `ui/FeedbackRow` — the same row the
// chat trail draws (feedback & activity contract §6). No second status
// vocabulary invented for settings, no toast: the outcome resolves the row in
// place and stays (§7). The connection dot beside it is `aria-hidden` and
// carries nothing on its own; the row's glyph and WORD carry the state, which
// is the whole reason a colour-blind operator can read this page.
//
// Not configured is NOT an error. A fresh install has no remote target — that
// is the default, not a fault — so the row is `unrecorded` (`– unrecorded`,
// the row's own reading colour, "neither a tick nor a cross") beside a hollow
// dot, and nothing on this page is red until something actually fails.
//
// `backend_unresolved` is the boot failure seen from here: the ssh backend
// could not be CONSTRUCTED, so no connection was attempted and calling it
// unreachable would blame the network for a deployment fault. The admin status
// panel carries the same fact as its own `--error` row.
//
// `stale_config` is the edit-after-boot state: the fields below have been
// changed and saved, but the backend the tools run on was built at startup and
// still dials the OLD machine. Neither host was contacted, so it is neither
// `ok` nor `failed` — it is `⚠ unverified`, the row's existing word for "no
// verdict was reached", beside the hollow dot that says nothing was dialled.
// The sentence leads with the operationally important half: where tools are
// STILL running.

import { Button, Form, Input, InputNumber, Select, Switch } from 'antd';
import { FeedbackRow } from '../../../components/ui/FeedbackRow';
import { useSshProbe } from '../../../features/settings/api/execution';
import type { RowStatus } from '../../../lib/trail';
import type { rpc } from '../../../rpc';
import { AdvancedBlock } from '../components/advanced';
import { SectionHeading } from '../components/section-heading';
import { SettingRow } from '../components/setting-row';
import { SandboxSection } from './execution-sandbox';
import { VerifierSection } from './execution-verifier';

type ProbeResult = Awaited<ReturnType<typeof rpc.execution.probeSsh>>;
type ProbeState = ProbeResult['result'];

// ---------------------------------------------------------------------------
// Pure view logic — exported so every state is testable without a click
// ---------------------------------------------------------------------------

/** How the connection dot is drawn. The dot is decoration; the word is the
 *  state. `hollow` is a ring with no fill — an absence, never a failure. */
export type DotTone = 'hollow' | 'probing' | 'reachable' | 'unreachable';

export interface ProbeHeaderView {
  status: RowStatus;
  dot: DotTone;
  subject: string;
  result?: string;
  meta?: string;
}

/**
 * The header row for one probe answer. `probing` is a client-side state — the
 * request is in flight — so it is passed separately rather than smuggled into
 * the wire union as a state the server can never return.
 */
export function probeHeaderView(state: ProbeState | undefined, probing: boolean): ProbeHeaderView {
  if (probing) {
    return {
      status: 'running',
      dot: 'probing',
      subject: 'ssh',
      result:
        state && state.state !== 'not_configured'
          ? `Testing ${state.target}…`
          : 'Testing connection…',
    };
  }
  if (!state) {
    // Before the first answer lands. Not a failure and not an absence of a
    // target — just nothing known yet, which is what `–` says.
    return { status: 'unrecorded', dot: 'hollow', subject: 'ssh', result: 'Reading config…' };
  }
  switch (state.state) {
    case 'not_configured':
      return {
        status: 'unrecorded',
        dot: 'hollow',
        subject: 'ssh',
        result: 'Not configured — add a host below',
      };
    case 'reachable':
      return {
        status: 'ok',
        dot: 'reachable',
        subject: state.target,
        meta: `${state.latencyMs} ms`,
      };
    case 'unreachable':
      // VERBATIM. `Permission denied (publickey)` and `Connection timed out`
      // need different fixes and only the real line says which, so nothing here
      // summarises, re-words or sentence-cases it.
      return { status: 'failed', dot: 'unreachable', subject: state.target, result: state.error };
    case 'backend_unresolved':
      return {
        status: 'failed',
        dot: 'unreachable',
        subject: state.target,
        // The plan's boot-failure sentence, plus the reason. No connection was
        // attempted, so this must never read as `unreachable`.
        result: `Execution backend ssh failed to resolve — ${state.error}`,
      };
    case 'stale_config':
      return {
        status: 'unverified',
        dot: 'hollow',
        // `ssh`, not a host: naming one would imply it was the one contacted,
        // and neither was. The sentence names both, and says which is live.
        subject: 'ssh',
        result:
          `Tools still run on ${state.activeTarget} — configuration changed to ${state.target} ` +
          'since this process started. Restart to apply. Neither host was contacted.',
      };
  }
}

/** `ssh — used by: remote-hands`, or the honest absence of a consumer. */
export function postureLine(usedBy: readonly string[]): string {
  if (usedBy.length === 0) return 'ssh — used by: no personality declares execution: ssh';
  return `ssh — used by: ${usedBy.join(', ')}`;
}

// ---------------------------------------------------------------------------

export function ExecutionPane() {
  const probe = useSshProbe();
  const probing = probe.isFetching;
  const view = probeHeaderView(probe.data?.result, probing);

  return (
    <>
      <SectionHeading id="status">status</SectionHeading>
      <div className="settings-execution-header">
        <div className="settings-execution-header-status">
          <div className="settings-execution-anchor">
            <span
              className={`settings-execution-dot settings-execution-dot--${view.dot}`}
              aria-hidden="true"
            />
            <FeedbackRow
              status={view.status}
              subject={view.subject}
              {...(view.result ? { result: view.result } : {})}
              {...(view.meta ? { meta: view.meta } : {})}
            />
          </div>
          <div className="settings-execution-posture">{postureLine(probe.data?.usedBy ?? [])}</div>
        </div>
        <div className="settings-execution-header-action">
          <Button
            type="primary"
            disabled={probing}
            onClick={() => void probe.refetch()}
            style={{ minHeight: 44 }}
            className="settings-execution-test"
          >
            {probing ? 'Testing…' : 'Test connection'}
          </Button>
        </div>
      </div>
      {probe.error ? (
        <FeedbackRow
          status="failed"
          subject="execution.probeSsh"
          result={(probe.error as Error).message}
        />
      ) : null}

      <SectionHeading id="remote-target">remote target</SectionHeading>
      <div className="settings-execution-help">
        One target per deployment. A personality routes to it by declaring{' '}
        <span className="settings-execution-mono">execution: ssh</span>; without a host here, that
        personality has nowhere to run. Authentication is a key <em>path</em> or a running ssh-agent
        — no passphrase is stored.
      </div>

      <SettingRow
        label="Remote host"
        formName="executionSsh.host"
        help="Hostname or IP of the machine remote commands run on (execution.ssh.host). Blank = no remote execution on this deployment."
      >
        <Form.Item name={['executionSsh', 'host']} style={{ marginBottom: 0 }}>
          <Input placeholder="build-01.internal" />
        </Form.Item>
      </SettingRow>

      <SettingRow
        label="Remote user"
        formName="executionSsh.user"
        help="Account to connect as (execution.ssh.user). Blank = ssh's own default, which is your local username."
      >
        <Form.Item name={['executionSsh', 'user']} style={{ marginBottom: 0 }}>
          <Input placeholder="deploy" />
        </Form.Item>
      </SettingRow>

      <SettingRow
        label="Remote port"
        formName="executionSsh.port"
        help="TCP port sshd listens on (execution.ssh.port). Blank = 22."
      >
        <Form.Item name={['executionSsh', 'port']} style={{ marginBottom: 0 }}>
          <InputNumber min={1} max={65535} precision={0} style={{ width: '100%' }} />
        </Form.Item>
      </SettingRow>

      <SettingRow
        label="Identity file"
        formName="executionSsh.identityFile"
        help="Path to the private key ssh should use (execution.ssh.identityFile). Blank = whatever a running ssh-agent offers. The path is stored, never the key."
      >
        <Form.Item name={['executionSsh', 'identityFile']} style={{ marginBottom: 0 }}>
          <Input placeholder="~/.ssh/id_ed25519" />
        </Form.Item>
      </SettingRow>

      <SettingRow
        label="Remote working directory"
        formName="executionSsh.remoteWorkdir"
        help="Directory remote commands start in (execution.ssh.remoteWorkdir). Blank = the remote login directory. This machine's working directory is never sent."
      >
        <Form.Item name={['executionSsh', 'remoteWorkdir']} style={{ marginBottom: 0 }}>
          <Input placeholder="/srv/work" />
        </Form.Item>
      </SettingRow>

      <AdvancedBlock>
        <SettingRow
          label="Known-hosts file"
          formName="executionSsh.knownHostsFile"
          help="Host-key store for this target (execution.ssh.knownHostsFile). Blank = ssh's own default."
        >
          <Form.Item name={['executionSsh', 'knownHostsFile']} style={{ marginBottom: 0 }}>
            <Input placeholder="~/.ssh/known_hosts_ethos" />
          </Form.Item>
        </SettingRow>
        <SettingRow
          label="Host-key checking"
          formName="executionSsh.strictHostKeys"
          help="StrictHostKeyChecking for this target (execution.ssh.strictHostKeys). accept-new trusts a first-seen key and refuses a changed one; yes refuses anything not already known."
        >
          <Form.Item name={['executionSsh', 'strictHostKeys']} style={{ marginBottom: 0 }}>
            <Select
              allowClear
              placeholder="Backend default"
              options={[
                { value: 'accept-new', label: 'accept-new' },
                { value: 'yes', label: 'yes' },
              ]}
            />
          </Form.Item>
        </SettingRow>
      </AdvancedBlock>

      <SandboxSection />

      <VerifierSection />

      <SectionHeading id="desktop">desktop</SectionHeading>
      <div className="settings-execution-help">
        A Docker desktop the agent can see and click, with a live view and take-over in chat. Off by
        default. This is the computer-use desktop, not the Ethos desktop app.
      </div>

      <SettingRow
        label="Desktop enabled"
        formName="desktop.enabled"
        help="Register the desktop_* tools (desktop.enabled, default off). Needs a digest-pinned image below and Docker on this machine."
      >
        <Form.Item
          name={['desktop', 'enabled']}
          valuePropName="checked"
          style={{ marginBottom: 0 }}
        >
          <Switch />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Desktop image"
        formName="desktop.image"
        help="Digest-pinned image, <image>@sha256:<64 hex digits> (desktop.image). Required when the desktop is enabled; get the digest with docker buildx imagetools inspect."
      >
        <Form.Item name={['desktop', 'image']} style={{ marginBottom: 0 }}>
          <Input placeholder="ghcr.io/ethosagent/desktop@sha256:…" />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Desktop variant"
        formName="desktop.variant"
        help="base is a minimal X session; office adds a browser and office apps (desktop.variant, default base)."
      >
        <Form.Item name={['desktop', 'variant']} style={{ marginBottom: 0 }}>
          <Select
            options={[
              { value: 'base', label: 'base' },
              { value: 'office', label: 'office' },
            ]}
          />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Screen width"
        formName="desktop.resolution.width"
        help="Pixels, 640 to 1920 (desktop.resolution.width, default 1280)."
      >
        <Form.Item name={['desktop', 'resolution', 'width']} style={{ marginBottom: 0 }}>
          <InputNumber min={640} max={1920} precision={0} style={{ width: '100%' }} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Screen height"
        formName="desktop.resolution.height"
        help="Pixels, 480 to 1080 (desktop.resolution.height, default 800)."
      >
        <Form.Item name={['desktop', 'resolution', 'height']} style={{ marginBottom: 0 }}>
          <InputNumber min={480} max={1080} precision={0} style={{ width: '100%' }} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Desktop network"
        formName="desktop.network"
        help="none gives the desktop no network; proxy routes it through the egress proxy (desktop.network, default none)."
      >
        <Form.Item name={['desktop', 'network']} style={{ marginBottom: 0 }}>
          <Select
            options={[
              { value: 'none', label: 'none' },
              { value: 'proxy', label: 'proxy' },
            ]}
          />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Idle timeout (minutes)"
        formName="desktop.idleTimeoutMin"
        help="Stop the container after this long idle (desktop.idleTimeoutMin, default 20)."
      >
        <Form.Item name={['desktop', 'idleTimeoutMin']} style={{ marginBottom: 0 }}>
          <InputNumber min={1} max={1440} precision={0} style={{ width: '100%' }} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Steps per run"
        formName="desktop.maxStepsPerRun"
        help="Step budget for one agent run (desktop.maxStepsPerRun, default 80)."
      >
        <Form.Item name={['desktop', 'maxStepsPerRun']} style={{ marginBottom: 0 }}>
          <InputNumber min={1} max={1000} precision={0} style={{ width: '100%' }} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Minutes per run"
        formName="desktop.maxRunMinutes"
        help="Time budget for one agent run (desktop.maxRunMinutes, default 30)."
      >
        <Form.Item name={['desktop', 'maxRunMinutes']} style={{ marginBottom: 0 }}>
          <InputNumber min={1} max={1440} precision={0} style={{ width: '100%' }} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Take-over wait (ms)"
        formName="desktop.takeover.waitMs"
        help="How long an agent call waits while a person holds the desktop (desktop.takeover.waitMs, default 600000)."
      >
        <Form.Item name={['desktop', 'takeover', 'waitMs']} style={{ marginBottom: 0 }}>
          <InputNumber min={1000} max={86400000} precision={0} style={{ width: '100%' }} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Record frames"
        formName="desktop.recording.frames"
        help="Write a PNG frame per step, used by Replay (desktop.recording.frames, default on)."
      >
        <Form.Item
          name={['desktop', 'recording', 'frames']}
          valuePropName="checked"
          style={{ marginBottom: 0 }}
        >
          <Switch />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Keep frames for (days)"
        formName="desktop.recording.retainDays"
        help="How long recorded frames are kept (desktop.recording.retainDays, default 14)."
      >
        <Form.Item name={['desktop', 'recording', 'retainDays']} style={{ marginBottom: 0 }}>
          <InputNumber min={1} max={3650} precision={0} style={{ width: '100%' }} />
        </Form.Item>
      </SettingRow>

      <AdvancedBlock>
        <SettingRow
          label="Native computer-use tools"
          formName="desktop.native"
          help="auto uses a provider's own computer-use tool when the model has one; off always uses the desktop_* tools (desktop.native, default off)."
        >
          <Form.Item name={['desktop', 'native']} style={{ marginBottom: 0 }}>
            <Select
              options={[
                { value: 'auto', label: 'auto' },
                { value: 'off', label: 'off' },
              ]}
            />
          </Form.Item>
        </SettingRow>
        <SettingRow
          label="Memory limit (MB)"
          formName="desktop.limits.memoryMb"
          help="Container memory cap (desktop.limits.memoryMb, default 2048)."
        >
          <Form.Item name={['desktop', 'limits', 'memoryMb']} style={{ marginBottom: 0 }}>
            <InputNumber min={256} max={262144} precision={0} style={{ width: '100%' }} />
          </Form.Item>
        </SettingRow>
        <SettingRow
          label="CPU limit"
          formName="desktop.limits.cpus"
          help="Container CPU cap, may be fractional (desktop.limits.cpus, default 2)."
        >
          <Form.Item name={['desktop', 'limits', 'cpus']} style={{ marginBottom: 0 }}>
            <InputNumber min={0.25} max={128} style={{ width: '100%' }} />
          </Form.Item>
        </SettingRow>
        <SettingRow
          label="Shared memory (MB)"
          formName="desktop.limits.shmMb"
          help="Container /dev/shm size (desktop.limits.shmMb, default 512)."
        >
          <Form.Item name={['desktop', 'limits', 'shmMb']} style={{ marginBottom: 0 }}>
            <InputNumber min={64} max={65536} precision={0} style={{ width: '100%' }} />
          </Form.Item>
        </SettingRow>
        <SettingRow
          label="Process limit"
          formName="desktop.limits.pids"
          help="Container pid cap (desktop.limits.pids, default 512)."
        >
          <Form.Item name={['desktop', 'limits', 'pids']} style={{ marginBottom: 0 }}>
            <InputNumber min={32} max={65536} precision={0} style={{ width: '100%' }} />
          </Form.Item>
        </SettingRow>
        <SettingRow
          label="Settle poll (ms)"
          formName="desktop.settle.pollMs"
          help="How often to compare frames while waiting for the screen to settle (desktop.settle.pollMs, default 100). Must not exceed the deadline."
        >
          <Form.Item name={['desktop', 'settle', 'pollMs']} style={{ marginBottom: 0 }}>
            <InputNumber min={20} max={1000} precision={0} style={{ width: '100%' }} />
          </Form.Item>
        </SettingRow>
        <SettingRow
          label="Settle deadline (ms)"
          formName="desktop.settle.maxMs"
          help="Longest wait for the screen to settle after an action (desktop.settle.maxMs, default 2000)."
        >
          <Form.Item name={['desktop', 'settle', 'maxMs']} style={{ marginBottom: 0 }}>
            <InputNumber min={100} max={10000} precision={0} style={{ width: '100%' }} />
          </Form.Item>
        </SettingRow>
        <SettingRow
          label="Screenshots kept"
          formName="desktop.context.keepScreenshots"
          help="Screenshots kept in the model's context after aging (desktop.context.keepScreenshots, default 3). Must be below the ceiling."
        >
          <Form.Item name={['desktop', 'context', 'keepScreenshots']} style={{ marginBottom: 0 }}>
            <InputNumber min={1} max={50} precision={0} style={{ width: '100%' }} />
          </Form.Item>
        </SettingRow>
        <SettingRow
          label="Screenshot ceiling"
          formName="desktop.context.ceiling"
          help="Screenshots in context before the oldest are dropped (desktop.context.ceiling, default 6)."
        >
          <Form.Item name={['desktop', 'context', 'ceiling']} style={{ marginBottom: 0 }}>
            <InputNumber min={2} max={100} precision={0} style={{ width: '100%' }} />
          </Form.Item>
        </SettingRow>
        <SettingRow
          label="Record video"
          formName="desktop.recording.video"
          help="Reserved: the key is accepted, but no video is written until the ffmpeg path ships (desktop.recording.video, default off)."
        >
          <Form.Item
            name={['desktop', 'recording', 'video']}
            valuePropName="checked"
            style={{ marginBottom: 0 }}
          >
            <Switch />
          </Form.Item>
        </SettingRow>
      </AdvancedBlock>
    </>
  );
}
