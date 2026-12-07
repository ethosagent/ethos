// Task 3.2b review fixes (R1): the compose file is judged AFTER `docker compose config` resolved it,
// against an allowlist. Enforcers: `checkResolvedCompose` and `checkRawCompose` (compose-check.ts).
// The resolved shapes below are what compose v2.29 printed for the reviewer's probe files; the last
// block runs the real `docker compose config` on those files when ETHOS_TEST_DOCKER=1.
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { checkRawCompose, checkResolvedCompose } from '../compose-check';
import { LOOP_PORT, OK_RESOLVED, PORT, PROJECT, ROOT, resolvedWith } from './deploy-fixtures';

const env = { project: PROJECT, port: PORT, root: ROOT };
const rule = (doc: unknown): string | null => {
  const r = checkResolvedCompose(doc, env);
  return r.ok ? null : r.rule;
};
const svc = (service: Record<string, unknown>, top: Record<string, unknown> = {}) =>
  rule(resolvedWith(service, top));
const bind = (source: string, extra: Record<string, unknown> = {}) => ({
  type: 'bind',
  source,
  target: '/x',
  bind: { create_host_path: true },
  ...extra,
});
const namedVol = { type: 'volume', source: 'db', target: '/var/lib/db', volume: {} };
const DB = { volumes: { db: { name: `${PROJECT}_db` } } };

describe('checkResolvedCompose: what passes', () => {
  it('accepts the plain stack and reports its binds and images', () => {
    const withBind = resolvedWith({ volumes: [bind(`${ROOT}/data`, { read_only: true })] });
    expect(checkResolvedCompose(withBind, env)).toMatchObject({
      ok: true,
      binds: [`${ROOT}/data`],
      images: { web: 'app:1' },
    });
    expect(checkResolvedCompose(OK_RESOLVED, env)).toMatchObject({ ok: true, binds: [] });
  });

  it('accepts every allowed service key', () => {
    const full = {
      command: ['echo', '$$HOME'],
      entrypoint: ['a'],
      environment: { A: 'b', N: '3' },
      ports: [LOOP_PORT, { ...LOOP_PORT, host_ip: '::1' }],
      volumes: [bind(`${ROOT}/data`, { read_only: true }), namedVol],
      working_dir: '/x',
      user: '1000',
      healthcheck: { test: ['CMD', 'true'], interval: '5s' },
      restart: 'always',
      depends_on: { web: { condition: 'service_started', required: true } },
      labels: { x: 'y' },
    };
    expect(svc(full, DB)).toBeNull();
    expect(svc({})).toBeNull(); // no ports at all
  });
});

describe('checkResolvedCompose: the allowlist (B2)', () => {
  it.each([
    ['network_mode', 'host'],
    ['privileged', true],
    ['cap_add', ['SYS_ADMIN']],
    ['devices', [{ source: '/dev/sda', target: '/dev/sda', permissions: 'rwm' }]],
    ['cgroup_parent', '/'],
    ['cgroup', 'host'],
    ['uts', 'host'],
    ['pid', 'host'],
    ['ipc', 'host'],
    ['userns_mode', 'host'],
    ['sysctls', { 'kernel.core_pattern': '|/x' }],
    ['volumes_from', ['other']],
    ['gpus', 'all'],
    ['runtime', 'nvidia'],
    ['env_file', [{ path: '/etc/passwd', required: true }]],
    ['label_file', ['/etc/shadow']],
    ['secrets', [{ source: 's', target: '/run/secrets/s' }]],
    ['configs', [{ source: 'c' }]],
    ['build', { context: '/', dockerfile: 'Dockerfile', network: 'host' }],
    ['provider', { type: '/bin/sh', options: { c: 'id' } }],
    ['container_name', 'victim'],
    ['extends', { file: 'other.yml', service: 'x' }],
    ['expose', ['9999']],
    ['tmpfs', ['/run']],
    ['extra_hosts', ['host.docker.internal:host-gateway']],
    ['pull_policy', 'always'],
    ['profiles', ['x']],
  ])('refuses the service key %s', (key, value) => {
    expect(svc({ [key]: value })).toBe(`compose_key_not_allowed:${key}`);
  });

  it('names a refused key with plain characters only', () => {
    expect(svc({ 'x\n; rm -rf /': 1 })).toBe('compose_key_not_allowed:x_rm_-rf_');
  });

  it.each([
    ['secrets', { s: { name: `${PROJECT}_s`, environment: 'OPENAI_API_KEY' } }],
    ['configs', { c: { name: `${PROJECT}_c`, environment: 'AWS_SECRET_ACCESS_KEY' } }],
    ['include', ['other.yml']],
    ['x-top', 2],
    ['version', '3'],
  ])('refuses the top-level key %s', (key, value) => {
    expect(svc({}, { [key]: value })).toBe(`compose_top_level_not_allowed:${key}`);
  });

  it('refuses a network that is not the project default: an external `host`, a driver, an alias', () => {
    const hostNet = { networks: { h: { name: 'host', ipam: {}, external: true } } };
    expect(svc({ networks: { h: null } }, hostNet)).toBe('network_not_default');
    expect(svc({}, { networks: { default: { name: 'host', ipam: {}, external: true } } })).toBe(
      'network_not_default',
    );
    expect(
      svc({}, { networks: { default: { name: `${PROJECT}_default`, driver: 'macvlan' } } }),
    ).toBe('network_not_default');
    expect(svc({ networks: { default: { aliases: ['x'] } } })).toBe('network_not_default');
    expect(svc({ networks: { n: null } })).toBe('network_not_default');
  });

  it('refuses a named volume with driver_opts, a driver, external, or a name outside the project', () => {
    const top = (v: Record<string, unknown>) => ({ volumes: { db: v } });
    const use = { volumes: [namedVol] };
    const opts = { device: '/', o: 'bind', type: 'none' };
    expect(svc(use, top({ name: `${PROJECT}_db`, driver_opts: opts }))).toBe('volume_not_plain');
    expect(svc(use, top({ name: `${PROJECT}_db`, driver: 'local' }))).toBe('volume_not_plain');
    expect(svc(use, top({ name: 'db', external: true }))).toBe('volume_not_plain');
    expect(svc(use, top({ name: 'other_stack_data' }))).toBe('volume_not_plain');
  });

  it('refuses a volume that is not a declared named volume or a bind', () => {
    expect(svc({ volumes: [namedVol] })).toBe('volume_not_allowed'); // not declared at the top
    expect(svc({ volumes: [{ type: 'volume', target: '/data', volume: {} }] })).toBe(
      'volume_not_allowed',
    ); // anonymous
    expect(svc({ volumes: [{ type: 'tmpfs', target: '/run' }] })).toBe('volume_not_allowed');
    expect(svc({ volumes: [{ ...namedVol, volume: { subpath: '..' } }] }, DB)).toBe(
      'volume_not_allowed',
    );
    expect(svc({ volumes: [bind(`${ROOT}/data`, { bind: { propagation: 'shared' } })] })).toBe(
      'volume_not_allowed',
    );
  });

  it('refuses a bind that is writable (setuid file): read_only must be true', () => {
    expect(svc({ volumes: [bind(`${ROOT}/data`)] })).toBe('bind_not_read_only');
    expect(svc({ volumes: [bind(`${ROOT}/data`, { read_only: false })] })).toBe(
      'bind_not_read_only',
    );
    expect(svc({ volumes: [bind(`${ROOT}/data`, { read_only: true })] })).toBeNull();
    expect(svc({ volumes: [namedVol] }, DB)).toBeNull(); // writable state: a named volume
  });

  it.each([
    ['/', 'host_path_outside_workspace'],
    ['/etc', 'host_path_outside_workspace'],
    ['/work/app2', 'host_path_outside_workspace'],
    ['/work/app/../other', 'host_path_outside_workspace'],
    ['data', 'host_path_outside_workspace'],
    ['/var/run/docker.sock', 'docker_socket'],
    [`${ROOT}/x/docker.sock`, 'docker_socket'],
  ])('refuses the bind source %s', (source, want) => {
    expect(svc({ volumes: [bind(source)] })).toBe(want);
  });
});

describe('checkResolvedCompose: ports (S1)', () => {
  const ports = (...p: unknown[]) => svc({ ports: p });
  it('refuses a port with no host ip, or one that is not loopback', () => {
    const { host_ip: _ip, ...noIp } = LOOP_PORT;
    expect(ports(noIp)).toBe('port_not_loopback');
    for (const ip of ['0.0.0.0', '::', '192.168.1.5', 'localhost', '']) {
      expect(ports({ ...LOOP_PORT, host_ip: ip })).toBe('port_not_loopback');
    }
  });

  it('refuses any published port but the declared one', () => {
    const { published: _p, ...random } = LOOP_PORT;
    expect(ports({ ...LOOP_PORT, published: '8080' })).toBe('port_not_declared');
    expect(ports(LOOP_PORT, { ...LOOP_PORT, published: '4000' })).toBe('port_not_declared');
    expect(ports(random)).toBe('port_not_declared'); // container-only: a random host port
    expect(ports({ ...LOOP_PORT, published: '3000-3010' })).toBe('port_not_declared');
    expect(ports({ ...LOOP_PORT, published: 3000 })).toBe('port_not_declared');
    expect(ports('127.0.0.1:3000:3000')).toBe('port_not_declared');
  });

  it('refuses udp, host mode and an unknown port key', () => {
    expect(ports({ ...LOOP_PORT, protocol: 'udp' })).toBe('port_not_tcp');
    expect(ports({ ...LOOP_PORT, mode: 'host' })).toBe('port_not_declared');
    expect(ports({ ...LOOP_PORT, name: 'x' })).toBe('port_not_declared');
  });

  it('refuses a port on a second service', () => {
    const doc = resolvedWith({ ports: [LOOP_PORT] });
    (doc.services as Record<string, unknown>).api = {
      image: 'api:1',
      networks: { default: null },
      ports: [{ ...LOOP_PORT, published: '9000' }],
    };
    expect(rule(doc)).toBe('port_not_declared');
  });
});

describe('checkResolvedCompose: project, values and interpolation (B1, B3)', () => {
  it('refuses a resolved name that is not the fixed project', () => {
    expect(rule({ ...OK_RESOLVED, name: 'victim' })).toBe('compose_project_mismatch');
    const { name: _n, ...noName } = OK_RESOLVED;
    expect(rule(noName)).toBe('compose_project_mismatch');
  });

  it('refuses a `$` that would be interpolated when the checked config is read again', () => {
    expect(svc({ command: ['echo', ['$', '{HOME}'].join('')] })).toBe('compose_interpolation');
    expect(svc({ environment: { K: '$X' } })).toBe('compose_interpolation');
    expect(svc({ labels: { $k: 'v' } })).toBe('compose_interpolation');
    expect(svc({ image: 'app:$TAG' })).toBe('compose_interpolation');
    expect(svc({ command: ['echo', '$$$X'] })).toBe('compose_interpolation');
    expect(svc({ command: ['echo', '$$HOME'] })).toBeNull();
  });

  it('refuses an environment value passed through from the caller, and a compose label', () => {
    expect(svc({ environment: { OPENAI_API_KEY: null } })).toBe('env_not_literal');
    expect(svc({ environment: ['A=b'] })).toBe('env_not_literal');
    expect(svc({ labels: { 'com.docker.compose.project': 'victim' } })).toBe('label_not_allowed');
  });

  it('refuses a document that is not a stack, and a value of the wrong type', () => {
    expect(rule(null)).toBe('compose_invalid');
    expect(rule([])).toBe('compose_invalid');
    expect(rule({ name: PROJECT, services: {} })).toBe('compose_no_services'); // all in a profile
    expect(rule({ name: PROJECT, services: { web: 3 } })).toBe('compose_invalid');
    expect(rule({ name: PROJECT, services: { '-web': { image: 'a' } } })).toBe('compose_invalid');
    expect(svc({ image: 7 })).toBe('compose_value_invalid');
    expect(svc({ image: undefined })).toBe('compose_value_invalid');
    expect(svc({ user: { a: 1 } })).toBe('compose_value_invalid');
    expect(svc({ command: { a: 1 } })).toBe('compose_value_invalid');
  });
});

describe('checkRawCompose: the file as written', () => {
  const raw = (text: string): string | null => {
    const r = checkRawCompose(text);
    return r.ok ? null : r.rule;
  };
  it('refuses a top-level `name:`, text that is not one YAML mapping, and an oversized file', () => {
    expect(raw('services:\n  web:\n    image: a\n')).toBeNull();
    expect(raw('name: other-project\nservices:\n  web:\n    image: a\n')).toBe(
      'compose_name_not_allowed',
    );
    expect(raw('"na\\x6de": victim\nservices: {}\n')).toBe('compose_name_not_allowed');
    expect(raw('::: not yaml :::\n\t- [')).toBe('compose_invalid');
    expect(raw('- a\n')).toBe('compose_invalid');
    expect(raw('services: {}\n---\nservices: {}\n')).toBe('compose_invalid');
    expect(raw(`services: {}\n# ${'x'.repeat(300_000)}\n`)).toBe('compose_too_large');
  });
});

// The reviewer's probe files (review-3.2/cc, c2, c4), run through the real CLI. `config` needs the
// docker CLI and its compose plugin, not a running daemon.
const PROBES: Record<string, { compose: string; env?: string; refused: boolean }> = {
  'escaped dollar (B1)': {
    compose:
      'services:\n  web:\n    image: alpine\n    network_mode: "\\u0024{NET:-host}"\n' +
      '    privileged: "\\x24{P:-true}"\n    volumes: ["\\x24{X:-/}:/host"]\n    ports: ["8080:80"]\n',
    refused: true,
  },
  'host network, yes-privileged, bind volume driver (B2)': {
    compose:
      'services:\n  web:\n    image: alpine\n    privileged: yes\n    ports: ["127.0.0.1:8080:80"]\n' +
      '    networks: [h]\n    volumes: ["root:/host"]\nnetworks:\n  h:\n    name: host\n' +
      '    external: true\nvolumes:\n  root:\n    driver_opts: {type: none, o: bind, device: /}\n',
    refused: true,
  },
  'writable bind (setuid file)': {
    compose:
      'services:\n  web:\n    image: alpine\n    ports: ["127.0.0.1:8080:80"]\n    volumes: ["./data:/data"]\n',
    refused: true,
  },
  '.env project redirect (B3)': {
    compose: 'services:\n  web:\n    image: alpine\n    ports: ["127.0.0.1:8080:80"]\n',
    env: 'COMPOSE_PROJECT_NAME=victim\nCOMPOSE_PROFILES=x\n',
    refused: false, // the `.env` is not read: the project stays the fixed one and the stack passes
  },
};

describe.skipIf(process.env.ETHOS_TEST_DOCKER !== '1')('real `docker compose config`', () => {
  it.each(Object.entries(PROBES))('%s', async (_name, probe) => {
    const dir = await mkdtemp(join(tmpdir(), 'ethos-compose-'));
    try {
      await writeFile(join(dir, 'compose.yml'), probe.compose);
      if (probe.env !== undefined) await writeFile(join(dir, '.env'), probe.env);
      const { stdout } = await promisify(execFile)(
        'docker',
        [
          'compose',
          '-p',
          PROJECT,
          '--env-file',
          '/dev/null',
          '--project-directory',
          dir,
          '-f',
          join(dir, 'compose.yml'),
          'config',
          '--format',
          'json',
        ],
        { env: { PATH: process.env.PATH ?? '', HOME: dir } },
      );
      const doc: unknown = JSON.parse(stdout);
      expect((doc as { name?: string }).name).toBe(PROJECT);
      const verdict = checkResolvedCompose(doc, { project: PROJECT, port: 8080, root: dir });
      expect(verdict.ok).toBe(!probe.refused);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
