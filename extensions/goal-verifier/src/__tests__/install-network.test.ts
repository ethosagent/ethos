import type { ExecutableCheck, VerifierSpec } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { grantInstallNetwork, installsDependencies } from '../install-network';
import { classifyTier } from '../tier';

const cmd = (
  run: string,
  over: Partial<Extract<ExecutableCheck, { kind: 'command' }>> = {},
): ExecutableCheck => ({ id: 'c1', description: 'd', kind: 'command', run, ...over });
const spec = (...checks: ExecutableCheck[]): VerifierSpec => ({
  version: 1,
  checks,
  rubric: [],
  threshold: 0.8,
});

describe('installsDependencies', () => {
  it.each([
    'npm ci && npm test',
    'npm install',
    'npm i',
    'pnpm install --frozen-lockfile',
    'pnpm i',
    'yarn',
    'yarn install --immutable',
    'yarn --frozen-lockfile && yarn build',
    'bun install',
    'pip install -r requirements.txt',
    'pip3 install .',
    'python3 -m pip install -e .',
    'poetry install',
    'uv sync',
    'uv pip install -r r.txt',
    'cargo fetch',
    'cargo build --release',
    'go mod download',
    'bundle install',
    'composer install',
    'corepack enable && pnpm install --frozen-lockfile && pnpm test',
    'cd app; npm ci',
    'make\nnpm ci',
    '(cd web && yarn)',
    'CI=1 npm ci',
    'true | npm install',
  ])('matches %j', (run) => {
    expect(installsDependencies(run)).toBe(true);
  });

  it.each([
    'echo ok',
    'pnpm test',
    'pnpm run install-hooks',
    'npm test',
    'npm init',
    'yarn test',
    'yarn build',
    'cargo test',
    'go test ./...',
    'echo "npm ci"',
    "printf 'pnpm install'",
    'pnpm test # pnpm install first',
    'grep -r npm-ci docs',
    'pip list',
  ])('does not match %j', (run) => {
    expect(installsDependencies(run)).toBe(false);
  });
});

describe('grantInstallNetwork', () => {
  it('sets egress on an install command whose network is absent, and records a note', () => {
    const r = grantInstallNetwork(
      spec(cmd('corepack enable && pnpm install --frozen-lockfile && pnpm test')),
    );
    expect(r.spec.checks[0]).toMatchObject({ network: 'egress' });
    expect(r.note).toBe('check c1 installs dependencies, so its network was set to egress');
  });

  it('upgrades an explicit none', () => {
    const r = grantInstallNetwork(spec(cmd('npm ci && npm run build', { network: 'none' })));
    expect(r.spec.checks[0]).toMatchObject({ network: 'egress' });
  });

  it('leaves a non-install command at none and records no note', () => {
    const input = spec(cmd('pnpm test', { network: 'none' }));
    const r = grantInstallNetwork(input);
    expect(r.spec).toEqual(input);
    expect(r.note).toBeNull();
  });

  it('keeps an explicit egress without a note', () => {
    const r = grantInstallNetwork(spec(cmd('npm ci', { network: 'egress' })));
    expect(r.spec.checks[0]).toMatchObject({ network: 'egress' });
    expect(r.note).toBeNull();
  });

  it('names every upgraded check in one note and does not mutate the input', () => {
    const input = spec(cmd('npm ci'), { ...cmd('uv sync'), id: 'c2' });
    const r = grantInstallNetwork(input);
    expect(r.note).toBe('checks c1, c2 install dependencies, so their network was set to egress');
    expect(input.checks[0]).not.toHaveProperty('network');
  });

  it('upgrades a test check that installs, and leaves one that only runs tests', () => {
    const t = (id: string, run: string): ExecutableCheck => ({
      id,
      description: 'd',
      kind: 'test',
      run,
      lockFiles: ['a.test.ts'],
      report: 'junit',
    });
    const r = grantInstallNetwork(
      spec(
        t('t1', 'corepack enable && pnpm install --frozen-lockfile && pnpm test'),
        t('t2', 'pnpm test'),
      ),
    );
    expect(r.spec.checks[0]).toMatchObject({ kind: 'test', network: 'egress' });
    expect(r.spec.checks[1]).not.toHaveProperty('network');
    expect(r.note).toBe('check t1 installs dependencies, so its network was set to egress');
    expect(classifyTier(r.spec)).toBe('T1');
  });

  it('raises the tier from T0 to T1', () => {
    const input = spec(cmd('npm ci', { network: 'none' }));
    expect(classifyTier(input)).toBe('T0');
    expect(classifyTier(grantInstallNetwork(input).spec)).toBe('T1');
  });
});
