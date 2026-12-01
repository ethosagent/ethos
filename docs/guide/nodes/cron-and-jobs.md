---
id: cron-and-jobs
title: Cron and background jobs
lead: "Cron lets an agent do something on a schedule, such as a briefing every weekday at 8am. Background jobs let long work carry on outside a chat."
summary: "Cron runs a personality's prompt on a schedule, and background jobs carry long work outside a chat turn. Both need a long-running process."
docs: { label: "Schedule tasks with cron", href: /docs/using/how-to/schedule-tasks-with-cron }
links:
  - { label: "Cron tool reference", href: /docs/building/reference/cron-tools }
snippet:
  lang: ts
  code: |-
    cron({
      action: "create",
      name: "Morning Briefing",
      schedule: "0 8 * * 1-5",
      prompt: "Summarise overnight Slack alerts, the deploy log, and pending PRs."
    })
  from: /docs/using/how-to/schedule-tasks-with-cron
where:
  - { path: extensions/cron, why: "`CronScheduler`, which fires scheduled prompts" }
  - { path: extensions/job-store, why: "`SQLiteJobStore`, the shared `jobs.db`" }
  - { path: extensions/job-runner, why: "Runs claimed background jobs" }
related:
  - { to: gateway, why: "`ethos gateway start`, `ethos serve` and `ethos boot` run the scheduler" }
---
The `cron` tool lets a personality create a job from a cron schedule and a prompt, and pins the job to the personality that made it. `CronScheduler` in `extensions/cron` fires the prompt through the agent loop.

The scheduler runs under `ethos gateway start`, `ethos serve` or `ethos boot`; `ethos chat` and one-shot `ethos cron` start none.

Background jobs are rows in a shared `jobs.db` (`SQLiteJobStore`). A `BackgroundExecutor` claims each queued row and runs it.
