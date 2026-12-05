---
title: "Second brain"
description: "Turn notes and saved links into something an agent answers from: an Obsidian vault it files into nightly, a link archive with a weekly digest, and memory."
kind: how-to
audience: user
time: "20 min"
updated: 2026-12-05
---

Ask "what did I decide about the pricing model?" or "what was that article on vector databases?" and get an answer with a link to your own note. The agent files what you give it, in your format, and tidies up every night.

## Task

Give an agent your notes and links as long-term memory it can search, file into and summarise.

## Result

An **Archivist** works inside your Obsidian vault and distils each day into linked notes every night. An **Archiver** files every link you send it into a markdown archive and sends a weekly digest. Both remember your preferences in their [memory](../../getting-started/glossary.md#memory) (plain-markdown `MEMORY.md` and `USER.md` files the agent reads every turn).

## Prereqs

- Ethos installed with a model connected, and `ethos serve` running ([Your first 30 minutes](../tutorials/first-30-minutes.md), steps 1–3).
- For the vault: an Obsidian vault folder on the machine that runs Ethos. Any folder of markdown files works.
- No API keys: both recipes are tagged `no-credentials`.

## Steps

### 1. Install the obsidian-second-brain recipe

Open **Recipes** → **Obsidian second brain** → **Set up Archivist**. Under **How to install**, choose one:

| Choice | What it does |
|---|---|
| **Create Archivist** (Recommended) | A new personality, `obsidian-archivist`, with the vault as its working directory. |
| **Attach to an existing personality** | Adds the file tools, the vault and a `## Your Obsidian vault` section to a personality you created. Built-ins are not in the list. |

Enter **Vault folder** as an absolute path with a trailing slash (`/Users/you/Notes/`; `~` is not expanded) and a **Nightly consolidation time** (default `30 23 * * *`). Install.

Start with Archivist: every tool it gets reads or writes local files, memory or its schedule (`read_file`, `write_file`, `patch_file`, `search_files`, `memory_read`, `memory_write`, `cron`, `clarify`), so it has no web tool to send a note anywhere.

### 2. Teach it your conventions

Send the recipe's starter prompt in chat:

```text
Read my vault's conventions — where daily notes live, how links and
frontmatter are written — and tell me how you'll file things before you
write anything.
```

Correct anything it gets wrong; it stores the corrections in memory.

### 3. Install the link-archiver recipe

Open **Recipes** → **Link archiver** → **Set up Archiver**. Keep the **Weekly digest time** default (`0 9 * * 0`, Sunday 09:00) or change it. Install, then paste links into chat:

```text
archive this, tag it homelab: https://example.com/some-article
```

Archiver fetches the page, writes a summary to `archive/YYYY/MM/<slug>.md`, adds a line to `archive/INDEX.md` and replies with the tags it chose. To forward links from your phone, bind a Telegram bot to Archiver on the **Communications** page and restart the gateway.

### 4. Ask your second brain

```text
What did I send you about vector databases a couple of months ago?
```

Archiver's instructions have it search its index in memory, then the archive files, and answer with links. Ask Archivist about anything in the vault the same way.

## Verify

```bash
ethos cron list
```

```
  vault-consolidation (vault-consolidation) — ▶ active
    Schedule    : 30 23 * * *
    Personality : obsidian-archivist
  ...
  weekly-digest (weekly-digest) — ▶ active
    Schedule    : 0 9 * * 0
    Personality : archiver
```

Open the **Memory** page in the dashboard and pick either personality to read what it has stored. After the first nightly run, open today's daily note in your vault: the job asks Archivist to append a `## Distilled by Archivist` section linking the notes it touched.

## Troubleshoot

| Symptom | Cause | Fix |
|---|---|---|
| The agent cannot read a vault note | The vault path starts with `~`, which is not expanded | Reinstall with the absolute path, ending in `/` so the reach does not also match a sibling folder. |
| Nothing was distilled overnight | No `ethos serve` or gateway was running at the consolidation time | Keep one running; a missed run is skipped, and the next night covers both days. |
| A paywalled link was archived without content | The page would not fetch | Expected: Archiver tags it `unread` and keeps the URL plus whatever you pasted. Paste the text yourself if you need it. |

More: [Recipes reference](../reference/recipes.md#obsidian-second-brain), [Why MEMORY.md and USER.md, not a vector store?](../explanation/memory-model.md), [Retrieve files the agent wrote](../how-to/retrieve-agent-files.md).
