import type { MissionToolEffect, MissionToolMetaTable } from '@ethosagent/types';
import { normalizeGitRemotePath } from './git-remote';

const NONE: MissionToolEffect = { effect: 'none' };
const refuse = (code: string): MissionToolEffect => ({ effect: 'refuse', code });

const SHELL_TARGET = 'workspace:local';

// Pieces of the curl/wget patterns below, named so each pattern reads as a sentence.
/** A command's argument span: ends at `;` `&` `|` or a newline; a backslash-newline continues it. */
const ARGS = String.raw`(?:[^;&|\n]|\\\n)*`;
/** A body-sending HTTP method name, any case (the short flags beside it are case-sensitive). */
const WRITE_METHOD = String.raw`['"]?(?:[Pp][Oo][Ss][Tt]|[Pp][Uu][Tt]|[Pp][Aa][Tt][Cc][Hh]|[Dd][Ee][Ll][Ee][Tt][Ee])\b`;
/** No-argument curl short flags that may precede an upload flag in one cluster (`-sd`, `-fsSL -X`). */
const CURL_PLAIN = '[sSfLikvgqIjN#]*';

// Every alternative is one regex so a command cannot pick the first and slip past the second.
const EXTERNAL_COMMANDS: RegExp[] = [
  /(^|[;&|(\s'"])git(\s+-[a-zA-Z]\s+\S+|\s+--?\S+)*\s+(push|remote\s+(set-url|add))\b/,
  /(^|[;&|(\s'"])gh\s/,
  // curl: the argument span ends at `;` `&` `|` or a newline (a backslash-newline continues it), so a
  // `-d`/`-T`/`-F` on a later line (`[ -d dir ]`, `read -t 5`) is not blamed on the curl. It does not
  // end at `)` (`curl "$(cat f)" -d x` must still be refused). Short flags are case-sensitive
  // (`-f` fail, `-D` dump-header and `-t` are read-only); only the method name is not. A flag cluster
  // (`-sd`, `-fsSL -X`) counts when every letter before the upload flag is a no-argument one.
  new RegExp(
    String.raw`(^|[;&|(\s])curl\b${ARGS}(` +
      String.raw`\s-${CURL_PLAIN}[dFT](?![A-Za-z])` + // -d -F -T, alone or last in a cluster
      String.raw`|\s--(data|upload-file|form|json)` +
      String.raw`|\s(-${CURL_PLAIN}X|--request)[\s=]*${WRITE_METHOD}` +
      ')',
  ),
  // wget: `-T` is its timeout, so only the long body/method options count.
  new RegExp(
    String.raw`(^|[;&|(\s])wget\b${ARGS}(\s--(post-|body-)|\s--method[\s=]*${WRITE_METHOD})`,
  ),
  /(^|[;&|(\s])(npm|pnpm|yarn)\s+publish\b/,
  /(^|[;&|(\s])docker\s+push\b/,
  /(^|[;&|(\s])(ssh|scp|sftp)\s/,
  new RegExp(String.raw`(^|[;&|(\s])rsync\b${ARGS}\S+:\S`),
];

/**
 * Classifies a shell command: `{ refuse: 'use_mission_tool' }` for one that pushes, opens or merges a
 * change, publishes, uploads or logs in somewhere, otherwise sandbox-local work.
 *
 * This is a TRIPWIRE, not the boundary: a shell can reach the network in more ways than a regex
 * lists (`python -c`, `node -e`, a script it wrote a line earlier). The boundary is the box: no
 * credential is placed inside it and no remote except the granted local bare repo is writable from
 * it (plan D-P2-6, Task 2.4/2.7). The tripwire exists so the common honest mistake is refused with
 * a message that names the mission tool to use. Pinned by `mission-grant-gate.test.ts`, "terminal".
 */
export function terminalEffect(command: string): { refuse: string } | { local: true } {
  for (const re of EXTERNAL_COMMANDS) if (re.test(command)) return { refuse: 'use_mission_tool' };
  return { local: true };
}

/**
 * `optional`: the tool has its own default command (`run_tests`, `lint`), so an absent field runs
 * that default, which is local. A present non-string is still unreadable.
 */
const shellTool = (field: string, optional = false): MissionToolEffect => ({
  effect: 'class',
  classOf(args) {
    const raw = args[field];
    if (optional && raw === undefined) return { class: 'workspace', target: SHELL_TARGET };
    // A command we cannot read is not known to be local.
    if (typeof raw !== 'string') return { refuse: 'command_unreadable' };
    const verdict = terminalEffect(raw);
    return 'refuse' in verdict ? verdict : { class: 'workspace', target: SHELL_TARGET };
  },
});

/**
 * `git_push` (extensions/tools-missions) names its remote in `args.remote`. The target is
 * `git:<normalized path>`; a remote that is not an absolute path (a URL, a relative path) keeps its
 * raw spelling so the refusal logs what was asked, and it can never equal a normalized grant, so
 * `grantCovers` answers `out_of_grant`. Enforcer: `gitCovers` (`act/grant-gate.ts`); pinned by
 * `grant-git-remote.test.ts`. A non-string remote is refused `remote_unreadable`.
 */
export const GIT_PUSH_META: MissionToolEffect = {
  effect: 'class',
  classOf(args) {
    const raw = args.remote;
    if (typeof raw !== 'string') return { refuse: 'remote_unreadable' };
    return { class: 'git_push', target: `git:${normalizeGitRemotePath(raw) ?? raw}` };
  },
};

/**
 * `git_merge` (extensions/tools-missions, level 2) names its remote in `args.remote`, exactly like
 * `git_push`: target `git:<normalized path>`, class `git_merge`. Enforcers: `LEVEL_ACTION_CLASSES`
 * (`above_level` at level 1) and `gitCovers` (`out_of_grant` for any other remote), both through
 * `grantCovers`; pinned by `merge-gate.test.ts`.
 */
export const GIT_MERGE_META: MissionToolEffect = {
  effect: 'class',
  classOf(args) {
    const raw = args.remote;
    if (typeof raw !== 'string') return { refuse: 'remote_unreadable' };
    return { class: 'git_merge', target: `git:${normalizeGitRemotePath(raw) ?? raw}` };
  },
};

function table(entries: Record<string, MissionToolEffect>): MissionToolMetaTable {
  return entries;
}

const none = (names: string): Record<string, MissionToolEffect> =>
  Object.fromEntries(
    names
      .split(/\s+/)
      .filter(Boolean)
      .map((n) => [n, NONE]),
  );
const refused = (code: string, names: string): Record<string, MissionToolEffect> =>
  Object.fromEntries(
    names
      .split(/\s+/)
      .filter(Boolean)
      .map((n) => [n, refuse(code)]),
  );

/** Tools that touch the HOST filesystem through `ctx.scopedFs`: refused `host_fs` for a mission goal. */
export const HOST_FS_TOOLS = [
  'read_file',
  'write_file',
  'patch_file',
  'search_files',
  'render_file',
  'render_image',
  'render_pdf',
  'render_ui',
  'world_export',
] as const;

/**
 * What a mission goal's call to each existing tool does, by name. A tool that is not here, nor in
 * the mission-tool table wiring merges in, is refused `tool_unclassified`: a new tool cannot reach a
 * mission goal until someone classifies it. Enforcer: `decideMissionCall`
 * (`act/grant-gate.ts`); pinned by `packages/wiring/src/__tests__/mission-tool-census.test.ts`
 * (every tool of a fully built registry has an entry) and `mission-grant-gate.test.ts`.
 *
 * `none` means sandbox-local or read-only. `refuse` means an effect on the outside world or on
 * Ethos's own state that a mission must reach through a mission tool (or never): outbound messages,
 * browser interaction, spend, scheduling, delegation, self-modification, shared state.
 * Limitation: box egress is not checked (`assertMissionPosture` has no port that reports it before
 * a box is open), so a box with open egress can still send out what the mission read from the repo.
 * `private_read` keeps the owner's memory and sessions out of that reach.
 * Limitation: MCP tools (`mcp__*`) are named by the operator's servers, appear in no table, and are
 * therefore refused.
 * `host_fs` (`HOST_FS_TOOLS`) keeps the tools that read or write files through `ctx.scopedFs` away
 * from a mission goal: `read_file`, `write_file`, `patch_file`, `search_files`, `render_file`,
 * `render_image`, `render_pdf`, `render_ui` and `world_export` run on the HOST (`ScopedFsImpl`,
 * `packages/core/src/capability-resolver.ts`), never in the box, whatever the sandbox posture says.
 * A mission goal edits files with `terminal`, `run_code`, `run_tests` and `lint`, which the posture
 * routes into the box. The goal's toolset also drops the four file tools
 * (`MissionActBinding.toolset`, `packages/wiring/src/mission-act-binding.ts`); pinned by
 * `mission-grant-gate.test.ts` ("host file tools are refused host_fs"), `mission-tool-census.test.ts`
 * (every tool with `capabilities.fs_reach` is a refusal) and
 * `mission-act-wiring.test.ts`. The ACP gate reads `ACP_TOOL_META` instead: a coding agent's own
 * edits happen inside its box, and `edit` maps to `write_file` there.
 * `host_process` (`process_*`) keeps the process tools away from a mission goal: they read the
 * dataDir-wide HOST registry, so they are not box-scoped whatever the posture says.
 * The shell tools are routed into the box by the 2.4b posture. That is enforced by
 * `assertMissionPosture` (`act/posture.ts`), called from `MissionActGuard.check` (`act/guard.ts`):
 * a mission at level 1 or above whose provider is the host (`posture_local`), absent
 * (`posture_no_sandbox`) or whose tools cannot be shown to run in the box (`posture_unknown`) is
 * refused, and one with no posture port at all is refused `posture_unchecked`; pinned by
 * `mission-posture.test.ts` and `mission-act-guard.test.ts`, "posture_unchecked". Nothing here
 * checks where an individual tool call writes; the posture is a fact about the whole box. The
 * posture also requires `goals` in `execution.sandbox.workloads` (`createMissionPosturePorts`,
 * `packages/wiring/src/mission-act-wiring.ts`), else a `goal:` command would run on the
 * personality's normal backend, which can be the host.
 * Limitation: the tools refused `network_tool` fetch arbitrary URLs or call a search service, so
 * they are refused outright; classes decided by `grant.network.allow` arrive in Task 2.5.
 * `quora_search`, `linkedin_search`, `youtube_*` and `gsc_*` call fixed services and stay `none`;
 * nothing here limits what they send.
 */
export const STATIC_TOOL_META: MissionToolMetaTable = table({
  // The goal-internal tools a goal turn is told to call on its OWN goal (goal-runner prompts.ts) are
  // `none`: `goal_propose_checks` takes no goal id and derives it from the planning session key
  // (tools-goals `goalIdFromPlanSession`, pinned by propose-checks.test.ts), so it can only draft for
  // the calling turn's goal; `goal_complete` only signals the runner. `goal_create` stays `shared_state`.
  // Pinned by packages/wiring/src/__tests__/mission-tool-census.test.ts.
  ...none(`
    run_code
    todo_add todo_clear todo_list todo_set todo_update
    skill_view skill_read get_skill skills_list
    list_available_models list_available_skills list_available_tools list_personalities
    list_team list_team_patterns
    diagnose sandbox_inspect emit_card
    browser_back browser_scroll
    browser_screenshot browser_computed_style browser_console browser_get_images
    quora_search linkedin_search
    youtube_search youtube_comments gsc_queries gsc_sites
    render_html
    watcher_list task_status task_logs task_result goal_status kanban_list kanban_show
    goal_propose_checks goal_complete
    dashboard_list_panels dashboard_export initiative_get initiative_list initiative_search
    initiative_brief world_query world_neighbours world_history
  `),
  ...refused('host_fs', HOST_FS_TOOLS.join(' ')),
  terminal: shellTool('command'),
  // The process tools read or act on the dataDir-wide HOST process registry
  // (extensions/tools-process/src/index.ts listProcesses/readProcessLogs), not the box; their
  // sessions are not scoped to the mission. Refused `host_process`; pinned by
  // `mission-grant-gate.test.ts` ("host process tools").
  ...refused(
    'host_process',
    'process_start process_list process_logs process_stop process_wait process_watch',
  ),
  // run_tests and lint hand `command` to `bash -c` (extensions/tools-code/src/index.ts); absent
  // means the tool's own default.
  run_tests: shellTool('command', true),
  lint: shellTool('command', true),
  ...refused('owner_ask', 'clarify decide'),
  // MSN-002: the posture cannot show the box has no egress, so a mission never reads the owner's
  // private memory or session history (injected text could not then be leaked through the box).
  ...refused(
    'private_read',
    'memory_read team_memory_read team_memory_search session_list_by_date session_search get_session_events get_observability get_error_log',
  ),
  ...refused(
    'network_tool',
    `
    web_extract browse_url browser_navigate web_search engine_ask x_search
    reddit_search reddit_thread reddit_web_search`,
  ),
  ...refused(
    'external_interaction',
    `browser_click browser_type browser_press browser_dialog browser_fill_credential
     browser_request_takeover browser_vision_click browser_vision_type meet_join voice_session call`,
  ),
  ...refused('outbound_message', 'a2a_send send_message broadcast_to_agents'),
  ...refused('spend_tool', 'image_generate think_deeper vision_analyze video_analyze'),
  ...refused('human_only', 'apply_remedy'),
  ...refused(
    'scheduling_not_allowed',
    'cron watcher_create watcher_delete watcher_pause watcher_resume',
  ),
  ...refused(
    'delegation_not_allowed',
    'delegate_task dispatch_team route_to_agent agent_consult mixture_of_agents task_cancel task_steer',
  ),
  ...refused(
    'self_modification',
    `memory_write skill_propose skills_pending_approve skills_pending_list skills_pending_reject
     skills_pending_view propose_self_amendment scaffold_personality scaffold_team`,
  ),
  ...refused(
    'shared_state',
    `team_memory_write goal_create kanban_archive kanban_assign kanban_block
     kanban_comment kanban_complete kanban_create kanban_create_goal kanban_create_swarm
     kanban_decompose kanban_heartbeat kanban_link kanban_unblock kanban_update_status
     dashboard_add_panel dashboard_create dashboard_import dashboard_save dashboard_set_params
     dashboard_update_panel dashboard_update_panel_layout initiative_add_ideas initiative_budget
     initiative_define initiative_ideas initiative_note initiative_propose
     world_assert world_build world_close world_import world_propose world_schema_change`,
  ),
});
