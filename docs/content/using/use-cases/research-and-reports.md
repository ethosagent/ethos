---
title: "Research and reports"
description: "Have an agent research a topic on the web and from your own files, then deliver a formatted PDF report you download from the dashboard."
kind: how-to
audience: user
time: "15 min"
updated: 2026-12-05
---

Hand over a question and a few source files; get back a formatted PDF you can forward. The agent searches the web, reads what you uploaded and writes the report into a folder you can open from the browser.

## Task

Give a research agent a working folder and the `render_pdf` tool, then ask it for a report.

## Result

A personality called `analyst`, copied from the built-in `researcher`, writes `report.pdf` into its own working directory, and the **Documents** page of the dashboard lists it for download.

## Prereqs

- Ethos installed with a model connected ([Quickstart](../quickstart.md)) and `ethos serve` running.
- A web search API key (Exa, Tavily or Brave Search) for `web_search`.
- A browser `render_pdf` can drive: it tries Playwright's Chromium, then an installed Chrome or Edge. If you have neither, run `npx playwright install chromium`.

## Steps

### 1. Copy the researcher personality

The built-in `researcher` cannot write files. Copy it into a [personality](../../getting-started/glossary.md#personality) (a directory of files that decides the agent's tools, memory, and model) you can change:

```bash
ethos personality create analyst --from researcher
```

```
Created personality "analyst" from "researcher"
Test: ethos chat --personality analyst
```

### 2. Give it a folder and the PDF tool

Add two tools to `~/.ethos/personalities/analyst/toolset.yaml`:

```yaml
- write_file
- render_pdf
```

Add a working directory to `~/.ethos/personalities/analyst/config.yaml`:

```yaml
fs_reach.workdir: ${ETHOS_HOME}/workspace/${self}
```

Files the agent writes with a relative path now land in `~/.ethos/workspace/analyst/`. `render_pdf` refuses a path outside the personality's write reach (`ScopedFsImpl.checkReach`, see the [Browser tools reference](../../building/reference/browser-tools.md#capabilities)).

### 3. Upload your sources (optional)

Open `http://localhost:3000/documents`, pick `analyst` in the header, then **Upload** a PDF, spreadsheet export or notes file. The agent reads it by its bare name. Details: [Upload a file into the agent's folder](../how-to/upload-agent-files.md).

### 4. Ask for the report

Chat with `analyst` in the dashboard or with `ethos chat --personality analyst`:

```text
Research the current state of home battery storage prices in Europe. Use web
search and my uploaded notes.md. Write a two-page report as a complete HTML
document with a summary, a table and sources, then render it to report.pdf.
```

The agent calls `web_search` and `web_extract`, then `render_pdf` with your HTML and `path: report.pdf`. The tool result names the file it wrote and attaches a preview of page one.

## Verify

Reload the **Documents** page. `report.pdf` is listed with its size and time; click it to download.

## Troubleshoot

| Symptom | Cause | Fix |
|---|---|---|
| `No browser could render the PDF. Methods tried: …` | No Chromium, Chrome or Edge could launch | Run `npx playwright install chromium`. The HTML was saved beside the requested path. |
| Documents says the personality is unconfigured | No `fs_reach.workdir` | Add the line from step 2. |
| `No web search provider is configured` | `web_search` has no key | Store a key for Exa, Tavily or Brave Search. |

For a report on a schedule, add `cron` to the toolset and ask the agent to schedule it: [Schedule tasks with cron](../how-to/schedule-tasks-with-cron.md). More on working folders: [Retrieve files the agent wrote](../how-to/retrieve-agent-files.md).
