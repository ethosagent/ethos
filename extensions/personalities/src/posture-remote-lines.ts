import type { ExecutionPosture } from '@ethosagent/types';

/**
 * The `## Execution` lines for a posture that runs somewhere other than this
 * host: `ssh` (remote-host trust) and `sandbox` (a cloud workspace whose
 * isolation is the provider's). Split out of `character-sheet.ts`, which is at
 * its size ceiling; `executionSection` there is the only caller. Refusal
 * wording comes from the resolver, verbatim, so the sheet cannot drift from the
 * reason exec tools refused.
 */
export function remotePostureLines(posture: ExecutionPosture): string[] {
  const lines: string[] = [];
  // ssh relabel (A3) — remote-host trust, NOT mount-confinement.
  if (posture.backend === 'ssh') {
    lines.push('- Note (A3): ssh = remote-host trust — NOT mount-confined.');
    if (posture.sshTarget) {
      // Exactly what the operator configured — `formatSshTarget` prints no
      // guessed user or port, so the sheet never shows a value they never set.
      lines.push(`- ssh target: ${posture.sshTarget}`);
      // D4 — the honest cost of remoting `terminal` while file tools stay local.
      // Stated plainly: there is no remote path floor, so this is an
      // unrestricted shell on another machine.
      lines.push(
        '- Note (D4): file tools operate on THIS host; terminal runs on the remote',
        '  target with NO path floor — an unrestricted shell on another machine.',
      );
    } else if (!posture.sshRefused) {
      // A target IS configured (an unconfigured one always carries a refusal)
      // but this surface was not handed its address. Say that, rather than let
      // the missing line read as "no target".
      lines.push('- ssh target: (configured, but this surface was not given the address)');
    }
    // The refusal wording comes from the resolver, verbatim — one explanation,
    // one source, so the sheet cannot drift from the reason exec tools refused.
    if (posture.sshRefused) {
      lines.push(`- ${posture.sshRefused.message}`);
    }
  }

  if (posture.backend === 'sandbox') {
    if (posture.sandboxProvider) lines.push(`- Sandbox provider: ${posture.sandboxProvider}`);
    if (posture.sandboxRegion) lines.push(`- Sandbox region:   ${posture.sandboxRegion}`);
    lines.push('- Note: a cloud sandbox’s isolation is the provider’s, not Ethos’s.');
    if (posture.egress) {
      const { mode, honoured, reason } = posture.egress;
      lines.push(
        `- Egress:     ${mode} (${honoured ? 'honoured' : `not honoured${reason ? `: ${reason}` : ''}`})`,
      );
    }
    if (posture.sandboxRefused) lines.push(`- ${posture.sandboxRefused.message}`);
  }
  return lines;
}
