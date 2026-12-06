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
// Box requirements: `sh`, `mkfifo`, `cat`, `mv`, `sleep`, `base64` (the last
// only on a provider whose exec has no stdin). `RELAY_PROBE_CMD` reports any
// that are missing; `assertMissionPosture` (2.4b) turns that into
// `acp_relay_unsupported`.
//
// Limitations (nothing enforces the opposite):
//   - The relay is a transport, not a boundary. The box is the containment.
//   - Cleanup kills the agent by pid; grandchildren the agent forked may
//     survive until the box is destroyed.
//   - Delivery is at-most-once per seq: a write exec that fails after `mv`
//     reports failure to the host, which ends the run rather than retrying.

/** Single-quote `s` for a POSIX shell. */
export function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * The relay. `$1` = relay dir, `$2…` = the agent argv. The agent's stdin is the FIFO (held open
 * read-write by this shell, so the agent never sees EOF between messages); its stdout and stderr
 * are this script's, i.e. the long exec's stream. The agent runs in a subshell that records its
 * exit status, because `kill -0` still succeeds on an unreaped zombie. Exits with the agent's
 * status. A `stop` file, SIGTERM or the removal of the relay dir ends it.
 */
export const RELAY_SCRIPT = `
D=$1; shift
mkdir -p "$D/inbox" || exit 70
[ -p "$D/in.fifo" ] || mkfifo "$D/in.fifo" || exit 70
exec 3<>"$D/in.fifo"
rm -f "$D/exit"
( sh -c 'echo $$ > "$0"; exec "$@"' "$D/agent.pid" "$@" <"$D/in.fifo" 3>&-; echo $? > "$D/exit" ) &
echo $$ > "$D/relay.pid"
trap 'kill $(cat "$D/agent.pid" 2>/dev/null) 2>/dev/null; exit 143' TERM INT HUP
n=1
while [ ! -e "$D/exit" ] && [ -d "$D" ]; do
  f=$(printf '%s/inbox/%010d.json' "$D" "$n")
  if [ -f "$f" ]; then
    cat "$f" >&3 && rm -f "$f"
    n=$((n+1))
  elif [ -e "$D/stop" ]; then
    kill $(cat "$D/agent.pid" 2>/dev/null) 2>/dev/null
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
  'for c in sh mkfifo cat mv sleep base64; do command -v "$c" >/dev/null 2>&1 || echo "$c"; done';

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

/** The long exec: runs the relay, which runs the agent. */
export function buildRelayCommand(dir: string, command: string, args: readonly string[]): string {
  return `sh -c ${shQuote(RELAY_SCRIPT)} ethos-acp-relay ${[dir, command, ...args].map(shQuote).join(' ')}`;
}

/** A short exec writing one message from `stdin` (providers that accept it). */
export function buildInboxWriteStdin(dir: string, seq: number): string {
  const name = seqName(seq);
  const script =
    'mkdir -p "$1/inbox" && cat > "$1/inbox/.$2.tmp" && mv "$1/inbox/.$2.tmp" "$1/inbox/$2.json"';
  return `sh -c ${shQuote(script)} w ${shQuote(dir)} ${name}`;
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
  const name = seqName(seq);
  const b64 = Buffer.from(message, 'utf8').toString('base64');
  const pieces: string[] = [];
  for (let i = 0; i < b64.length; i += chunkChars) pieces.push(b64.slice(i, i + chunkChars));
  if (pieces.length === 0) pieces.push('');
  const append = 'mkdir -p "$1/inbox" && printf %s "$3" >> "$1/inbox/.$2.b64"';
  const finish =
    'mkdir -p "$1/inbox" && printf %s "$3" >> "$1/inbox/.$2.b64" && ' +
    'base64 -d < "$1/inbox/.$2.b64" > "$1/inbox/.$2.tmp" && rm -f "$1/inbox/.$2.b64" && ' +
    'mv "$1/inbox/.$2.tmp" "$1/inbox/$2.json"';
  return pieces.map((piece, i) => {
    const script = i === pieces.length - 1 ? finish : append;
    return `sh -c ${shQuote(script)} w ${shQuote(dir)} ${name} ${shQuote(piece)}`;
  });
}

/** Stops the agent and the relay and removes the relay dir. Safe to run when nothing is left. */
export function buildCleanupCommand(dir: string): string {
  const script =
    'touch "$1/stop" 2>/dev/null; ' +
    'for f in relay.pid agent.pid; do p=$(cat "$1/$f" 2>/dev/null); [ -n "$p" ] && kill "$p" 2>/dev/null; done; ' +
    'sleep 0.5; ' +
    'for f in relay.pid agent.pid; do p=$(cat "$1/$f" 2>/dev/null); [ -n "$p" ] && kill -9 "$p" 2>/dev/null; done; ' +
    'rm -rf "$1"; exit 0';
  return `sh -c ${shQuote(script)} w ${shQuote(dir)}`;
}
