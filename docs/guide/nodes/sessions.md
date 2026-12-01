---
id: sessions
title: Sessions
lead: "A session is one saved conversation. In the terminal each project folder gets its own; in a chat app each chat gets its own."
summary: "A session is a stored conversation, keyed by where it happens: the CLI keys on the working directory, a channel on the chat."
docs: { label: "Why sessions follow the directory", href: /docs/using/explanation/sessions-and-history }
links:
  - { label: "Glossary: session", href: "/docs/getting-started/glossary#session" }
where:
  - { path: extensions/session-sqlite, why: "`SQLiteSessionStore`, the default session store" }
related:
  - { to: gateway, why: "The gateway keys a session per chat and runs one turn at a time in it" }
---
The default `SessionStore`, `SQLiteSessionStore` in `extensions/session-sqlite`, runs SQLite in WAL mode with a `messages_fts` FTS5 index behind `session_search`.

`ethos chat` keys a session as `cli:` plus the basename of the current directory, so each project keeps its own history. `/new` moves to a fresh key and keeps the old row. `/personality` changes the role, not the session.

In code, `getMessages({ limit })` returns the newest N messages, not the oldest.
