---
title: "Why does a mission act on its own, and what keeps it inside its limits?"
description: "What a mission is, the five levels and the two available today, standard and YOLO mode, and the safety envelope that bounds an autonomous run."
kind: explanation
audience: user
slug: missions
updated: 2026-12-07
---

## Context

A mission is a job you hand to a [personality](../../getting-started/glossary.md#personality) (a directory of files that decides the agent's tools, memory, and model) and then leave running: "grow sign-ups for the habit coach", "keep this repo's CI green". It plans, does the work in a sandbox box, opens pull requests, reports back, and asks you only when it needs a decision. You own the charter. The mission owns the work.

That is also the risk. An agent that acts without you watching can spend money, push code or message people, and a prompt injected into a README or a CI log can try to steer it. So a mission is not a looser chat. It is a chat turn wrapped in a fixed set of limits, and this page explains each limit and the file that enforces it. The limits are published as the `G-MSN-*` rows of the [guarantee register](../../security/security-boundary.md#register); what they do not cover is under [Gaps, disclosed](../../security/security-boundary/beyond-the-register.md#gaps).

## Discussion

### What a mission is

A mission is one charter file, `~/.ethos/missions/<id>/charter.yaml`. It names the personality, the outcome, the level, the mode, the versions to ship (each with a "done when" check), a `grant` and a stop date. Only an owner can save, widen or activate it. A charter that is invalid, expired or above the constitution's ceilings does not run: `MissionActGuard.check` ([guard.ts](../../../../extensions/mission-runner/src/act/guard.ts)) re-reads it before every tool call, and turning `missions.enabled` off in the constitution stops the mission at the next tick ([G-MSN-ACTIVE](../../security/security-boundary/mission-guarantees.md#g-msn-active)).

### Levels

The level says what kind of effect a mission may have. A level is a ceiling, and the grant (below) says which of the permitted things it may touch.

| Level | The mission may | Available today |
|---|---|---|
| L0 | Plan and report. It runs nothing. | Yes |
| L1 | Work inside a sandbox box, open pull requests, push to a granted local bare repo. | Yes |
| L2 | Merge. | No |
| L3 | Deploy. | No |
| L4 | Create repos and services, spend money, take irreversible actions. | No |

L0 to L3 are available; L4 is not. `MAX_AVAILABLE_LEVEL` is 3 in [charter.ts](../../../../extensions/mission-runner/src/charter.ts), and a charter above it is refused at save, at load and on every call ([G-MSN-LEVEL](../../security/security-boundary/mission-guarantees.md#g-msn-level)). The L4 tools (repo and service creation) exist but are unreachable until a release raises that number.

### Standard and YOLO

A mission runs in one of two modes. In **standard** mode, a call that falls inside a named part of the grant (for example a pull request on a repo the grant lists) is allowed and logged. Anything else that needs a person becomes a question to you, and the work it blocks waits while the mission carries on with other items. In **YOLO** mode the mission decides for itself instead of asking: an in-grant call is allowed, an out-of-grant call is refused, and either way the mission writes a `decision` row with the actor `mission:auto` before it acts. YOLO never waits on you.

YOLO is not a bigger grant. It removes the question, not the limit. The grant, the level, the hardline (the terminal commands that are always refused) and your deny rules apply in both modes ([G-MSN-HARDLINE](../../security/security-boundary/mission-guarantees.md#g-msn-hardline)).

`missions.allowYolo` in the constitution is the switch. YOLO is active only when the mission's mode is `yolo` and `allowYolo` is true, and the flag is read again on every call and at every level (`yoloActive` in [yolo-active.ts](../../../../extensions/mission-runner/src/yolo-active.ts)). With the flag off, a YOLO charter is refused at save (`yolo_not_allowed`) and a running YOLO mission pauses. The tests run both settings at each of L0 to L4 ([G-MSN-YOLO](../../security/security-boundary/mission-guarantees.md#g-msn-yolo)).

### The safety envelope

Five parts keep a mission inside its limits.

**The grant gate.** Every tool call a mission makes is classified (read, write in the box, pull request, push, spend, and so on) and checked against the charter's grant at the mission's level. A tool with no classification is refused. The refusal is written to the timeline before the call is skipped ([G-MSN-GRANT](../../security/security-boundary/mission-guarantees.md#g-msn-grant)). The tools that read your private memory and session history are refused for a mission, and its turns do not load your personality's memory into the prompt (stated at G-MSN-GRANT, with the file that enforces it). An irreversible class (payment, outbound message, domain purchase) needs L4 and an explicit capped entry ([G-MSN-IRREV](../../security/security-boundary/mission-guarantees.md#g-msn-irrev)); whether the run has read untrusted content is checked by the irreversible tools themselves, not by the gate. A coding agent working for a mission passes the same gate ([G-MSN-ACP](../../security/security-boundary/mission-guarantees-repo.md#g-msn-acp)).

**The ledger and undo.** Before an external effect runs, the mission records an `intent` row, and settles it afterwards. A row left in doubt is reconciled by probing the target. A reversible action carries its undo recipe, and `ethos missions undo <action-id>` reverses it. Undo is for an owner only ([G-MSN-LEDGER](../../security/security-boundary/mission-guarantees.md#g-msn-ledger)).

**Budget caps and the market.** A mission reserves money before it spends it. Reservations plus committed spend never pass the mission's day, total or one-off cap, nor the global `missions.maxUsdPerDay`, even with two processes ([G-MSN-BUDGET](../../security/security-boundary/mission-guarantees.md#g-msn-budget)). If the constitution sets no global ceiling, nothing above $0 is allowed. The market gives each mission a share of that ceiling, and a share can only lower a mission's cap, never raise it. A woken turn whose provider reports no usage is charged the amount reserved for it, and a `usage_unreported` note says so.

**The box.** At L1 and above a mission acts only when its file and shell tools run inside a sandbox box, not on your host ([G-MSN-POSTURE](../../security/security-boundary/mission-guarantees.md#g-msn-posture)). A tripped circuit breaker pauses one action class until you resume it; under YOLO the mission resumes it itself after a cool-down, and holds it for you only after it keeps failing ([G-MSN-BREAKER](../../security/security-boundary/mission-guarantees.md#g-msn-breaker)).

**Owner surfaces.** Who may change what a mission can do depends on where they are. Only owner actors widen a charter, raise a level, activate, leave an owner pause, decide a question or undo ([G-MSN-OWNER](../../security/security-boundary/mission-guarantees.md#g-msn-owner)).

| Surface | What it may do |
|---|---|
| Web, owner session | Everything, including save, activate, stop, widen and settings. |
| Web or phone, API key | Read, answer, pause, resume and undo, nine methods in all. Resume and undo carry the key's id in the audit row. Save, activate, stop and widen are refused. |
| CLI (`ethos missions`) | Everything an owner may do, including `ethos missions save <charter.yaml>`, which saves a draft and needs `--confirm-widen` to widen an existing mission. It refuses save, resume and undo from an agent's shell as a tripwire, not a boundary. |
| Chat card | Decide, pause or undo, only when the tapper is the platform's configured owner ([G-MSN-TAP](../../security/security-boundary/mission-guarantees.md#g-msn-tap)). |
| MCP and ACP clients | Read, pause, skip a question, and save a draft charter that an owner must activate. Choosing an option, resume, undo and widen are refused `owner_surface_required` ([G-MSN-SURFACE](../../security/security-boundary/mission-guarantees.md#g-msn-surface)). |

An owner approval allows one retried call with the same tool and arguments, within 24 hours, and the argument text you read has bidi and zero-width characters escaped so it shows what runs ([G-MSN-APPROVE](../../security/security-boundary/mission-guarantees.md#g-msn-approve)).

### Events from outside

A mission can be woken by an event, such as a CI failure reported by a webhook. A mission webhook needs an HMAC secret, is capped at 1 MiB, and only queues a wake-up; it never starts a turn ([G-MSN-HOOK](../../security/security-boundary/mission-guarantees.md#g-msn-hook)). A wake is deduped on its event, bounded to 20 pending events and two concurrent turns, and runs through the grant gate like any other turn ([G-MSN-WAKE](../../security/security-boundary/mission-guarantees.md#g-msn-wake)).

## Trade-offs

- **Autonomy against attention.** Standard mode costs you a decision each time the grant does not name an action; YOLO costs you the chance to say no. Read a few weeks of standard-mode `decision` rows before you turn `allowYolo` on.
- **A narrow remote.** A connected coding agent cannot resume or undo, so a prompt-injected agent cannot release your brake. The price is that those two verbs need the web, the terminal or a card.
- **The box is the boundary.** The posture proves tools run in a box, not that the box has no network. A mission therefore refuses the tools that read your private memory and session history and skips the memory prefetch on its turns (`read_file` is not covered), and you should pick a sandbox provider without network access. The CLI's agent-shell check is a tripwire and does not replace this.
- **Four levels today.** L0 to L3 run. L4 is built and tested but switched off. Treat any mission YAML that asks for L4 as a plan for a later release.

## See also

- [Guarantee register: the mission rows](../../security/security-boundary/mission-guarantees.md#g-msn-grant)
- [Gaps, disclosed: mission limitations](../../security/security-boundary/beyond-the-register.md#gaps)
- [Why is personality the unit?](what-is-a-personality.md)
- [What are initiatives?](initiatives.md)
- [Security controls](../../security/controls.md)
