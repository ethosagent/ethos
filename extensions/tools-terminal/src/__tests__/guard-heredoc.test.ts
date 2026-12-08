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
