import { describe, expect, it } from 'vitest';
import { approvalRequiredReason, checkCommand } from '../guard';

// A quoted heredoc body is literal text bash never substitutes in, so backticks
// and `$(` there (markdown in a README, a TS template literal) are not command
// substitution. Enforcer: `stripQuotedHeredocBodies` via `approvalRequiredReason`.
describe('command substitution inside heredoc bodies', () => {
  it.each([
    ['backticks in a markdown body', "cat > README.md <<'EOF'\n# Title\nRun `pnpm install`\nEOF"],
    [
      'template literal and $( in a body',
      "cat > a.ts <<'EOF'\nconst s = `hi ${name}`;\nconst y = $(z);\nEOF\n",
    ],
    ['double-quoted delimiter', 'cat > a.md <<"END"\nuse `x` and $(y)\nEND'],
    ['backslash delimiter', 'cat > a.md <<\\END\nuse `x` and $(y)\nEND'],
    ['<<- with a tab-indented terminator', "cat > a.md <<-'EOF'\n\tuse `x`\n\tEOF\n"],
    ['two heredocs in one command', "cat <<'A' > a.md && cat <<\\B > b.md\n`x`\nA\n$(y)\nB\n"],
  ])('does not flag %s', (_label, cmd) => {
    expect(approvalRequiredReason(cmd)).toBeNull();
  });

  it.each([
    ['an unquoted heredoc, which bash substitutes in', 'cat <<EOF\nrun `whoami`\nEOF'],
    ['a substitution after the terminator', "cat <<'EOF'\nhi\nEOF\necho $(id)"],
    ['an unterminated quoted heredoc (fail safe)', "cat > a.md <<'EOF'\nrun `whoami`\n"],
    ['a here-string, which has no body', "cat <<<'x'\n`id`\n"],
    ['an operator inside double quotes', 'echo "<<\'EOF\'"\n$(id)\nEOF'],
    ['a body fed to a shell, which runs it', "bash <<'EOF'\necho $(id)\nEOF"],
    ['a body piped into a shell', "cat <<'EOF' | sh\n`id`\nEOF"],
    ['the command line itself', "echo `id` <<'EOF'\nhi\nEOF"],
  ])('still flags %s', (_label, cmd) => {
    expect(approvalRequiredReason(cmd)).toBe('command substitution');
  });

  it('does not weaken the hardline check on a heredoc body', () => {
    expect(checkCommand("bash <<'EOF'\nrm -rf /\nEOF").dangerous).toBe(true);
  });
});

// Fail-closed allowlist: a quoted body is stripped only when the operator's
// own command is `cat` or `tee` and nothing else on its line can run or feed
// the body to something that does. Each string below once returned null and
// bash then executed the payload. Enforcer: `stripQuotedHeredocBodies`.
describe('quoted heredoc strip allowlist bypasses', () => {
  it.each([
    ['an operator inside a comment', "# note <<'EOF'\n$(echo ZWNobyBQV05FRA== | base64 -d)\nEOF"],
    ['a trailing comment before the operator', "ls # <<'X'\n`echo PWNED`\nX"],
    ['an arithmetic shift', "echo $(( 1 <<'EOF' ))\n$(echo PWNED)\nEOF"],
    ['a pipe that continues onto a later line', "cat <<'EOF' |\n$(echo PWNED)\nEOF\nsh"],
    ['a function that runs a shell', "f() { bash; }\nf <<'EOF'\n$(echo PWNED)\nEOF"],
    ['a variable naming a shell', "S=bash\n$S <<'EOF'\n$(echo PWNED)\nEOF"],
    ['exec with a numbered descriptor', "exec 0<<'EOF'\n$(echo PWNED)\nEOF\nbash"],
    ['tcsh', "tcsh <<'EOF'\n$(echo PWNED)\nEOF"],
    ['ssh to a host', "ssh host <<'EOF'\n$(echo PWNED)\nEOF"],
    ['su to a user', "su user <<'EOF'\n$(echo PWNED)\nEOF"],
    ['pwsh', "pwsh <<'EOF'\n$(echo PWNED)\nEOF"],
    ['deno', "deno <<'EOF'\n$(echo PWNED)\nEOF"],
    ['osascript', "osascript <<'EOF'\n$(echo PWNED)\nEOF"],
    ['a pipe on a backslash-continued line', "cat <<'EOF' \\\n| bash\n$(echo PWNED)\nEOF"],
    ['a function named cat', "cat() { bash; }\ncat <<'EOF'\n$(echo PWNED)\nEOF"],
    ['a substitution in the cat arguments', "cat $(id) <<'EOF'\nhi\nEOF"],
    ['a process substitution redirect', "cat <<'EOF' > >(bash)\n$(echo PWNED)\nEOF"],
    ['a following command that is not cat or tee', "cat <<'EOF' && bash\n$(echo PWNED)\nEOF"],
    ['a command on the previous continued line', "bash \\\n<<'EOF'\n$(echo PWNED)\nEOF"],
  ])('still flags %s', (_label, cmd) => {
    expect(approvalRequiredReason(cmd)).toBe('command substitution');
  });

  it.each([
    ['tee with a file', "tee f <<'EOF'\nuse `x` and $(y)\nEOF"],
    ['cat with a leading redirect', "cat > file.ts <<'EOF'\nconst a = $(x) + `y`;\nEOF"],
    ['cat with a trailing redirect', "cat <<'EOF' > f\nuse `x`\nEOF"],
    ['tee -a with an append redirect', "tee -a log <<'EOF' >> out\n$(z)\nEOF"],
  ])('still strips the body for %s', (_label, cmd) => {
    expect(approvalRequiredReason(cmd)).toBeNull();
  });
});
