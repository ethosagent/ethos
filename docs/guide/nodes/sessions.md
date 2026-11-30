---
id: sessions
kind: concept
title: Sessions
summary: "A session is a stored conversation, keyed by where it happens: the CLI keys on the working directory, a channel on the chat."
docs: { label: "Why sessions follow the directory", href: /docs/using/explanation/sessions-and-history }
links:
  - { label: "Glossary: session", href: "/docs/getting-started/glossary#session" }
edges:
  - { to: more-extensions, kind: implements, why: "Includes `session-sqlite`, the SQLite `SessionStore`" }
  - { to: gateway, kind: relates, why: "The gateway keys a session per chat and runs one turn at a time in it" }
---
The default `SessionStore`, `SQLiteSessionStore` in `extensions/session-sqlite`, runs SQLite in WAL mode with a `messages_fts` FTS5 index behind `session_search`.

`ethos chat` keys a session as `cli:` plus the basename of the current directory, so each project keeps its own history. `/new` moves to a fresh key and keeps the old row. `/personality` changes the role, not the session.

In code, `getMessages({ limit })` returns the newest N messages, not the oldest.
