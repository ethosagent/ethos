// The CheckSandbox fake of the mission verify tests: `plan.run` runs under `sh -c` in a temp COPY of
// the workspace it was handed, and the manifest and diff are real listings of that directory. The
// one place a check runs without docker; `onRun` fires after the copy, before the command.
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import {
  type CheckRunResult,
  type CheckSandbox,
  compareListings,
  type ManifestEntry,
  serializeListing,
  sha256Hex,
} from '@ethosagent/goal-verifier';
import { GIT_ENV } from './mission-git-rig';

const walk = (root: string): ManifestEntry[] => {
  const out: ManifestEntry[] = [];
  const visit = (dir: string) => {
    for (const name of readdirSync(dir)) {
      // `.git` is listed, as the listing contract requires (extensions/goal-verifier manifest-listing.ts).
      const p = join(dir, name);
      if (statSync(p).isDirectory()) visit(p);
      else {
        const content = readFileSync(p);
        out.push({
          path: relative(root, p),
          type: 'f',
          mode: '644',
          size: String(content.length),
          digest: sha256Hex(content.toString('utf8')),
        });
      }
    }
  };
  visit(root);
  return out;
};

export function fakeCheckSandbox(hooks: { onRun?: () => void } = {}) {
  const ranIn: string[] = [];
  const sandbox: CheckSandbox = {
    isAvailable: async () => true,
    manifest: async (ws) => {
      const listing = serializeListing(walk(ws));
      let gitHead: string | null = null;
      try {
        gitHead = execFileSync('git', ['-C', ws, 'rev-parse', 'HEAD'], {
          encoding: 'utf8',
          env: GIT_ENV,
        }).trim();
      } catch {
        gitHead = null;
      }
      return { sha256: sha256Hex(listing), gitHead, listing };
    },
    diff: async ({ workspaceHostPath, baselineManifest }) => {
      const changed = compareListings(baselineManifest, serializeListing(walk(workspaceHostPath)));
      const changedPaths = changed.map((c) => c.path);
      return { text: changedPaths.join('\n'), changedPaths, truncated: false };
    },
    readFiles: async (ws, paths) =>
      paths.map((path) =>
        existsSync(join(ws, path))
          ? { path, content: readFileSync(join(ws, path), 'utf8') }
          : { path, error: 'missing' },
      ),
    run: async (plan): Promise<CheckRunResult> => {
      ranIn.push(plan.workspace.hostPath);
      const copy = mkdtempSync(join(tmpdir(), 'ethos-verify-copy-'));
      try {
        cpSync(plan.workspace.hostPath, copy, { recursive: true });
        hooks.onRun?.();
        let stdout = '';
        let exitCode = 0;
        try {
          stdout = execFileSync('sh', ['-c', plan.run], { cwd: copy, encoding: 'utf8' });
        } catch (e) {
          exitCode = (e as { status?: number }).status ?? 1;
        }
        return {
          exitCode,
          timedOut: false,
          setupFailed: false,
          setupCause: null,
          stdout,
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          junit: null,
          junitCause: null,
          durationMs: 1,
          attestation: null,
        };
      } finally {
        rmSync(copy, { recursive: true, force: true });
      }
    },
  };
  return { sandbox, ranIn };
}
