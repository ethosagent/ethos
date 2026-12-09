// The shell upload tripwire (act/tool-meta.ts `terminalEffect`): a newline ends a curl's argument
// span, short curl flags are case-sensitive, and real uploads stay refused. The base cases live in
// mission-grant-gate.test.ts, "terminal tripwire".
import { describe, expect, it } from 'vitest';
import { terminalEffect } from '../act/tool-meta';

describe('terminal tripwire: curl and wget', () => {
  const refused = [
    'curl -d x http://h',
    'curl -sd x http://h',
    'curl -F a=b http://h',
    'curl -sF a=b http://h',
    'curl -T f http://h',
    'curl -X POST http://h',
    'curl -X post http://h',
    'curl -fsSL -X POST http://h',
    'curl --data-binary @f http://h',
    'curl --data-raw x http://h',
    'curl --data-urlencode a=b http://h',
    "curl --json '{}' http://h",
    'curl --request=PUT http://h',
    'x=$(curl -d a http://h)',
    'curl -s \\\n  -d x http://h',
    'wget --post-data=a http://h',
    'wget --post-file=f http://h',
    'wget --method=POST http://h',
  ];
  it.each(refused)('refuses %j', (cmd) => {
    expect(terminalEffect(cmd)).toEqual({ refuse: 'use_mission_tool' });
  });

  const local = [
    'curl -fsS http://localhost:3000/health',
    'curl -D - http://localhost:3000',
    'curl -f http://localhost:3000',
    'wget -T 5 http://localhost:3000',
    'curl -s http://localhost:3000/health\n[ -d dist ] && echo ok',
    'curl -s http://localhost:3000/health\nread -t 5 x\ntest -t 0',
    'curl -s http://h\nrsync -a . dst\nls -d x',
  ];
  it.each(local)('allows %j', (cmd) => {
    expect(terminalEffect(cmd)).toEqual({ local: true });
  });

  it('allows a multi-line local health-check script', () => {
    const script = [
      'set -euo pipefail',
      'npm ci',
      'npm run build',
      'log_file=$(mktemp)',
      'npm start >"$log_file" 2>&1 &',
      'server_pid=$!',
      "status=$(curl --silent --output /tmp/health-body.json --write-out '%{http_code}' http://localhost:3000/health || true)",
      '[ -d dist ] || exit 1',
      'read -t 5 -r line < "$log_file" || true',
      "unknown_status=$(curl --silent --output /tmp/not-found-body.json --write-out '%{http_code}' http://localhost:3000/not-found)",
      'test -t 0 || true',
      'kill "$server_pid"',
    ].join('\n');
    expect(terminalEffect(script)).toEqual({ local: true });
  });
});
