// G-MSN-WSFOLDER: the one folder a mission box may mount (`workspace.folder`) is vetted on the host
// before docker sees it. Each refusal is a code with a fix line; the preflight reports it
// (`claim: false`, no side effects) and box creation enforces it again (`claim: true`).
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MISSION_MARKER,
  vetWorkspaceFolder,
  type WorkspaceFolderEnv,
} from '../mission-workspace-folder';

let root: string;
let env: WorkspaceFolderEnv;
const claim = { claim: true } as const;
const check = { claim: false } as const;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ethos-wsf-')));
  for (const d of ['home', 'state', 'remote.git', 'verify']) mkdirSync(join(root, d));
  env = {
    home: join(root, 'home'),
    stateDir: join(root, 'state'),
    gitRemote: join(root, 'remote.git'),
    verifyRoot: join(root, 'verify'),
  };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const refusal = (folder: string, o: { claim: boolean } = claim, id = 'm1') => {
  const r = vetWorkspaceFolder(folder, id, env, o);
  if (r.ok) throw new Error(`expected a refusal, got ${r.path}`);
  expect(r.fix.length).toBeGreaterThan(0);
  return r.code;
};

describe('vetWorkspaceFolder: refusals', () => {
  it('refuses a relative path', () => {
    expect(refusal('work/auth')).toBe('workspace_folder_not_absolute');
  });
  it('refuses /, the home dir itself, and an ancestor of home', () => {
    expect(refusal('/')).toBe('workspace_folder_root');
    expect(refusal(env.home)).toBe('workspace_folder_home');
    expect(refusal(root)).toBe('workspace_folder_home');
  });
  it('expands ~ against the injected home', () => {
    const r = vetWorkspaceFolder('~/auth', 'm1', env, claim);
    expect(r).toEqual({ ok: true, path: join(env.home, 'auth') });
  });
  it('refuses a folder inside, equal to, or above the state dir', () => {
    expect(refusal(join(env.stateDir, 'x'))).toBe('workspace_folder_state_dir');
    expect(refusal(env.stateDir)).toBe('workspace_folder_state_dir');
    env = { ...env, stateDir: join(env.home, 'proj', '.ethos') };
    expect(refusal(join(env.home, 'proj'))).toBe('workspace_folder_state_dir');
  });
  it('refuses a folder inside, equal to, or above the granted git remote', () => {
    expect(refusal(join(env.gitRemote ?? '', 'x'))).toBe('workspace_folder_git_remote');
    expect(refusal(env.gitRemote ?? '')).toBe('workspace_folder_git_remote');
  });
  it('refuses a folder inside the verify dir', () => {
    expect(refusal(join(env.verifyRoot, 'm1'))).toBe('workspace_folder_verify_dir');
  });
  it('refuses a path with a comma, a quote or a control character (docker mount syntax)', () => {
    for (const bad of ['a,b', 'a"b', 'a\nb']) {
      expect(refusal(join(env.home, bad))).toBe('workspace_folder_bad_chars');
    }
  });
  it('refuses a symlink as the folder and as any component above it', () => {
    const real = join(env.home, 'real');
    mkdirSync(real);
    symlinkSync(real, join(env.home, 'link'));
    expect(refusal(join(env.home, 'link'))).toBe('workspace_folder_symlink');
    expect(refusal(join(env.home, 'link', 'sub'))).toBe('workspace_folder_symlink');
  });
  it('refuses a regular file', () => {
    writeFileSync(join(env.home, 'f'), 'x');
    expect(refusal(join(env.home, 'f'))).toBe('workspace_folder_not_directory');
  });
  it('refuses a non-empty folder with no marker on first use', () => {
    const dir = join(env.home, 'busy');
    mkdirSync(dir);
    writeFileSync(join(dir, 'a.txt'), 'x');
    expect(refusal(dir)).toBe('workspace_folder_not_empty');
  });
  it('refuses a folder with a .git at its top on first use', () => {
    const dir = join(env.home, 'repo');
    mkdirSync(join(dir, '.git'), { recursive: true });
    expect(refusal(dir)).toBe('workspace_folder_has_git');
  });
  it('refuses a folder whose marker names another mission', () => {
    const dir = join(env.home, 'shared');
    expect(vetWorkspaceFolder(dir, 'm1', env, claim).ok).toBe(true);
    expect(refusal(dir, claim, 'm2')).toBe('workspace_folder_marker_mismatch');
    expect(refusal(dir, check, 'm2')).toBe('workspace_folder_marker_mismatch');
  });
  it('does not accept a marker that is a symlink as a marker', () => {
    const dir = join(env.home, 'tricky');
    mkdirSync(dir);
    writeFileSync(join(env.home, 'm1-file'), 'm1\n');
    symlinkSync(join(env.home, 'm1-file'), join(dir, MISSION_MARKER));
    expect(refusal(dir)).toBe('workspace_folder_not_empty');
  });
});

// Review 6 H1: an agent-drafted or careless folder must not land where the owner's own tools auto-load config.
describe('vetWorkspaceFolder: hidden and Library folders', () => {
  it('refuses a hidden component at or below home, whether or not the folder exists', () => {
    for (const p of ['.config/git', '.ssh', 'work/.cache/x', '.ipython', '.config/fish/conf.d']) {
      expect(refusal(join(env.home, p), check)).toBe('workspace_folder_hidden');
    }
  });
  it('refuses a ~ path with a hidden component, with a fix that names a plain folder', () => {
    const r = vetWorkspaceFolder('~/.config/git', 'm1', env, check);
    expect(!r.ok && r.code).toBe('workspace_folder_hidden');
    expect(!r.ok && r.fix).toMatch(/ethos-work/);
  });
  it('refuses anything under ~/Library (LaunchAgents, Application Support)', () => {
    expect(refusal(join(env.home, 'Library', 'LaunchAgents'), check)).toBe(
      'workspace_folder_library',
    );
    expect(refusal(join(env.home, 'Library'), check)).toBe('workspace_folder_library');
  });
  it('still accepts a plain folder below home, and a hidden-looking name outside home', () => {
    expect(vetWorkspaceFolder(join(env.home, 'ethos-work', 'm1'), 'm1', env, check).ok).toBe(true);
    expect(vetWorkspaceFolder(join(root, 'elsewhere', '.dotty'), 'm1', env, check).ok).toBe(true);
  });
  it('refuses ~/.ethos and anything in it even when the active state dir is somewhere else', () => {
    expect(refusal(join(env.home, '.ethos'), check)).toBe('workspace_folder_state_dir');
    expect(refusal(join(env.home, '.ethos', 'missions', 'x'), check)).toBe(
      'workspace_folder_state_dir',
    );
  });
});

// Review 6 M1: overlap is judged by identity (dev, ino) and realpath, not by comparing strings.
describe('vetWorkspaceFolder: overlap by identity', () => {
  const caseInsensitive = (): boolean => existsSync(join(root, 'STATE'));
  it('refuses a folder inside the real dir that the state dir symlinks to', () => {
    const real = join(root, 'real-state');
    mkdirSync(real);
    const link = join(root, 'state-link');
    symlinkSync(real, link);
    env = { ...env, stateDir: link };
    expect(refusal(join(real, 'x'), check)).toBe('workspace_folder_state_dir');
    expect(refusal(real, check)).toBe('workspace_folder_state_dir');
  });
  it('refuses a folder inside the real dir that the git remote symlinks to', () => {
    const link = join(root, 'remote-link');
    symlinkSync(join(root, 'remote.git'), link);
    env = { ...env, gitRemote: link };
    expect(refusal(join(root, 'remote.git', 'x'), check)).toBe('workspace_folder_git_remote');
  });
  it('refuses a folder above a symlinked verify dir', () => {
    const real = join(root, 'cache', 'deep');
    mkdirSync(real, { recursive: true });
    const link = join(root, 'verify-link');
    symlinkSync(real, link);
    env = { ...env, verifyRoot: link };
    expect(refusal(join(root, 'cache'), check)).toBe('workspace_folder_verify_dir');
  });
  it('refuses a case variant of the state dir on a case-insensitive filesystem', (ctx) => {
    if (!caseInsensitive()) return ctx.skip();
    expect(refusal(join(root, 'STATE', 'x'), check)).toBe('workspace_folder_state_dir');
    expect(refusal(join(root, 'STATE'), check)).toBe('workspace_folder_state_dir');
  });
  it('refuses a case variant of ~/.ethos and of ~/Library on a case-insensitive filesystem', (ctx) => {
    if (!caseInsensitive()) return ctx.skip();
    mkdirSync(join(env.home, '.ethos'));
    mkdirSync(join(env.home, 'Library'));
    expect(refusal(join(env.home, '.ETHOS', 'x'), check)).toBe('workspace_folder_state_dir');
    expect(refusal(join(env.home, 'LIBRARY', 'x'), check)).toBe('workspace_folder_library');
  });
  it('refuses a case variant of home itself on a case-insensitive filesystem', (ctx) => {
    if (!caseInsensitive()) return ctx.skip();
    expect(refusal(join(root, 'HOME'), check)).toBe('workspace_folder_home');
  });
});

describe('vetWorkspaceFolder: acceptance and side effects', () => {
  it('a check (claim: false) creates nothing for a folder that does not exist', () => {
    const dir = join(env.home, 'new', 'deep');
    expect(vetWorkspaceFolder(dir, 'm1', env, check)).toEqual({ ok: true, path: dir });
    expect(existsSync(join(env.home, 'new'))).toBe(false);
  });
  it('a claim creates the folder 0700 with the marker, and returns the realpath', () => {
    const dir = join(env.home, 'auth-flow');
    const r = vetWorkspaceFolder(dir, 'm1', env, claim);
    expect(r).toEqual({ ok: true, path: realpathSync(dir) });
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(dir, MISSION_MARKER), 'utf8').trim()).toBe('m1');
  });
  it('an empty existing folder is claimed; a later use needs the same marker', () => {
    const dir = join(env.home, 'empty');
    mkdirSync(dir);
    expect(vetWorkspaceFolder(dir, 'm1', env, claim).ok).toBe(true);
    writeFileSync(join(dir, 'work.txt'), 'x');
    expect(vetWorkspaceFolder(dir, 'm1', env, claim).ok).toBe(true);
    expect(vetWorkspaceFolder(dir, 'm1', env, check).ok).toBe(true);
  });
  it('a later use is allowed even after the agent made a .git there (only first use refuses it)', () => {
    const dir = join(env.home, 'later');
    vetWorkspaceFolder(dir, 'm1', env, claim);
    mkdirSync(join(dir, '.git'));
    expect(vetWorkspaceFolder(dir, 'm1', env, claim).ok).toBe(true);
  });
});
