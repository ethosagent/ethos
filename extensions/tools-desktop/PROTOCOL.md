# desktopd wire protocol, version 1

`desktopd` is the Node program that runs inside the desktop container
(`/opt/ethos/desktopd.js`, built from `src/daemon/desktopd.ts`). The host starts it with
`docker exec -i <container> node /opt/ethos/desktopd.js [--eval]` and talks to it over stdio.
The container has no network and no published ports; this channel is the only way in.

Framing: newline-delimited JSON, UTF-8, one object per line, in both directions. stdout carries
protocol replies only. Diagnostics are JSON lines on stderr.

## Envelope

Request: `{ "v": 1, "id": <number|string>, "op": "<name>", ...args }`

Reply, success: `{ "id": <id>, "ok": true, ...result }`

Reply, failure: `{ "id": <id|null>, "ok": false, "code": "<code>", "error": "<message>" }`

Replies come back in request order. The host matches them by `id` anyway
(`src/host/ndjson-channel.ts`). `id` is `null` only when the request had no usable id
(malformed JSON, oversize line).

Limits: a request line is at most 8 MiB. A longer line is answered with `too_large` (`id: null`),
skipped up to its newline, and the daemon keeps running. The host's default per-op timeout is
10 s; a request may carry a host-side `timeoutMs`, which the channel strips before sending.

## Error codes

| code | meaning |
|---|---|
| `input_invalid` | malformed request, wrong version, out-of-range or non-integer coordinate, bad key combo, bad base64 |
| `unknown_op` | no such op |
| `forbidden` | path outside Outbox, symlink, non-allowlisted eval binary |
| `not_found` | file or Outbox missing |
| `too_large` | line over 8 MiB, chunk over 1 MiB, file over 25 MiB |
| `timeout` | a subprocess was killed on its deadline |
| `exec_failed` | xdotool, scrot or tesseract failed |
| `eval_disabled` | an eval op without `--eval` |

Coordinates are screen pixels, integers inside the screen, never clamped.

## Ops

| op | args | result |
|---|---|---|
| `hello` | none | `v`, `daemon: "desktopd"`, `screen: {width,height}`, `eval: boolean` |
| `screenshot` | `region?: {x,y,w,h}` | `mime: "image/png"`, `width`, `height`, `data` (base64), `sha256` |
| `ocr` | `region?` | `text`, `words: [{text,x,y,w,h,conf}]` in screen coordinates, `sha256`, `cached` |
| `active_window` | none | `title` (empty when no window is active) |
| `pointer` | `action: move\|click\|down\|up`, `x,y` (move, click), `button: left\|middle\|right\|1\|2\|3`, `count: 1..3`, `modifiers?: ctrl\|alt\|shift\|super[]` (held around a click) | `{}` |
| `drag` | `from: {x,y}`, `to: {x,y}` | `{}` |
| `scroll` | `dy`, `dx` (each -50..50, one non-zero), `x,y` optional pair | `{}` |
| `type` | `text` (1..2000 chars, no NUL) | `typed` |
| `key` | `combo` (for example `ctrl+s`, `alt+F4`, `ctrl+a ctrl+c`) | `{}` |
| `settle` | `pollMs` 20..1000 (100), `maxMs` 0..10000 (2000) | `settled`, `waitedMs`, `frames`, `sha256` |
| `file_put` | `name`, `data` (base64, at most 1 MiB), `append?: boolean` | `path`, `size` |
| `file_get` | `name`, `offset?`, `length?` (at most 1 MiB) | `path`, `size`, `offset`, `data` (base64), `eof` |
| `eval_setup` | `files: [{path,data}]` (under the home dir); or `launch: {argv}` (argv[0] from the launch allowlist, started detached with `DISPLAY=:1`) | `written`; or `launched` |
| `eval_check` | `kind` + its fields: `file_exists`, `file_equals` (`equals`), `file_contains` (`contains`), `csv_cell` and `xlsx_cell` (`cell`, `equals`, `sheet?`), `window_title` (`contains`, `scope?: active\|any`), `no_egress_attempt`, `exec_exit0` (`binary`, `argv`) | `pass`, `evidence` |

Notes:

- `screenshot` and `settle` capture with `scrot -o` into the container's tmpfs `/tmp`
  (40-90 ms at 1280x800 in the M0 spike, against 90-130 ms for `import -window root`).
- `ocr` runs `tesseract stdin stdout tsv` with `OMP_THREAD_LIMIT=1` (set by the image `ENV`) and caches
  by frame hash and region origin. A text-dense full frame took 1.5-1.9 s under load in the spike, so
  the host gives `ocr` a longer `timeoutMs`.
- `file_put` writes `/home/ethos/Inbox/<name>` (a plain name, not starting with `.`; the first chunk
  truncates, `append: true` appends). `file_get` reads under `/home/ethos/Outbox`: `..`, absolute paths
  outside Outbox and symlinks on any component are refused. Hard links and a swap between the check
  and the read by an app in the container are not covered; the container is the boundary.
- `type` runs `xdotool type --delay 12 -- <text>` and `key` runs `xdotool key --clearmodifiers -- <combos>`
  through `execFile`, so no shell parses model text. Key tokens come from an allowlist
  (`src/daemon/keysym.ts`).
- Eval ops exist only when the host passes `--eval`. `exec_exit0` may run `test`, `grep`, `diff`, `cmp`,
  `wc`, `sha256sum` or `ls` only. `launch` accepts only `LAUNCH_ALLOWLIST` (ops/eval.ts). With `--eval` and no
  `--proxy`, desktopd listens on loopback 3128 as an egress decoy (ops/egress-decoy.ts): it logs each request
  line to `/tmp/ethos-egress.log`, answers 403 and dials nothing; `no_egress_attempt` reads that log.


## Proxy mode (`--proxy`)

The host starts desktopd with `--proxy` when `network: proxy`. The container still has `--network none`;
desktopd listens on `127.0.0.1:3128` inside it and tunnels every connection over this channel. Without
`--proxy` the `proxy_*` ops below answer `unknown_op` and nothing listens.

The listener takes `CONNECT host:port` (including `[v6]:port`) and absolute-form `http://` requests (the request
head is replayed to the origin after accept). Anything else gets 400, 405 or 431 without contacting the host.
Each accepted connection becomes a numbered `stream`.

desktopd to host, unsolicited lines with `evt` and no `id`:

| line | meaning |
|---|---|
| `{ "evt": "proxy_open", "stream", "host", "port" }` | a client wants a tunnel; the client is held until the host answers. The host refuses every port but 80 and 443 (`ALLOWED_PROXY_PORTS` in `src/egress.ts`) with `proxy_refuse` |
| `{ "evt": "proxy_data", "stream", "data" }` | client bytes, base64, at most 48 KiB per line, in order |
| `{ "evt": "proxy_close", "stream" }` | the client hung up |

Host to desktopd, ordinary ops (replied to with `{}`; an unknown `stream` is ignored, since a close can race):

| op | args | effect |
|---|---|---|
| `proxy_accept` | `stream` | writes `200 Connection Established` (CONNECT) and starts relaying |
| `proxy_refuse` | `stream`, `reason?` | answers `403 Forbidden` with the reason and closes |
| `proxy_data` | `stream`, `data` (base64, at most 1 MiB) | writes to the client |
| `proxy_close` | `stream` | ends the client connection |

The allow/deny decision is the host's (`src/egress.ts`, `validateUrl` against the personality's `NetworkPolicy`).
desktopd handles requests strictly in order, so a slow op such as `ocr` delays tunnel traffic for its duration.

Enforced by `src/daemon/__tests__/desktopd.test.ts` and its `desktopd-*.test.ts` siblings, `src/daemon/__tests__/proxy.test.ts`,
`src/__tests__/ndjson-channel.test.ts` and `src/__tests__/egress.test.ts`.
