// The in-box ACP relay (Missions P2 Task 2.4a, decision D-P2-6).
//
// WHY: ACP is bidirectional JSON-RPC on a child's stdio, but the frozen
// `SandboxProvider.exec` takes `stdin?: string` — one string delivered at
// start, no later writes (packages/types/src/sandbox-provider.ts
// `ProviderExecOpts`). The relay turns that into a duplex pipe using only
// existing provider calls:
//
//   agent -> host : the ONE long exec's stdout (JSON lines, read by AcpConnection).
//   host -> agent : a short exec per message that drops `<dir>/inbox/<seq>.json`
//                   (atomic `mv`); the long exec's loop feeds files, in ascending
//                   seq order, into a FIFO the agent reads as its stdin. The agent opens the
//                   FIFO itself (not a dup of the relay's fd): a shared open file description
//                   let a node agent's O_NONBLOCK on stdin make the relay's writes fail with
//                   EAGAIN past 64 KiB. Pinned by sandbox-host.docker.test.ts (large message).
//
// Everything here is plain strings: the POSIX `sh` relay script, argv quoting,
// and the builders for the short execs. Nothing imports a sandbox package; the
// caller supplies a structural exec port (see sandbox-host.ts).
//
// Box requirements: `sh`, `mkfifo`, `cat`, `ln`, `mv`, `sleep`, `base64` (the last
// only on a provider whose exec has no stdin). `RELAY_PROBE_CMD` (`probeAcpRelay`) reports any
// that are missing. Limitation: nothing on the mission path runs that probe yet
// (`AcpJobRunner.streamMission` does not call it), so a box without them fails as
// `acp_host_died` after the agent never starts, not as `acp_relay_unsupported`.
//
// Limitations (Rule 12: each is written down because nothing enforces the opposite):
//   - The relay is transport, not a boundary. In-box code running as the same uid as the relay can
//     write `<dir>/inbox/*.json` itself and so forge host->agent frames, INCLUDING answers to
//     session/request_permission. What contains a forging agent is the box and the credentials
//     placed in it, not the ACP permission gate. Detection hardening only (pinned by
//     relay-script.test.ts "writer" tests): `umask 077`, writers refuse an existing target or
//     staging file, and refuse while seq n-1 is unconsumed. A forger that wins a race still wins.
//   - Cleanup kills the agent by pid; grandchildren the agent forked may survive until the box is
//     destroyed (2.4b: prefer `setsid` + killing the group).
//   - Delivery is at-most-once per seq: a write exec that fails after the link step reports failure
//     to the host, which ends the run rather than retrying. A failed feed ends the relay (exit 71).
//   - A cleanup that runs before the relay started leaves `<dir>/stop` (a tombstone) behind so the
//     relay never starts the agent; that empty dir is not removed. A write exec still running in
//     the box when cleanup deletes the dir can recreate `<dir>/inbox` (a stray file, no agent).
//   - Not handled here (2.4b/ops): E2B idle backstop keepalive, the 6 h long-exec ceiling versus
//     plan lifetime, the argv prompt on the no-stdin path, per-chunk UTF-8 decoding of exec
//     chunks, and unbounded line buffers (same as runAcpHost).
//   - The SandboxLifecycleManager budget-hibernate / lane-drain deadlock (a short write exec
//     waiting on a hibernate that waits on the long relay exec) is fixed in
//     extensions/execution-sandbox/src/manager.ts, pinned by
//     extensions/execution-sandbox/src/__tests__/manager-budget-inflight.test.ts.

/** Single-quote `s` for a POSIX shell. */
export function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * The relay. `$1` = relay dir, `$2…` = the agent argv. The agent's stdin is the FIFO (held open
 * read-write by this shell, so the agent never sees EOF between messages); its stdout and stderr
 * are this script's, i.e. the long exec's stream. The agent runs in a subshell that records its
 * exit status, because `kill -0` still succeeds on an unreaped zombie. Exits with the agent's
 * status (71 when feeding a message failed). A `stop` file, SIGTERM or the removal of the relay
 * dir ends it; a `stop` that exists before the agent is forked means the agent never starts.
 * Feeding runs `cat` in the background with a watcher that kills it once `exit` or `stop` appears,
 * so an agent that dies with an unread inbox (FIFO full) cannot wedge the loop.
 * The agent is started with a plain `exec "$@"`, never `exec -- "$@"`: dash (`sh` on Debian and
 * Ubuntu images) has no `--` on `exec` and runs a program named `--` (exit 127). A program name
 * starting with `-` is refused as not found (127) instead, so it is never read as an option
 * (relay-script.test.ts, "a command starting with "-" is the program, not an option").
 */
export const RELAY_SCRIPT = `
umask 077
D=$1; shift
mkdir -p "$D/inbox" || exit 70
[ -p "$D/in.fifo" ] || mkfifo "$D/in.fifo" || exit 70
[ -e "$D/stop" ] && exit 0
exec 3<>"$D/in.fifo"
rm -f "$D/exit"
( sh -c 'echo $$ > "$0"; case $1 in -*) echo "ethos-acp-relay: $1: not found" >&2; exit 127;; esac; exec "$@"' "$D/agent.pid" "$@" <"$D/in.fifo" 3>&-; echo $? > "$D/exit" ) &
echo $$ > "$D/relay.pid"
c=; w=
ka() { p=$(cat "$D/agent.pid" 2>/dev/null); case $p in ''|*[!0-9]*) ;; *) kill "$p" 2>/dev/null;; esac; }
kf() { [ -n "$c" ] && kill "$c" 2>/dev/null; [ -n "$w" ] && kill "$w" 2>/dev/null; }
trap 'ka; kf; exit 143' TERM INT HUP
n=1
while [ ! -e "$D/exit" ] && [ -d "$D" ]; do
  f=$(printf '%s/inbox/%010d.json' "$D" "$n")
  if [ -f "$f" ]; then
    cat "$f" >&3 3>&- & c=$!
    ( while kill -0 "$c" 2>/dev/null && [ ! -e "$D/exit" ] && [ ! -e "$D/stop" ]; do sleep 0.05 2>/dev/null || sleep 1; done; kill "$c" 2>/dev/null ) & w=$!
    wait "$c"; r=$?
    kill "$w" 2>/dev/null
    c=; w=
    if [ -e "$D/exit" ] || [ -e "$D/stop" ]; then continue; fi
    if [ "$r" -eq 0 ]; then
      rm -f "$f"
      n=$((n+1))
    else
      ka; exit 71
    fi
  elif [ -e "$D/stop" ]; then
    ka
    sleep 0.2
  else
    sleep 0.05 2>/dev/null || sleep 1
  fi
done
wait
rc=$(cat "$D/exit" 2>/dev/null)
exit "\${rc:-1}"
`;

/** Reports (one per line, on stdout) each binary the relay needs that the box lacks. */
export const RELAY_PROBE_CMD =
  'for c in sh mkfifo cat ln mv sleep base64; do command -v "$c" >/dev/null 2>&1 || echo "$c"; done';

/** Parse `RELAY_PROBE_CMD` stdout: the missing binaries (empty = relay-capable). */
export function parseProbeOutput(stdout: string): string[] {
  return stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^[A-Za-z0-9_.-]+$/.test(l));
}

/** Fixed-width so a lexical and a numeric order agree (the relay loop uses `%010d`). */
export function seqName(seq: number): string {
  return String(seq).padStart(10, '0');
}

/** A relay dir must be an absolute path with no control characters (so never an option). */
export function assertRelayDir(dir: string): void {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point.
  if (!dir.startsWith('/') || /[\u0000-\u001f]/.test(dir)) {
    throw new Error(
      `invalid relay dir: ${JSON.stringify(dir)} (must be absolute, no control characters)`,
    );
  }
}

/** The long exec: runs the relay, which runs the agent. */
export function buildRelayCommand(dir: string, command: string, args: readonly string[]): string {
  assertRelayDir(dir);
  return `sh -c ${shQuote(RELAY_SCRIPT)} ethos-acp-relay ${[dir, command, ...args].map(shQuote).join(' ')}`;
}

// Writer preamble: private files, no inbox once `stop` exists, and a bounded wait (2 s) for the
// previous message to be consumed, refusing past that (forging/replay detection, see header).
function writerPrelude(prev: string | null): string {
  const waitPrev = prev
    ? `i=0; while [ -e "$1/inbox/${prev}.json" ]; do i=$((i+1)); [ "$i" -gt 20 ] && exit 74; sleep 0.1 2>/dev/null || sleep 1; done; `
    : '';
  return `umask 077; [ ! -e "$1/stop" ] || exit 73; mkdir -p "$1/inbox" || exit 70; ${waitPrev}`;
}
// Publish a staged file under its final name, refusing an existing target (`ln` is atomic).
const PUBLISH =
  'ln "$1/inbox/.$2.tmp" "$1/inbox/$2.json" || { rm -f "$1/inbox/.$2.tmp"; exit 76; }; rm -f "$1/inbox/.$2.tmp"';

/** A short exec writing one message from `stdin` (providers that accept it). */
export function buildInboxWriteStdin(dir: string, seq: number): string {
  assertRelayDir(dir);
  const prev = seq > 1 ? seqName(seq - 1) : null;
  const script = `${writerPrelude(prev)}set -C; cat > "$1/inbox/.$2.tmp" || exit 75; ${PUBLISH}`;
  return `sh -c ${shQuote(script)} w ${shQuote(dir)} ${seqName(seq)}`;
}

/** Raw bytes per argv chunk; its base64 is 64 KiB, under Linux's 128 KiB single-argument cap. */
export const ARGV_CHUNK_RAW_BYTES = 48 * 1024;

/**
 * Short execs writing one message with no stdin: base64 pieces in argv, appended to a staging file,
 * the last one decoding it and moving it into place atomically. Order matters; run them in order.
 */
export function buildInboxWriteArgv(
  dir: string,
  seq: number,
  message: string,
  chunkChars = (ARGV_CHUNK_RAW_BYTES / 3) * 4,
): string[] {
  assertRelayDir(dir);
  const name = seqName(seq);
  const prev = seq > 1 ? seqName(seq - 1) : null;
  const b64 = Buffer.from(message, 'utf8').toString('base64');
  const pieces: string[] = [];
  for (let i = 0; i < b64.length; i += chunkChars) pieces.push(b64.slice(i, i + chunkChars));
  if (pieces.length === 0) pieces.push('');
  return pieces.map((piece, i) => {
    const first = i === 0;
    const last = i === pieces.length - 1;
    const pre = writerPrelude(first ? prev : null);
    // The first piece creates the staging file (refusing an existing one); later ones append.
    const put = first
      ? '( set -C; printf %s "$3" > "$1/inbox/.$2.b64" ) || exit 75'
      : 'printf %s "$3" >> "$1/inbox/.$2.b64" || exit 75';
    const finish = last
      ? '; ( set -C; base64 -d < "$1/inbox/.$2.b64" > "$1/inbox/.$2.tmp" ) || exit 75; rm -f "$1/inbox/.$2.b64"; ' +
        PUBLISH
      : '';
    return `sh -c ${shQuote(`${pre}${put}${finish}`)} w ${shQuote(dir)} ${name} ${shQuote(piece)}`;
  });
}

/**
 * Stops the agent and the relay and removes the relay dir. Safe to run when nothing is left.
 * Always (re)creates the dir and touches `stop` first: if the relay has not started yet it will see
 * the tombstone and never fork the agent. The dir is removed only once the relay had started
 * (a pid file exists); otherwise the tombstone must survive. Pid kills and the grace sleep are
 * skipped when `exit` exists (the agent is already gone).
 */
export function buildCleanupCommand(dir: string): string {
  assertRelayDir(dir);
  const kill = (sig: string) =>
    `for f in relay.pid agent.pid; do p=$(cat "$1/$f" 2>/dev/null); case $p in ''|*[!0-9]*) ;; *) kill ${sig}"$p" 2>/dev/null;; esac; done`;
  const script =
    'umask 077; mkdir -p "$1" && touch "$1/stop" 2>/dev/null; ' +
    `if [ ! -e "$1/exit" ]; then ${kill('')}; sleep 0.5; ${kill('-9 ')}; fi; ` +
    'if [ -e "$1/relay.pid" ] || [ -e "$1/agent.pid" ]; then rm -rf "$1"; fi; exit 0';
  return `sh -c ${shQuote(script)} w ${shQuote(dir)}`;
}
