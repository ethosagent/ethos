// biome-ignore-all lint/suspicious/noTemplateCurlyInString: fs_reach values are
// literal `${self}` / `${shared}` tokens in config.yaml — they resolve at
// AgentLoop construction, not in the registry, so the renderer sees them verbatim.
import { type ExecutionPosture, GUARANTEE_IDS, type PersonalityConfig } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  type CharacterSheetDecisions,
  type CharacterSheetModelFit,
  type CharacterSheetRouting,
  type CharacterSheetScriptSurface,
  renderCharacterSheet,
} from '../character-sheet';

// The character sheet is the SOUL.md "tight character sheet" promise made
// into a real artifact — one Markdown screen that says what a personality
// is, what it has, and what it can reach. `renderCharacterSheet` is the
// single generator both the CLI (`ethos personality show`) and the Web
// Personalities tab render.

const fullConfig: PersonalityConfig = {
  id: 'engineer',
  name: 'Engineer',
  description: 'Terse, code-first agent that writes working code immediately.',
  model: 'claude-sonnet-4-6',
  provider: 'anthropic',
  toolset: ['read_file', 'write_file', 'terminal'],
  mcp_servers: ['github', 'sentry'],
  plugins: ['linear'],
  fs_reach: { read: ['${self}', '${shared}'], write: ['${self}'] },
};

const soulMd =
  '# Engineer\n\nI write working code. That is the primary output.\n\nI read error messages fully before responding.\n';

describe('renderCharacterSheet', () => {
  it('puts the personality id and name in the identity heading', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd);
    expect(sheet).toMatch(/^# engineer — Engineer$/m);
  });

  it('renders the description as the role tagline', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd);
    expect(sheet).toContain('Terse, code-first agent that writes working code immediately.');
  });

  it('renders the first SOUL.md paragraph as role prose and stops there', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd);
    expect(sheet).toContain('I write working code. That is the primary output.');
    expect(sheet).not.toContain('I read error messages fully before responding.');
  });

  it('renders model and provider routing', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd);
    expect(sheet).toContain('claude-sonnet-4-6');
    expect(sheet).toContain('anthropic');
  });

  it('renders an estimated system-prompt token count (§2)', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd);
    expect(sheet).toContain('## Prompt size');
    expect(sheet).toMatch(/Estimated system-prompt tokens: ~\d+/);
  });

  it('renders dreaming off when unset', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd);
    expect(sheet).toContain('Dreaming: off');
  });

  it('renders dreaming on when enabled', () => {
    const config = { ...fullConfig, dreaming: { enable: true, idleMinutes: 60, maxPerDay: 1 } };
    const sheet = renderCharacterSheet(config, soulMd);
    expect(sheet).toContain('Dreaming: on');
  });

  it('renders the memory scope', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd);
    expect(sheet).toMatch(/Memory scope.*personality:engineer/i);
  });

  it('names the shared-room memory enforcer under ## Memory (G-MEM)', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd);
    const memory = sheet.slice(sheet.indexOf('## Memory'));
    expect(memory).toContain(
      '- Shared rooms (group chats, channels): private memory is not read or written — ' +
        'enforced by `resolveTurnAudience` (packages/core/src/agent-loop/audience.ts).',
    );
  });

  it('lists every tool in the toolset', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd);
    expect(sheet).toContain('read_file');
    expect(sheet).toContain('write_file');
    expect(sheet).toContain('terminal');
  });

  it('renders mcp servers, plugins, and fs_reach when present', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd);
    expect(sheet).toContain('github');
    expect(sheet).toContain('sentry');
    expect(sheet).toContain('linear');
    expect(sheet).toContain('${self}');
    expect(sheet).toContain('${shared}');
  });

  it('shows explicit none/default states when optional fields are absent', () => {
    const minimal: PersonalityConfig = { id: 'plain', name: 'Plain' };
    const sheet = renderCharacterSheet(minimal, '# Plain\n\nA plain personality.\n');
    // Absent routing/reach must read as a deliberate default, not a blank.
    expect(sheet).toContain('Model: (engine default)');
    expect(sheet).toContain('Provider: (engine default)');
    expect(sheet).toMatch(/## Toolset\n- \(none\)/);
    expect(sheet).toMatch(/## MCP servers\n- \(none\)/);
    expect(sheet).toMatch(/## Plugins\n- \(none\)/);
    expect(sheet).toMatch(/## Filesystem reach\n- \(default/);
  });

  it('falls back gracefully when SOUL.md is empty', () => {
    const sheet = renderCharacterSheet(fullConfig, '');
    expect(sheet).toMatch(/^# engineer — Engineer$/m);
    expect(sheet).not.toContain('undefined');
  });

  it('renders capabilities when set', () => {
    const config = { ...fullConfig, capabilities: ['triage', 'cost-sensitive'] };
    const sheet = renderCharacterSheet(config, soulMd);
    expect(sheet).toContain('## Capabilities');
    expect(sheet).toContain('- triage');
    expect(sheet).toContain('- cost-sensitive');
  });

  it('renders (none) when capabilities are absent', () => {
    const minimal: PersonalityConfig = { id: 'plain', name: 'Plain' };
    const sheet = renderCharacterSheet(minimal, '# Plain\n\nA plain personality.\n');
    expect(sheet).toContain('## Capabilities');
    expect(sheet).toMatch(/## Capabilities\n- \(none\)/);
  });

  it('renders the Living Soul section for a sectioned soul', () => {
    const livingSoulMd =
      '# Core\nI am the engineer. This never changes.\n\n# Expression\nI write terse, code-first replies.\n\n# Learning Log\n- 2026-06-17T00:00:00.000Z · expr-rev-1 · "tightened tone" · evidence: sessions:3 · prev: expr-rev-1\n';
    const sheet = renderCharacterSheet(fullConfig, livingSoulMd);
    expect(sheet).toContain('## Living Soul');
    expect(sheet).toContain('I write terse, code-first replies.');
    expect(sheet).toContain('expr-rev-1');
    expect(sheet).toContain('tightened tone');
  });

  it('renders no Living Soul section for a flat soul', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd);
    expect(sheet).not.toContain('## Living Soul');
  });
});

describe('renderCharacterSheet — ## Execution section', () => {
  function dockerPosture(extra: Partial<ExecutionPosture> = {}): ExecutionPosture {
    return {
      backend: 'docker',
      networkMode: 'none',
      memoryMb: 256,
      containerized: false,
      mounts: [
        { hostPath: '/Users/me/proj', containerPath: '/Users/me/proj', mode: 'rw' },
        { hostPath: '/etc/ethos/skills', containerPath: '/etc/ethos/skills', mode: 'ro' },
      ],
      scratchPaths: ['/tmp'],
      ...extra,
    };
  }

  it('omits the Execution section when no posture is passed', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd);
    expect(sheet).not.toContain('## Execution');
  });

  it('renders posture, network, memory cap, mounts, scratch, and blast radius', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd, {
      posture: dockerPosture(),
      platform: 'linux',
    });
    expect(sheet).toContain('## Execution');
    expect(sheet).toMatch(/- Posture:\s+docker \(sandboxed\)/);
    expect(sheet).toMatch(/- Network:\s+none/);
    expect(sheet).toMatch(/- Memory cap: 256 MB/);
    expect(sheet).toContain('/Users/me/proj (rw)');
    expect(sheet).toContain('/etc/ethos/skills (ro)');
    expect(sheet).toContain('/tmp (ephemeral scratch, wiped on exit)');
    // A7 — the rw mount roots are the write blast radius.
    expect(sheet).toMatch(/Write blast radius \(A7\): \/Users\/me\/proj/);
  });

  it('relabels ssh posture as remote-host trust, not mount-confined (A3)', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd, {
      posture: { ...dockerPosture(), backend: 'ssh', mounts: [], scratchPaths: [] },
      platform: 'linux',
    });
    expect(sheet).toMatch(/ssh = remote-host trust — NOT mount-confined/);
  });

  it('renders the containerized note for a containerized local posture', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd, {
      posture: {
        backend: 'local',
        networkMode: 'none',
        memoryMb: 256,
        containerized: true,
        mounts: [],
        scratchPaths: [],
      },
      platform: 'linux',
    });
    expect(sheet).toMatch(/Posture:\s+containerized \(local\)/);
    expect(sheet).toMatch(/isolation boundary = the Ethos container/);
    expect(sheet).toMatch(/enforced app-layer only/);
  });

  it('flags a docker posture with no image: exec tools will fail, in the refusal wording', () => {
    const message = 'Docker sandbox has no image configured, so exec tools cannot run.';
    const sheet = renderCharacterSheet(fullConfig, soulMd, {
      posture: dockerPosture({ dockerImageMissing: { message } }),
      platform: 'linux',
    });
    expect(sheet).toContain('- Image:      NOT CONFIGURED — exec tools will fail.');
    expect(sheet).toContain(message);
    expect(sheet).toContain('no execution.docker.image configured — exec tools unavailable');
  });

  it('prints the configured image on a docker posture', () => {
    const image = `node@sha256:${'d'.repeat(64)}`;
    const sheet = renderCharacterSheet(fullConfig, soulMd, {
      posture: dockerPosture({ dockerImage: image }),
      platform: 'linux',
    });
    expect(sheet).toContain(`- Image:      ${image}`);
    expect(sheet).not.toContain('NOT CONFIGURED');
  });

  it('renders the #7 macOS caveat for docker on darwin', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd, {
      posture: dockerPosture(),
      platform: 'darwin',
    });
    expect(sheet).toMatch(/macOS \(#7\)/);
    expect(sheet).toMatch(/NOT a hard security boundary/);
  });

  it('does NOT render the macOS caveat on linux', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd, {
      posture: dockerPosture(),
      platform: 'linux',
    });
    expect(sheet).not.toMatch(/macOS \(#7\)/);
  });

  it('renders the A1 docker-absent decision with a consent option', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd, {
      posture: dockerPosture({
        dockerAbsent: { blocked: true, canInstall: true, canConsentLocal: true },
      }),
      platform: 'linux',
    });
    expect(sheet).toMatch(/Docker required but not running \(A1\)/);
    expect(sheet).toMatch(/run un-sandboxed on host \(explicit consent required\)/);
  });

  it('renders the A1 state without a consent option when local is forbidden', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd, {
      posture: dockerPosture({
        dockerAbsent: {
          blocked: true,
          canInstall: true,
          canConsentLocal: false,
          consentForbiddenReason: 'the constitution forbids the local posture',
        },
      }),
      platform: 'linux',
    });
    expect(sheet).toMatch(/Un-sandboxed consent withheld: the constitution forbids/);
    expect(sheet).not.toMatch(/explicit consent required/);
  });

  it('renders the honest local host-fallback posture (F1) instead of claiming Docker', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd, {
      posture: {
        backend: 'local',
        networkMode: 'none',
        memoryMb: 256,
        containerized: false,
        mounts: [],
        scratchPaths: [],
        hostFallback: { reason: 'docker-disabled' },
      },
      platform: 'linux',
    });
    // The posture line must say it runs un-sandboxed on the host, never "docker".
    expect(sheet).toMatch(/Posture:\s+local \(un-sandboxed — runs on host; Docker unavailable\)/);
    expect(sheet).toMatch(/Host fallback \(F1\)/);
    expect(sheet).toMatch(/Docker execution is disabled in this process/);
    expect(sheet).not.toMatch(/docker \(sandboxed\)/);
  });

  it('renders the honest local host-fallback posture (P2) instead of claiming ssh', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd, {
      posture: {
        backend: 'local',
        networkMode: 'none',
        memoryMb: 256,
        containerized: false,
        mounts: [],
        scratchPaths: [],
        hostFallback: { reason: 'ssh-unavailable' },
      },
      platform: 'linux',
    });
    // Never claims "ssh (remote host)" — says it runs un-sandboxed on the host.
    expect(sheet).toMatch(
      /Posture:\s+local \(un-sandboxed — runs on host; ssh backend unavailable\)/,
    );
    expect(sheet).toMatch(/Host fallback \(P2\)/);
    expect(sheet).toMatch(/no ssh execution backend is wired in this build/);
    expect(sheet).not.toMatch(/ssh \(remote host\)/);
  });

  it('says a target is configured but unnamed rather than letting the line go missing', () => {
    // `backend: 'ssh'` with no `sshTarget` and no refusal means the deployment
    // HAS a target (an unconfigured one always carries `sshRefused`) and this
    // surface simply was not handed the address. Saying nothing would read as
    // "no target".
    const sheet = renderCharacterSheet(fullConfig, soulMd, {
      posture: { ...dockerPosture(), backend: 'ssh', mounts: [], scratchPaths: [] },
      platform: 'linux',
    });
    expect(sheet).toMatch(/ssh target: \(configured, but this surface was not given the address\)/);
  });

  // The two halves of the honesty contract on one line each: what the
  // personality ASKED for, and what this deployment actually resolved. An
  // operator reading only the posture cannot tell a refused `remote`
  // requirement apart from a personality that never wanted to execute.
  it('renders the requirement and the resolved transport as separate lines', () => {
    const refused = renderCharacterSheet(fullConfig, soulMd, {
      posture: {
        ...dockerPosture(),
        backend: 'ssh',
        requirement: 'remote',
        mounts: [],
        scratchPaths: [],
        sshRefused: { reason: 'unconfigured', message: 'execution refused: …' },
      },
      platform: 'linux',
    });
    expect(refused).toMatch(/Required:\s+remote \(another machine/);
    expect(refused).toMatch(/Posture:\s+ssh \(remote host\)/);

    const declaredNone = renderCharacterSheet(fullConfig, soulMd, {
      posture: { ...dockerPosture(), backend: 'none', requirement: 'none' },
      platform: 'linux',
    });
    expect(declaredNone).toMatch(/Required:\s+none \(this personality does not execute\)/);

    // Unstated is rendered explicitly, never as a blank a reader has to guess at.
    const unstated = renderCharacterSheet(fullConfig, soulMd, {
      posture: dockerPosture(),
      platform: 'linux',
    });
    expect(unstated).toMatch(/Required:\s+\(none declared — the deployment chooses\)/);
    expect(unstated).toMatch(/Posture:\s+docker \(sandboxed\)/);
  });

  // A configured target makes the "no ssh backend is wired" note a lie — an ssh
  // posture now routes. The note is the UNCONFIGURED case only.
  it('names the configured ssh target and drops the P2 not-wired note', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd, {
      posture: {
        ...dockerPosture(),
        backend: 'ssh',
        mounts: [],
        scratchPaths: [],
        sshTarget: 'deploy@build-01:2222',
      },
      platform: 'linux',
    });
    expect(sheet).toContain('- ssh target: deploy@build-01:2222');
    expect(sheet).not.toMatch(/no ssh execution backend is wired in this build/);
    expect(sheet).not.toMatch(/Note \(P2\)/);
  });

  // D4 — file tools stay local, terminal goes remote with no path floor. The
  // operator must read this as "an unrestricted shell on another machine".
  it('states the D4 split plainly for a configured ssh posture', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd, {
      posture: {
        ...dockerPosture(),
        backend: 'ssh',
        mounts: [],
        scratchPaths: [],
        sshTarget: 'deploy@build-01:2222',
      },
      platform: 'linux',
    });
    expect(sheet).toMatch(/file tools operate on THIS host/);
    expect(sheet).toMatch(/terminal runs on the remote/);
    expect(sheet).toMatch(/NO path floor — an unrestricted shell on another machine/);
  });

  // `formatSshTarget` prints only what the operator configured; the sheet must
  // not decorate it with a default port they never set.
  it('renders a portless ssh target without inventing :22', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd, {
      posture: {
        ...dockerPosture(),
        backend: 'ssh',
        mounts: [],
        scratchPaths: [],
        sshTarget: 'build-01',
      },
      platform: 'linux',
    });
    expect(sheet).toContain('- ssh target: build-01');
    expect(sheet).not.toContain(':22');
  });

  // The refusal wording is the resolver's, rendered verbatim — one explanation
  // from one source, so the sheet cannot drift from why exec tools refused.
  it('renders the resolver refusal verbatim and still names the refused target (D7)', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd, {
      posture: {
        ...dockerPosture(),
        backend: 'ssh',
        mounts: [],
        scratchPaths: [],
        sshTarget: 'deploy@build-01:2222',
        sshRefused: {
          reason: 'constitution-requires-sandbox',
          message:
            'ssh refused: the constitution requires a sandbox (execution.requireSandbox / forbidLocal). ssh is remote-host trust, not mount-confinement, so it does not satisfy that requirement.',
        },
      },
      platform: 'linux',
    });
    expect(sheet).toContain(
      'ssh refused: the constitution requires a sandbox (execution.requireSandbox / forbidLocal). ssh is remote-host trust, not mount-confinement, so it does not satisfy that requirement.',
    );
    // The operator has to know WHAT was refused, not just that something was.
    expect(sheet).toContain('- ssh target: deploy@build-01:2222');
  });

  // Unconfigured: the resolver's message is the one canonical explanation, and
  // the sheet renders it verbatim rather than composing a second wording.
  it('renders the resolver message when a remote requirement is refused as unconfigured', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd, {
      posture: {
        ...dockerPosture(),
        backend: 'ssh',
        mounts: [],
        scratchPaths: [],
        sshRefused: {
          reason: 'unconfigured',
          message:
            'execution refused: this personality requires remote execution (execution: remote) and no execution.ssh.host is configured on this deployment.',
        },
      },
      platform: 'linux',
    });
    expect(sheet).toContain(
      'execution refused: this personality requires remote execution (execution: remote) and no execution.ssh.host is configured on this deployment.',
    );
    expect(sheet).not.toMatch(/ssh target: \(configured/);
    expect(sheet).not.toContain('- ssh target:');
  });

  it('renders a constitution clamp notice for the active personality', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd, {
      posture: dockerPosture(),
      platform: 'linux',
      enforcement: {
        clamps: [
          { personalityId: 'engineer', field: 'budgetCapUsd', declared: 100, clamped: 10 },
          { personalityId: 'other', field: 'budgetCapUsd', declared: 5, clamped: 1 },
        ],
      },
    });
    expect(sheet).toMatch(/Constitution clamp: budgetCapUsd 100 → 10/);
    // A clamp for a DIFFERENT personality must not leak onto this sheet.
    expect(sheet).not.toMatch(/budgetCapUsd 5 → 1/);
  });
});

describe('renderCharacterSheet — ## Model fit section (Lane 6)', () => {
  const fit: CharacterSheetModelFit = {
    verdict: 'fits-degraded',
    model: 'qwen3:8b',
    windowTokens: 8_192,
    windowSource: 'probe',
    floor: {
      tokens: 2_113,
      toolCount: 3,
      components: [
        { name: 'SOUL.md', tokens: 812 },
        { name: 'tool schemas', tokens: 961 },
        { name: 'injection-defense prelude', tokens: 340 },
      ],
    },
    outputReserveTokens: 4_096,
    compactibleTokens: 1_983,
    staticShare: 0.258,
    degradations: [
      'small-window mode active',
      'toolset narrowed to declared small_window_toolset (2 tools): read_file, terminal',
    ],
    exclusions: [
      '2 MCP servers not counted — schemas unknown until connect',
      'tier models not evaluated',
    ],
  };

  it('renders nothing new when modelFit is absent — the no-modelFit sheet is unchanged', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd);
    expect(sheet).toBe(renderCharacterSheet(fullConfig, soulMd, undefined, undefined));
    expect(sheet).not.toContain('## Model fit');
    expect(sheet).toMatch(/Estimated system-prompt tokens: ~\d+/);
  });

  it('prints the verdict with its inputs: window + source, floor breakdown, degradations, exclusions', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd, undefined, fit);
    expect(sheet).toContain('## Model fit');
    expect(sheet).toContain('- Verdict: fits-degraded');
    expect(sheet).toContain('- Model: qwen3:8b');
    expect(sheet).toContain('- Window: 8,192 tokens (source: probe)');
    expect(sheet).toContain('- Static floor: 2,113 tokens (3 tool schemas):');
    expect(sheet).toContain('    - SOUL.md: 812 tokens');
    expect(sheet).toContain('    - tool schemas: 961 tokens');
    expect(sheet).toContain('    - injection-defense prelude: 340 tokens');
    expect(sheet).toContain('- Output reserve: 4,096 tokens');
    expect(sheet).toContain('- Compactible: 1,983 tokens');
    expect(sheet).toContain('- Static share of window: 26%');
    expect(sheet).toContain('    - small-window mode active');
    expect(sheet).toContain('read_file, terminal');
    expect(sheet).toContain('    - 2 MCP servers not counted — schemas unknown until connect');
    expect(sheet).toContain('    - tier models not evaluated');
  });

  it('only appends the verdict section and swaps the prompt-size line — the rest is byte-identical', () => {
    const plain = renderCharacterSheet(fullConfig, soulMd);
    const withFit = renderCharacterSheet(fullConfig, soulMd, undefined, fit);
    const idx = withFit.indexOf('\n## Model fit');
    expect(idx).toBeGreaterThan(-1);
    // Strip the appended section, then swap the measured prompt-size line
    // back to the estimate: the result must be EXACTLY today's sheet.
    const stripped = withFit.slice(0, idx);
    const estimateLine = plain
      .split('\n')
      .find((l) => l.startsWith('- Estimated system-prompt tokens:'));
    if (!estimateLine) throw new Error('expected an estimate line in the plain sheet');
    const measuredLine =
      '- System-prompt tokens: ~2113 (measured static floor — serialized tool schemas included)';
    expect(stripped).toContain(measuredLine);
    expect(stripped.replace(measuredLine, estimateLine)).toBe(plain);
  });

  it('names the project-context contribution for a declared workdir, counted in the static prefix', () => {
    const withContext: CharacterSheetModelFit = {
      ...fit,
      floor: {
        ...fit.floor,
        tokens: 5_113,
        components: [
          ...fit.floor.components,
          { name: 'project context (AGENTS.md/CLAUDE.md)', tokens: 3_000 },
        ],
        projectContext: { workdir: '/srv/repo', tokens: 3_000 },
      },
    };
    const sheet = renderCharacterSheet(fullConfig, soulMd, undefined, withContext);
    expect(sheet).toContain(
      '- System-prompt tokens: ~5113 (measured static floor — serialized tool schemas included)',
    );
    expect(sheet).toContain(
      '- Project context (AGENTS.md/CLAUDE.md in /srv/repo): ~3000 tokens, included above',
    );
    expect(sheet).toContain('    - project context (AGENTS.md/CLAUDE.md): 3,000 tokens');
  });

  it('says the project context depends on the working directory when no workdir is declared', () => {
    const noWorkdir: CharacterSheetModelFit = {
      ...fit,
      floor: { ...fit.floor, projectContext: { tokens: 0 } },
    };
    const sheet = renderCharacterSheet(fullConfig, soulMd, undefined, noWorkdir);
    expect(sheet).toContain(
      '- Project context (AGENTS.md/CLAUDE.md): depends on the working directory — no fs_reach workdir declared, not included above',
    );
    // Not measured at all → no line.
    expect(renderCharacterSheet(fullConfig, soulMd, undefined, fit)).not.toContain(
      'Project context',
    );
  });

  it('renders an unknown verdict with no numbers — never the 128k default', () => {
    const unknown: CharacterSheetModelFit = {
      verdict: 'unknown',
      model: 'mystery:7b',
      windowSource: 'default',
      floor: { tokens: 900, toolCount: 1, components: [{ name: 'SOUL.md', tokens: 900 }] },
      degradations: [],
      exclusions: ['1 MCP server not counted — schemas unknown until connect'],
    };
    const sheet = renderCharacterSheet(fullConfig, soulMd, undefined, unknown);
    expect(sheet).toContain('- Verdict: unknown');
    expect(sheet).toContain(
      '- Window: unknown (no config, no probe, no catalog — verdict not computed against the default)',
    );
    expect(sheet).not.toContain('128,000');
    expect(sheet).not.toContain('- Output reserve:');
    expect(sheet).not.toContain('- Compactible:');
    expect(sheet).not.toContain('NaN');
  });

  it('refuses verdict renders the refusal reason', () => {
    const refuses: CharacterSheetModelFit = {
      ...fit,
      verdict: 'refuses',
      degradations: [],
      compactibleTokens: -1_002,
      refusalReason:
        'personality `engineer` cannot run on `qwen3:8b` (8,192 tokens): static prefix 7,200 + output reserve 4,096 exceeds the window. Largest contributor: tool schemas (4,800 tokens, 12 tools).',
    };
    const sheet = renderCharacterSheet(fullConfig, soulMd, undefined, refuses);
    expect(sheet).toContain('- Verdict: refuses');
    expect(sheet).toContain('- Refusal: personality `engineer` cannot run on `qwen3:8b`');
    expect(sheet).toContain('Largest contributor: tool schemas (4,800 tokens, 12 tools).');
  });
});

// tools-as-code-api Lane G — the script-callable surface line. Plain data
// computed by callers via core's `scriptCallableFor` (the same derivation the
// ScriptToolBridge enforces) and injected like the model-fit verdict.
describe('renderCharacterSheet — script-callable surface (Lane G)', () => {
  const scriptConfig: PersonalityConfig = {
    ...fullConfig,
    toolset: ['read_file', 'write_file', 'run_code', 'run_tests'],
  };
  const surface: CharacterSheetScriptSurface = { callable: ['read_file', 'write_file'] };

  it('renders "N of M tools" with the exclusion categories when run_code is in the toolset', () => {
    const sheet = renderCharacterSheet(scriptConfig, soulMd, undefined, undefined, surface);
    expect(sheet).toContain(
      '- Script-callable (run_code): 2 of 4 tools ' +
        '(excluded: code, delegation, MCP, plugins, clarify, credential-bearing terminal/debug)',
    );
  });

  it('does not blame the exclusion policy when the surface is empty', () => {
    const sheet = renderCharacterSheet(scriptConfig, soulMd, undefined, undefined, {
      callable: [],
    });
    expect(sheet).toContain(
      '- Script-callable (run_code): none of 4 tools — the script-tool surface is empty.',
    );
    expect(sheet).toContain('or unavailable in this process');
    // The `N of M (excluded: …)` wording must NOT appear: the exclusion list
    // explains a reduced count, never a zero one.
    expect(sheet).not.toContain('0 of 4 tools');
  });

  it('omits the line when the personality has no run_code (the gate is the toolset)', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd, undefined, undefined, surface);
    expect(sheet).not.toContain('Script-callable');
  });

  it('omits the line fail-soft when no surface data is injected (no registry at the call site)', () => {
    const sheet = renderCharacterSheet(scriptConfig, soulMd);
    expect(sheet).not.toContain('Script-callable');
  });
});

// skill-declared-renderers Lane E — the output-capability line. Same shape as
// the script surface above: plain data computed by callers via
// `SkillsInjector.resolveRenderers()`, the derivation the surfaces gate on.
describe('renderCharacterSheet — renderers (Lane E)', () => {
  it('names the declared renderer under Capabilities', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd, undefined, undefined, undefined, [
      'echarts@1',
    ]);
    expect(sheet).toContain('- Renders: echarts@1 (interactive charts — via charts skill)');
  });

  it('prints an unknown renderer as its bare spec string', () => {
    // A skill may declare a renderer no surface maps; the sheet reports the
    // declaration honestly rather than inventing a description for it.
    const sheet = renderCharacterSheet(fullConfig, soulMd, undefined, undefined, undefined, [
      'echarts@1',
      'mermaid@2',
    ]);
    expect(sheet).toContain(
      '- Renders: echarts@1 (interactive charts — via charts skill), mermaid@2',
    );
  });

  it('omits the line for an absent or empty renderer set', () => {
    expect(renderCharacterSheet(fullConfig, soulMd)).not.toContain('Renders:');
    expect(
      renderCharacterSheet(fullConfig, soulMd, undefined, undefined, undefined, []),
    ).not.toContain('Renders:');
  });

  it('replaces the Capabilities "(none)" placeholder rather than contradicting it', () => {
    const minimal: PersonalityConfig = { id: 'plain', name: 'Plain' };
    const bare = renderCharacterSheet(minimal, '');
    expect(bare).toMatch(/## Capabilities\n- \(none\)/);
    const withRenderer = renderCharacterSheet(minimal, '', undefined, undefined, undefined, [
      'echarts@1',
    ]);
    expect(withRenderer).toMatch(
      /## Capabilities\n- Renders: echarts@1 \(interactive charts — via charts skill\)\n/,
    );
    expect(withRenderer).not.toContain('(none)\n- Renders');
  });
});

// The voice V1a schema amendment made visible. `renderCharacterSheet` is the
// single generator behind `ethos personality show <id>` and the web
// Personalities tab, so the block landing here is the block a user sees.
describe('voice block', () => {
  const base: PersonalityConfig = { id: 'speaker', name: 'Speaker' };

  it('is omitted entirely when the personality declares no voice', () => {
    expect(renderCharacterSheet(base, '')).not.toContain('## Voice');
  });

  it('renders every knob, naming what each unset one inherits', () => {
    const sheet = renderCharacterSheet({ ...base, voice: { tts_voice: 'af_bella' } }, '');
    expect(sheet).toContain('## Voice');
    expect(sheet).toContain('- TTS voice: af_bella');
    expect(sheet).toContain('- Tier: (deployment default)');
    expect(sheet).toContain('- Fast-lane model: (personality model)');
  });

  it('lists the language map in stable order', () => {
    const sheet = renderCharacterSheet(
      {
        ...base,
        voice: {
          tts_voice: 'af_bella',
          languages: { ja: 'jf_alpha', es: 'ef_dora' },
          tier: 'realtime',
          model: 'claude-haiku-4-5',
        },
      },
      '',
    );
    expect(sheet).toContain('- By language:\n    - es: ef_dora\n    - ja: jf_alpha');
    expect(sheet).toContain('- Tier: realtime');
    expect(sheet).toContain('- Fast-lane model: claude-haiku-4-5');
  });

  it('says the TTS voice is inherited when only the model is declared', () => {
    const sheet = renderCharacterSheet({ ...base, voice: { model: 'fast' } }, '');
    expect(sheet).toContain('- TTS voice: (global default)');
    expect(sheet).toContain('- Fast-lane model: fast');
  });

  it('prints the declared call look', () => {
    const sheet = renderCharacterSheet({ ...base, voice: { call_style: 'rings' } }, '');
    expect(sheet).toContain('- Call look: rings');
  });

  it('prints the DERIVED call look when undeclared — there is no "(default)" to name', () => {
    // A personality that declares nothing still draws a specific shape. The
    // sheet's job is to say which, not to say "unset".
    const sheet = renderCharacterSheet({ ...base, voice: { tts_voice: 'af_bella' } }, '');
    expect(sheet).toContain('- Call look: orb (derived from id)');
    // …and it follows the ID, so two personalities do not have to look alike.
    const other = renderCharacterSheet(
      { id: 'reviewer', name: 'Reviewer', voice: { tts_voice: 'af_bella' } },
      '',
    );
    expect(other).toContain('- Call look: rings (derived from id)');
  });
});

// plan personality-presence-and-initiative §2 — the `display` identity block
// made visible: emoji and avatar, each unset one naming its fallback.
describe('display block', () => {
  const base: PersonalityConfig = { id: 'owl', name: 'Owl' };

  it('is omitted entirely when the personality declares no display', () => {
    expect(renderCharacterSheet(base, '')).not.toContain('## Display');
  });

  it('prints the emoji and the avatar', () => {
    const sheet = renderCharacterSheet(
      { ...base, display: { emoji: '🦉', avatar_url: '/avatars/nova.svg' } },
      '',
    );
    const section = sheet.slice(sheet.indexOf('## Display'));
    expect(section.slice(0, section.indexOf('\n\n'))).toBe(
      '## Display\n- Emoji: 🦉\n- Avatar: /avatars/nova.svg',
    );
  });

  it('names the generated mark when only the emoji is set', () => {
    const sheet = renderCharacterSheet({ ...base, display: { emoji: '🦉' } }, '');
    expect(sheet).toContain('- Emoji: 🦉\n- Avatar: (generated mark)');
  });

  it('says (none) for an unset emoji', () => {
    const sheet = renderCharacterSheet({ ...base, display: { avatar_url: '/a.png' } }, '');
    expect(sheet).toContain('- Emoji: (none)\n- Avatar: /a.png');
  });
});

// §4.7 — the register-status section. The register (published in
// docs/content/security/security-boundary.md) says what Ethos guarantees in
// general; this section says which of those seventeen guarantees are enforced,
// narrowed, relaxed, or inapplicable for THIS personality. The value is in the
// narrowings and relaxations being visible without cross-referencing the doc,
// so these tests assert the STATE, never merely that a section exists.
describe('renderCharacterSheet — ## Boundary section (§4.7)', () => {
  /** Pull the one table row for a guarantee id. */
  function row(sheet: string, id: string): string {
    const line = sheet.split('\n').find((l) => l.startsWith(`| ${id} `));
    if (!line) throw new Error(`no ${id} row in the sheet`);
    return line;
  }

  /** The status cell of a row. */
  function status(sheet: string, id: string): string {
    return (row(sheet, id).split('|')[2] ?? '').trim();
  }

  const permissive: PersonalityConfig = {
    id: 'wide',
    name: 'Wide',
    // No toolset declared at all: every registered built-in tool is reachable.
    safety: {
      approvalMode: 'off',
      network: { allow_private_urls: true },
      injectionDefense: { postReadDowngrade: { enabled: false } },
      observability: { storeToolArgs: 'full' },
    },
  };

  const tight: PersonalityConfig = {
    id: 'tight',
    name: 'Tight',
    toolset: ['read_file', 'web_extract'],
    fs_reach: { read: ['/srv/app', '/etc/app'], write: ['/srv/app'], workdir: '/srv/app' },
    safety: {
      approvalMode: 'manual',
      denyRules: ['git push --force', 'rm -rf /'],
      network: { allow: ['api.internal'], deny: ['evil.example'] },
      injectionDefense: { classifier: { alwaysCallLLM: true } },
      observability: { storeToolArgs: 'redacted', redactPatterns: ['acme_[a-z]+'] },
    },
  };

  /** Chat-only: no network-declaring tool, no exec-bearing tool. */
  const chatOnly: PersonalityConfig = {
    id: 'poet',
    name: 'Poet',
    toolset: ['memory_read'],
  };

  const nonePosture: ExecutionPosture = {
    backend: 'none',
    networkMode: 'none',
    memoryMb: 256,
    containerized: false,
    mounts: [],
    scratchPaths: [],
  };

  it('reports all seventeen personality register rows, in register order', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd);
    expect(sheet).toContain('## Boundary');
    const ids = sheet
      .split('\n')
      .filter((l) => l.startsWith('| G-'))
      .map((l) => (l.split('|')[1] ?? '').trim());
    expect(ids).toEqual(GUARANTEE_IDS.filter((id) => !id.startsWith('G-MSN-')));
  });

  it('surfaces the actual relaxations a permissive personality made', () => {
    const sheet = renderCharacterSheet(permissive, soulMd);
    expect(status(sheet, 'G-TOOLS')).toBe('relaxed');
    expect(row(sheet, 'G-TOOLS')).toContain('no toolset declared');
    expect(status(sheet, 'G-NET')).toBe('relaxed');
    expect(row(sheet, 'G-NET')).toContain('allow_private_urls');
    expect(row(sheet, 'G-NET')).toContain('cloud metadata still blocked');
    expect(status(sheet, 'G-APP')).toBe('relaxed');
    expect(row(sheet, 'G-APP')).toContain('approvalMode off');
    expect(status(sheet, 'G-RED')).toBe('relaxed');
    expect(row(sheet, 'G-RED')).toContain('tool args full');
  });

  // Nothing stores a tool's result body: the tool_call span is closed with
  // `result_size_bytes` only (`processTools`,
  // packages/core/src/agent-loop/stages/tool-processing.ts). So
  // `storeToolBodies` changes nothing written to observability.db, and the
  // sheet must not report it as a relaxation.
  it('reports storeToolBodies as reserved, not as a change to what is written', () => {
    const bodiesOnly: PersonalityConfig = {
      id: 'bodies',
      name: 'Bodies',
      safety: { observability: { storeToolBodies: 'full' } },
    };
    const sheet = renderCharacterSheet(bodiesOnly, soulMd);
    expect(status(sheet, 'G-RED')).toBe('enforced');
    expect(row(sheet, 'G-RED')).toContain('storeToolBodies full is reserved');
  });

  // otlp-export D12 — `exportTraces: false` keeps traces local: the export
  // poller stamps them `opted_out` and never POSTs. A restriction, so the
  // row narrows rather than relaxes, and the sheet must say so.
  it('reports exportTraces: false as export: off on the redaction row', () => {
    const localOnly: PersonalityConfig = {
      id: 'local',
      name: 'Local',
      safety: { observability: { exportTraces: false } },
    };
    const sheet = renderCharacterSheet(localOnly, soulMd);
    expect(status(sheet, 'G-RED')).toBe('narrowed');
    expect(row(sheet, 'G-RED')).toContain('export: off');

    // Default (absent) means exported — no `export: off` in the sheet.
    const sheetDefault = renderCharacterSheet(fullConfig, soulMd);
    expect(sheetDefault).not.toContain('export: off');
  });

  it('reports a narrowed injection pipeline as relaxed-but-never-off (no opt-out)', () => {
    const sheet = renderCharacterSheet(permissive, soulMd);
    expect(status(sheet, 'G-INJ')).toBe('relaxed');
    expect(row(sheet, 'G-INJ')).toContain('post-read downgrade off');
    // The register has no waiver for G-INJ: the row must say what still runs.
    expect(row(sheet, 'G-INJ')).toContain('no opt-out');
  });

  it('names each narrowing a tightly-scoped personality made', () => {
    const sheet = renderCharacterSheet(tight, soulMd);
    expect(status(sheet, 'G-TOOLS')).toBe('narrowed');
    expect(row(sheet, 'G-TOOLS')).toContain('2 tools allowed');
    expect(status(sheet, 'G-FS')).toBe('narrowed');
    expect(row(sheet, 'G-FS')).toContain('2 read / 1 write prefixes');
    expect(row(sheet, 'G-FS')).toContain('workdir /srv/app');
    expect(status(sheet, 'G-NET')).toBe('narrowed');
    expect(row(sheet, 'G-NET')).toContain('host allowlist: 1 host');
    expect(row(sheet, 'G-NET')).toContain('1 deny rule');
    expect(status(sheet, 'G-CAP')).toBe('narrowed');
    expect(row(sheet, 'G-CAP')).toContain('fs_reach + network allowlist');
    expect(status(sheet, 'G-INJ')).toBe('narrowed');
    expect(row(sheet, 'G-INJ')).toContain('LLM classifier on every untrusted result');
    expect(status(sheet, 'G-RED')).toBe('narrowed');
    expect(row(sheet, 'G-RED')).toContain('+1 pattern');
    expect(status(sheet, 'G-APP')).toBe('enforced');
    expect(row(sheet, 'G-APP')).toContain('2 deny rules bind first');
  });

  // A bare `*` matches every host (`hostnameMatches`,
  // packages/safety/network/src/policy.ts), so `allow: ['*']` — what every
  // recipe-installed personality is written with (`defaultRecipeSafety`) — is
  // the open policy, not a one-host allowlist.
  it("does not report allow: ['*'] as a host allowlist", () => {
    const open: PersonalityConfig = {
      ...tight,
      safety: { network: { allow: ['*'] } },
    };
    const sheet = renderCharacterSheet(open, soulMd);
    expect(status(sheet, 'G-NET')).toBe('enforced');
    expect(row(sheet, 'G-NET')).not.toContain('host allowlist');
    expect(row(sheet, 'G-CAP')).not.toContain('network allowlist');
  });

  it('states both the allowlist and the private-network opt-in when a personality does both', () => {
    const both: PersonalityConfig = {
      ...tight,
      safety: { network: { allow: ['api.internal'], allow_private_urls: true } },
    };
    const sheet = renderCharacterSheet(both, soulMd);
    expect(status(sheet, 'G-NET')).toBe('relaxed');
    expect(row(sheet, 'G-NET')).toContain('allow_private_urls');
    expect(row(sheet, 'G-NET')).toContain('host allowlist: 1 host');
  });

  it('marks G-NET and G-EXEC not applicable for a personality with no network or exec tool', () => {
    const sheet = renderCharacterSheet(
      chatOnly,
      soulMd,
      { posture: nonePosture },
      undefined,
      undefined,
      undefined,
      { networkTools: [] },
    );
    expect(status(sheet, 'G-NET')).toBe('n/a');
    expect(row(sheet, 'G-NET')).toContain('no tool in this toolset declares network reach');
    expect(status(sheet, 'G-EXEC')).toBe('n/a');
    expect(row(sheet, 'G-EXEC')).toContain('no exec-bearing tool');
    // Everything that still binds a chat-only personality stays enforced.
    expect(status(sheet, 'G-INJ')).toBe('enforced');
    expect(status(sheet, 'G-SEC')).toBe('enforced');
    expect(status(sheet, 'G-AUDIT')).toBe('enforced');
  });

  it('never claims inapplicable network reach when MCP servers or plugins are attached', () => {
    const withMcp: PersonalityConfig = { ...chatOnly, mcp_servers: ['github'] };
    const sheet = renderCharacterSheet(
      withMcp,
      soulMd,
      undefined,
      undefined,
      undefined,
      undefined,
      { networkTools: [] },
    );
    expect(status(sheet, 'G-NET')).not.toBe('n/a');
    expect(row(sheet, 'G-NET')).toContain('MCP/plugin-side only');
  });

  it('does not claim inapplicability when no reach data is injected (no registry at the call site)', () => {
    const sheet = renderCharacterSheet(chatOnly, soulMd);
    expect(status(sheet, 'G-NET')).toBe('enforced');
    expect(row(sheet, 'G-NET')).toContain('safeFetch floor');
    expect(status(sheet, 'G-EXEC')).toBe('enforced');
    expect(row(sheet, 'G-EXEC')).toContain('no execution posture resolved on this surface');
  });

  it('describes the resolved posture in the same words as ## Execution', () => {
    const hostFallback: ExecutionPosture = {
      backend: 'local',
      networkMode: 'bridge',
      memoryMb: 512,
      containerized: false,
      mounts: [],
      scratchPaths: [],
      hostFallback: { reason: 'docker-disabled' },
    };
    const sheet = renderCharacterSheet(fullConfig, soulMd, { posture: hostFallback });
    expect(status(sheet, 'G-EXEC')).toBe('enforced');
    expect(row(sheet, 'G-EXEC')).toContain(
      'local (un-sandboxed — runs on host; Docker unavailable)',
    );
    expect(row(sheet, 'G-EXEC')).toContain('host fallback: docker-disabled');
  });

  it('says channel admission is decided outside the personality', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd);
    expect(status(sheet, 'G-CHAN')).toBe('n/a');
    expect(row(sheet, 'G-CHAN')).toContain('unconfigured platform is ungated');
  });
});

describe('renderCharacterSheet — fs_reach.workdir', () => {
  // `fs_reach.workdir` widened from `string` to `string | string[]`
  // (plan/phases/documents-upload-and-folders.md). Both places the sheet names
  // it used to interpolate the raw value, which turns a list into
  // `/srv/a,/srv/b` via `Array.prototype.toString` — no space, and
  // inconsistent with the `, `-joined form `renderConfigYaml` writes and
  // `parseCsv` reads back. An empty list declares nothing, and used to render
  // a dangling label because `[]` is truthy.
  const base: PersonalityConfig = { id: 'writer', name: 'Writer' };
  const soul = '# Writer\n\nA writer.\n';

  /** The `- Workdir(s): …` line of `## Filesystem reach`, or `null`. */
  function workdirLine(sheet: string): string | null {
    return sheet.split('\n').find((l) => l.startsWith('- Workdir')) ?? null;
  }

  /** The G-FS register row, which repeats the workdir in its detail cell. */
  function gfsRow(sheet: string): string {
    const line = sheet.split('\n').find((l) => l.startsWith('| G-FS '));
    if (!line) throw new Error('no G-FS row in the sheet');
    return line;
  }

  it('renders a single workdir as the bare path it always did', () => {
    const sheet = renderCharacterSheet(
      { ...base, fs_reach: { read: ['/srv/app'], write: ['/srv/app'], workdir: '/srv/app' } },
      soul,
    );
    expect(workdirLine(sheet)).toBe('- Workdir: /srv/app');
    expect(gfsRow(sheet)).toContain('workdir /srv/app');
  });

  it('renders a one-entry LIST identically to the bare string form', () => {
    const sheet = renderCharacterSheet(
      { ...base, fs_reach: { read: ['/srv/app'], write: ['/srv/app'], workdir: ['/srv/app'] } },
      soul,
    );
    expect(workdirLine(sheet)).toBe('- Workdir: /srv/app');
    expect(gfsRow(sheet)).toContain('workdir /srv/app');
  });

  it('joins several workdirs with ", " and pluralises the label', () => {
    const sheet = renderCharacterSheet(
      {
        ...base,
        fs_reach: { read: ['/srv/a'], write: ['/srv/a'], workdir: ['/srv/a', '/srv/b'] },
      },
      soul,
    );
    // The form `renderConfigYaml` writes and `parseCsv` round-trips — NOT
    // `Array.prototype.toString`'s comma-with-no-space.
    expect(workdirLine(sheet)).toBe('- Workdirs: /srv/a, /srv/b');
    expect(sheet).not.toContain('/srv/a,/srv/b');
    expect(gfsRow(sheet)).toContain('workdirs /srv/a, /srv/b');
  });

  it('treats an empty list as undeclared — no dangling label', () => {
    const sheet = renderCharacterSheet(
      { ...base, fs_reach: { read: ['/srv/a'], write: ['/srv/a'], workdir: [] } },
      soul,
    );
    expect(workdirLine(sheet)).toBeNull();
    expect(gfsRow(sheet)).not.toContain('workdir');
  });

  it("drops empty entries, the same way the `workdir: ''` clear convention does", () => {
    const sheet = renderCharacterSheet(
      { ...base, fs_reach: { read: ['/srv/a'], write: ['/srv/a'], workdir: ['', '/srv/b'] } },
      soul,
    );
    expect(workdirLine(sheet)).toBe('- Workdir: /srv/b');
  });

  it('omits the line entirely when no workdir is declared', () => {
    const sheet = renderCharacterSheet(
      { ...base, fs_reach: { read: ['/srv/a'], write: ['/srv/a'] } },
      soul,
    );
    expect(workdirLine(sheet)).toBeNull();
    expect(sheet).not.toContain('undefined');
  });
});

// The model a personality DECLARES is not the model its turns send.
// `resolveModelWithTier` (packages/core/src/agent-loop/turn-context.ts) honours
// a tier map only when the declared `provider` matches the active LLM, and
// reads a tier MAP only — a plain `model:` string is never applied. The sheet
// used to print the declared value as fact, so a deployment running `codex`
// read `claude-sonnet-4-6` on seven of its nine personalities.
describe('renderCharacterSheet — ## Routing effective model', () => {
  const routingLine = (sheet: string) =>
    sheet.split('\n').find((l) => l.startsWith('- Model: ')) ?? null;
  const declaredLine = (sheet: string) =>
    sheet.split('\n').find((l) => l.startsWith('- Declared model: ')) ?? null;
  const providerLine = (sheet: string) =>
    sheet.split('\n').find((l) => l.startsWith('- Provider: ')) ?? null;

  const mismatched: CharacterSheetRouting = {
    activeProvider: 'codex',
    effectiveModel: 'gpt-5.6-terra',
    source: 'global',
    inert: {
      declared: 'default=claude-sonnet-4-6',
      reason: 'declares provider "anthropic", active LLM is "codex"',
    },
  };

  it('shows the model that will actually run, not the one the personality declares', () => {
    const sheet = renderCharacterSheet(
      { ...fullConfig, model: { default: 'claude-sonnet-4-6' } },
      soulMd,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      mismatched,
    );
    expect(routingLine(sheet)).toBe('- Model: gpt-5.6-terra (deployment default)');
  });

  it('marks a declaration a turn does not use as not used, with the reason', () => {
    const sheet = renderCharacterSheet(
      { ...fullConfig, model: { default: 'claude-sonnet-4-6' } },
      soulMd,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      mismatched,
    );
    expect(declaredLine(sheet)).toBe(
      '- Declared model: default=claude-sonnet-4-6 — not used: declares provider "anthropic", active LLM is "codex"',
    );
  });

  it('names the active LLM beside a declared provider that is not it', () => {
    const sheet = renderCharacterSheet(
      fullConfig,
      soulMd,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      mismatched,
    );
    expect(providerLine(sheet)).toBe('- Provider: anthropic (active LLM: codex)');
  });

  it('renders the personality model plainly when the active LLM does honour it', () => {
    const sheet = renderCharacterSheet(
      { ...fullConfig, model: { default: 'claude-sonnet-4-6' } },
      soulMd,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        activeProvider: 'anthropic',
        effectiveModel: 'claude-sonnet-4-6',
        source: 'personality',
      },
    );
    expect(routingLine(sheet)).toBe(
      "- Model: claude-sonnet-4-6 (declared in this personality's config.yaml)",
    );
    expect(declaredLine(sheet)).toBeNull();
    expect(providerLine(sheet)).toBe('- Provider: anthropic');
  });

  it('shows the deployment model for a personality that declares none', () => {
    const sheet = renderCharacterSheet(
      { id: 'plain', name: 'Plain' },
      '# Plain\n\nA plain personality.\n',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { activeProvider: 'codex', effectiveModel: 'gpt-5.6-terra', source: 'global' },
    );
    expect(routingLine(sheet)).toBe('- Model: gpt-5.6-terra (deployment default)');
    expect(sheet).not.toContain('Model: (engine default)');
    expect(declaredLine(sheet)).toBeNull();
    expect(providerLine(sheet)).toBe('- Provider: (engine default) (active LLM: codex)');
  });

  it('names a modelRouting override as the source', () => {
    const sheet = renderCharacterSheet(
      fullConfig,
      soulMd,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        activeProvider: 'anthropic',
        effectiveModel: 'claude-opus-4-7',
        source: 'routing-override',
        inert: {
          declared: 'claude-sonnet-4-6',
          reason: '`modelRouting.engineer` in config.yaml overrides it',
        },
      },
    );
    expect(routingLine(sheet)).toBe(
      '- Model: claude-opus-4-7 (modelRouting override in config.yaml)',
    );
    expect(declaredLine(sheet)).toContain('not used: `modelRouting.engineer`');
  });

  const withRouting = (config: PersonalityConfig, routing: CharacterSheetRouting) =>
    renderCharacterSheet(
      config,
      soulMd,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      routing,
    );

  it('names the resolved vendor id and the alias a declared alias reached', () => {
    const sheet = withRouting(
      { ...fullConfig, model: 'opus' },
      {
        activeProvider: 'anthropic',
        effectiveModel: 'claude-opus-5',
        source: 'personality',
        alias: 'opus',
      },
    );
    expect(routingLine(sheet)).toBe(
      "- Model: claude-opus-5 (alias `opus`; declared in this personality's config.yaml)",
    );
    expect(declaredLine(sheet)).toBeNull();
  });

  it('names the role a bound role declaration went through', () => {
    const sheet = withRouting(
      { ...fullConfig, model: 'deep' },
      {
        activeProvider: 'anthropic',
        effectiveModel: 'claude-opus-5',
        source: 'personality',
        alias: 'opus',
        role: { name: 'deep', bound: true },
      },
    );
    expect(routingLine(sheet)).toBe(
      "- Model: claude-opus-5 (alias `opus`, via role `deep`; declared in this personality's config.yaml)",
    );
  });

  it('says what an unbound role falls through to, and that a routing override outranks the declaration', () => {
    const sheet = withRouting(
      { ...fullConfig, id: 'pr-reviewer', model: 'sonnet' },
      {
        activeProvider: 'anthropic',
        effectiveModel: 'claude-sonnet-5',
        source: 'routing-override',
        alias: 'sonnet',
        role: { name: 'deep', bound: false },
        inert: {
          declared: 'sonnet',
          reason: '`modelRouting.pr-reviewer` in config.yaml takes priority',
        },
      },
    );
    expect(routingLine(sheet)).toBe(
      '- Model: claude-sonnet-5 (via role `deep` (unbound, using default `sonnet`); modelRouting override in config.yaml)',
    );
    expect(declaredLine(sheet)).toBe(
      '- Declared model: sonnet — not used: `modelRouting.pr-reviewer` in config.yaml takes priority',
    );
  });

  it('shows the refusal a turn would show when nothing resolves', () => {
    const sheet = withRouting(
      { ...fullConfig, model: 'opsu' },
      {
        activeProvider: 'anthropic',
        source: 'personality',
        refusal: 'Personality "engineer" declares the model "opsu", which does not resolve.',
      },
    );
    expect(routingLine(sheet)).toBe(
      "- Model: does not resolve — turns are refused (declared in this personality's config.yaml)",
    );
    expect(sheet).toContain(
      '- Refusal: Personality "engineer" declares the model "opsu", which does not resolve.',
    );
  });

  it('degrades to the declared value when no routing is injected', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd);
    expect(routingLine(sheet)).toBe('- Model: claude-sonnet-4-6');
    expect(declaredLine(sheet)).toBeNull();
    expect(providerLine(sheet)).toBe('- Provider: anthropic');
  });
});

// O-D10 — the `Publishing:` line. It discloses what the outbound-approval gate
// covers AND what it does not: MCP tools and `a2a_send` stay outside it, so the
// sheet says so instead of letting `outbound_policy` read as blanket coverage.
describe('renderCharacterSheet — Publishing line (O-D10)', () => {
  function sheetFor(policy: PersonalityConfig['outbound_policy']): string {
    return renderCharacterSheet({ ...fullConfig, outbound_policy: policy }, soulMd);
  }

  function publishing(sheet: string): string {
    const line = sheet.split('\n').find((l) => l.startsWith('Publishing:'));
    if (!line) throw new Error('no Publishing line in the sheet');
    return line;
  }

  it('says a personality with no policy is not gated', () => {
    expect(publishing(sheetFor(undefined))).toBe(
      'Publishing: not gated — send_message goes out as soon as the agent calls it',
    );
  });

  it('says the same for an explicit approve_before_send: false', () => {
    expect(publishing(sheetFor({ approve_before_send: false, channels: ['telegram'] }))).toBe(
      'Publishing: not gated — send_message goes out as soon as the agent calls it',
    );
  });

  it('renders the spec line for a gated platform subset with a reviewer', () => {
    expect(
      publishing(
        sheetFor({
          approve_before_send: true,
          channels: ['telegram'],
          approver_personality: 'brand-editor',
        }),
      ),
    ).toBe(
      'Publishing: approval required on telegram · reviewer: brand-editor · not covered: MCP tools, a2a_send',
    );
  });

  it('lists every named platform when the subset has more than one', () => {
    expect(
      publishing(
        sheetFor({
          approve_before_send: true,
          channels: ['telegram', 'slack'],
          approver_personality: 'brand-editor',
        }),
      ),
    ).toBe(
      'Publishing: approval required on telegram, slack · reviewer: brand-editor · not covered: MCP tools, a2a_send',
    );
  });

  // Absent `channels` means every platform, not none — the reader should never
  // have to guess which way a missing list falls.
  it('says "every platform" when channels is absent', () => {
    expect(
      publishing(sheetFor({ approve_before_send: true, approver_personality: 'brand-editor' })),
    ).toBe(
      'Publishing: approval required on every platform · reviewer: brand-editor · not covered: MCP tools, a2a_send',
    );
  });

  it('says "every platform" when channels is declared empty', () => {
    expect(publishing(sheetFor({ approve_before_send: true, channels: [] }))).toBe(
      'Publishing: approval required on every platform · reviewer: none — a human approves directly · not covered: MCP tools, a2a_send',
    );
  });

  it('names the absent reviewer rather than dropping the clause', () => {
    expect(publishing(sheetFor({ approve_before_send: true, channels: ['telegram'] }))).toBe(
      'Publishing: approval required on telegram · reviewer: none — a human approves directly · not covered: MCP tools, a2a_send',
    );
  });

  it('sits between the filesystem reach block and the Boundary section', () => {
    const sheet = sheetFor({ approve_before_send: true, channels: ['telegram'] });
    expect(sheet.indexOf('## Filesystem reach')).toBeLessThan(sheet.indexOf('Publishing:'));
    expect(sheet.indexOf('Publishing:')).toBeLessThan(sheet.indexOf('## Boundary'));
  });
});

// M-T8 — the `## MCP export` block. `mcp_export` was schema-only until Part 3;
// the sheet is where an operator finds out whether another app can ask this
// personality anything, on what terms, and what the export deliberately does
// NOT bound (M-D15). The resolved slice is computed by `resolveMcpExportScope`
// (packages/wiring/src/mcp-export.ts) and PASSED IN — `extensions/` sits below
// `packages/wiring` in the layer model and cannot import it.
describe('renderCharacterSheet — ## MCP export block (M-T8)', () => {
  type Scope = Parameters<typeof renderCharacterSheet>[8];

  function block(config: PersonalityConfig, scope?: Scope): string {
    const sheet = renderCharacterSheet(
      config,
      soulMd,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      scope,
    );
    const start = sheet.indexOf('## MCP export');
    expect(start).toBeGreaterThan(-1);
    return sheet.slice(start).split('\n\n')[0] ?? '';
  }

  const exported: NonNullable<Scope> = {
    enabled: true,
    allowed: ['read_file', 'web_search'],
    dropped: [],
    memory: 'none',
    sessions: false,
    auth: 'localhost',
  };

  it('sits directly after the ## MCP servers block', () => {
    const sheet = renderCharacterSheet(fullConfig, soulMd);
    expect(sheet.indexOf('## MCP export')).toBeGreaterThan(sheet.indexOf('## MCP servers'));
    expect(sheet.indexOf('## MCP export')).toBeLessThan(sheet.indexOf('## Plugins'));
  });

  it('says not exported when the personality declares no mcp_export', () => {
    expect(block(fullConfig)).toBe(
      [
        '## MCP export',
        '- Status: not exported — no other app can ask this personality anything.',
        '- To export it: set mcp_export.enabled: true in config.yaml, then run `ethos mcp serve --personality engineer`.',
      ].join('\n'),
    );
  });

  // Fail-closed, the same predicate `resolveMcpExportScope` uses: anything
  // short of a literal `true` is not an export.
  it('says not exported for an explicit enabled: false', () => {
    const sheet = block({ ...fullConfig, mcp_export: { enabled: false, expose_tools: 'all' } });
    expect(sheet).toContain('- Status: not exported');
    expect(sheet).not.toContain('read_file');
  });

  it('says not exported when the resolved scope fails closed, whatever the declaration reads', () => {
    const sheet = block(
      { ...fullConfig, mcp_export: { enabled: true } },
      { ...exported, enabled: false },
    );
    expect(sheet).toContain('- Status: not exported');
  });

  it('renders the status, command, tools, memory, conversations, auth and limitations', () => {
    expect(block({ ...fullConfig, mcp_export: { enabled: true } }, exported)).toBe(
      [
        '## MCP export',
        '- Status: exported — `ethos mcp serve --personality engineer`',
        "- Caller's turn may use: read_file, web_search",
        '- Memory: none — no prefetch, no memory tools',
        '- Conversations: not exposed',
        '- Auth: localhost — stdio only; the boundary is whoever can spawn ethos as this OS user',
        '- No rate limit: an admitted client may call as often as it likes. What bounds the cost is budgetCapUsd per session key, one in-flight call per client, and revoking the key.',
        "- Loopback only, no TLS: HTTP binds 127.0.0.1 and the traffic is not encrypted. A remote caller needs the operator's own TLS-terminating proxy.",
      ].join('\n'),
    );
  });

  // The point of the block: a tool an operator NAMED and never saw again is
  // shown as dropped with the reason, not silently omitted.
  it('prints a dropped tool under the allowed list rather than omitting it', () => {
    expect(
      block(
        { ...fullConfig, mcp_export: { enabled: true } },
        { ...exported, dropped: ['terminal'] },
      ),
    ).toBe(
      [
        '## MCP export',
        '- Status: exported — `ethos mcp serve --personality engineer`',
        "- Caller's turn may use: read_file, web_search",
        "    - terminal — dropped, not in this personality's reach",
        '- Memory: none — no prefetch, no memory tools',
        '- Conversations: not exposed',
        '- Auth: localhost — stdio only; the boundary is whoever can spawn ethos as this OS user',
        '- No rate limit: an admitted client may call as often as it likes. What bounds the cost is budgetCapUsd per session key, one in-flight call per client, and revoking the key.',
        "- Loopback only, no TLS: HTTP binds 127.0.0.1 and the traffic is not encrypted. A remote caller needs the operator's own TLS-terminating proxy.",
      ].join('\n'),
    );
  });

  it('lists every dropped tool, one line each', () => {
    const sheet = block(
      { ...fullConfig, mcp_export: { enabled: true } },
      { ...exported, dropped: ['run_code', 'terminal'] },
    );
    expect(sheet).toContain("    - run_code — dropped, not in this personality's reach");
    expect(sheet).toContain("    - terminal — dropped, not in this personality's reach");
  });

  it('renders a bearer export with sessions and full memory', () => {
    expect(
      block(
        { ...fullConfig, mcp_export: { enabled: true } },
        {
          enabled: true,
          allowed: ['memory_read', 'memory_write'],
          dropped: [],
          memory: 'full',
          sessions: true,
          auth: 'bearer',
        },
      ),
    ).toBe(
      [
        '## MCP export',
        '- Status: exported — `ethos mcp serve --personality engineer`',
        "- Caller's turn may use: memory_read, memory_write",
        '- Memory: full — personality:engineer, memory_write exposed',
        "- Conversations: exposed — this client's own only, under mcp:engineer:<client>:",
        '- Auth: bearer — an sk-ethos- key scoped mcp:engineer, over stdio or HTTP',
        '- No rate limit: an admitted client may call as often as it likes. What bounds the cost is budgetCapUsd per session key, one in-flight call per client, and revoking the key.',
        "- Loopback only, no TLS: HTTP binds 127.0.0.1 and the traffic is not encrypted. A remote caller needs the operator's own TLS-terminating proxy.",
      ].join('\n'),
    );
  });

  it('names the read-only personality scope for expose_memory: scoped', () => {
    const sheet = block(
      { ...fullConfig, mcp_export: { enabled: true } },
      { ...exported, memory: 'scoped' },
    );
    expect(sheet).toContain('- Memory: scoped — personality:engineer, read-only');
  });

  it('says conversation-only when the declaration exposes no tools', () => {
    const sheet = block(
      { ...fullConfig, mcp_export: { enabled: true } },
      { ...exported, allowed: [] },
    );
    expect(sheet).toContain("- Caller's turn may use: (none) — conversation only");
  });

  // Without a registry the resolver cannot run, and the sheet says so rather
  // than restating M-D4's defaults — a second copy of them would be a second
  // thing to drift.
  it('says the slice is unresolved when the caller passes no resolved scope', () => {
    const sheet = block({ ...fullConfig, mcp_export: { enabled: true, expose_tools: 'all' } });
    expect(sheet).toContain('- Status: exported — `ethos mcp serve --personality engineer`');
    expect(sheet).toContain('- Resolved slice: not available in this rendering.');
    expect(sheet).not.toContain('- Memory:');
    expect(sheet).not.toContain('- Auth:');
  });

  it('discloses both M-D15 limitations on every exported sheet', () => {
    for (const auth of ['localhost', 'bearer'] as const) {
      const sheet = block({ ...fullConfig, mcp_export: { enabled: true } }, { ...exported, auth });
      expect(sheet).toContain('- No rate limit:');
      expect(sheet).toContain('- Loopback only, no TLS:');
    }
  });
});

// plan decision-provider-personality §4.5 / §11 — `## Decisions` renders only
// for a personality that declares `decisions`, and each resolution reason is
// visible. The resolved context comes from `resolveCharacterSheetDecisions`
// (@ethosagent/wiring, pinned in its own test); here it is hand-built.
describe('renderCharacterSheet — ## Decisions', () => {
  const base: PersonalityConfig = { id: 'researcher', name: 'Researcher' };
  const declared: PersonalityConfig = {
    ...base,
    decisions: { provider: 'typesafe', sites: { injection: 'shadow', approver: 'on' } },
  };
  const site = (
    s: Partial<CharacterSheetDecisions['sites'][number]> &
      Pick<CharacterSheetDecisions['sites'][number], 'site'>,
  ): CharacterSheetDecisions['sites'][number] => ({
    requested: 'off',
    effective: 'off',
    missingThresholds: [],
    ...s,
  });
  const section = (sheet: string): string => {
    const start = sheet.indexOf('## Decisions');
    const end = sheet.indexOf('\n\n', start);
    return sheet.slice(start, end);
  };

  it('no section when the personality declares no decisions block', () => {
    expect(renderCharacterSheet(base, '')).not.toContain('## Decisions');
  });

  it('declared values only when no resolved context is passed', () => {
    expect(section(renderCharacterSheet(declared, ''))).toBe(
      [
        '## Decisions',
        '- Decision model: typesafe',
        '- injection: shadow',
        '- approver: on',
        '- router: off',
      ].join('\n'),
    );
  });

  it('configured: host and model, R6 downgrade, inert approver, undeclared site', () => {
    const ctx: CharacterSheetDecisions = {
      provider: 'typesafe',
      configured: true,
      host: 'api.typesafe.ai',
      model: 'jev-latest',
      apiKeyRef: 'providers/typesafe/apiKey',
      apiKeyPresent: true,
      sites: [
        site({ site: 'injection', requested: 'shadow', effective: 'shadow' }),
        site({
          site: 'approver',
          requested: 'on',
          effective: 'shadow',
          reason: 'threshold-missing',
          missingThresholds: ['decisions.thresholds.approver.deny'],
          inertApprovalMode: 'manual',
        }),
        site({ site: 'router', reason: 'undeclared' }),
      ],
    };
    const sheet = renderCharacterSheet(
      declared,
      '',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      ctx,
    );
    expect(section(sheet)).toBe(
      [
        '## Decisions',
        '- Decision model: typesafe → api.typesafe.ai · model jev-latest',
        '- tool: decide (via decision model)',
        '- injection: shadow',
        '- approver: on → running shadow: `decisions.thresholds.approver.deny` missing — inert: approvalMode is manual; the approver runs only under smart',
        '- router: off',
      ].join('\n'),
    );
  });

  it('not-configured, no-provider and no-key each say what runs', () => {
    const render = (ctx: CharacterSheetDecisions) =>
      section(
        renderCharacterSheet(
          declared,
          '',
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          ctx,
        ),
      );
    const offSites = (reason: 'not-configured' | 'no-provider') => [
      site({ site: 'injection', requested: 'shadow', reason }),
      site({ site: 'approver', reason: 'undeclared' }),
      site({ site: 'router', reason: 'undeclared' }),
    ];
    const notConfigured = render({
      provider: 'typesafe',
      configured: false,
      sites: offSites('not-configured'),
    });
    expect(notConfigured).toContain(
      '- Decision model: typesafe — not configured on this machine; every site runs off',
    );
    expect(notConfigured).toContain('- injection: shadow → off');

    const noProvider = render({ configured: false, sites: offSites('no-provider') });
    expect(noProvider).toContain('- Decision model: (none) — sites need `decisions.provider`');
    expect(noProvider).toContain('- injection: shadow → off');

    const noKey = render({
      provider: 'typesafe',
      configured: true,
      host: 'api.typesafe.ai',
      model: 'jev-latest',
      apiKeyRef: 'providers/typesafe/apiKey',
      apiKeyPresent: false,
      sites: [site({ site: 'injection', requested: 'shadow', effective: 'shadow' })],
    });
    expect(noKey).toContain(
      "no key at vault ref providers/typesafe/apiKey; every site runs today's path",
    );
    // plan decision-tool D15 — the tool line follows `configured` alone: it
    // prints with no key (the call then answers not_available), never when
    // the provider is missing or unconfigured.
    expect(noKey).toContain('- tool: decide (via decision model)');
    expect(notConfigured).not.toContain('tool: decide');
    expect(noProvider).not.toContain('tool: decide');
  });
});
