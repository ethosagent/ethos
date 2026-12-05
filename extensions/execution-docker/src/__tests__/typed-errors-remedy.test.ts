// plan actionable-failures L1.3 / D11 — every typed error this package exports
// either carries a valid remedy or is exempt with a reason, and no remedy ever
// proposes exposing the Docker socket. A NEW typed error with no fixture here
// fails the census, so "I added an error and forgot its remedy" cannot ship.
import { remedyOf } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import * as mod from '../index';

const FIXTURES: Record<string, () => Error> = {
  ExecAbortedError: () => new mod.ExecAbortedError(),
  ExecTimeoutError: () => new mod.ExecTimeoutError(),
  InvalidImageRefError: () => new mod.InvalidImageRefError('node:24'),
  MissingDockerImageError: () => new mod.MissingDockerImageError(),
  DockerImageNotPulledError: () => new mod.DockerImageNotPulledError('node@sha256:abc'),
  DockerRunError: () => new mod.DockerRunError(125, 'boom'),
  DockerUnavailableError: () => new mod.DockerUnavailableError(),
  ForbiddenMountError: () => new mod.ForbiddenMountError('/var/run/docker.sock'),
  ConstitutionMountError: () =>
    new mod.ConstitutionMountError('/var/run/docker.sock', 'denied by constitution'),
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal fs_reach token, not a template
  EmptySubstitutionError: () => new mod.EmptySubstitutionError('CWD', '${CWD}/x'),
  RpcProtocolError: () => new mod.RpcProtocolError('bad frame'),
  RpcVersionMismatchError: () => new mod.RpcVersionMismatchError(1, 2),
};

/** Typed errors that carry no remedy, each with the reason. */
const EXEMPT: Record<string, string> = {
  ExecTimeoutError: "the command's own outcome (it ran too long), not a runtime fault",
  ExecAbortedError: "the caller's own abort, not a runtime fault",
  DockerRunError: 'the cause is unknown; a guessed fix would be a new wrong diagnosis (plan D7)',
  EmptySubstitutionError:
    'raised in core for a personality fs_reach authoring error, not docker setup',
  RpcProtocolError: 'internal shim wire-protocol fault; nothing an operator can apply',
  RpcVersionMismatchError: 'internal shim/host version skew; nothing an operator can apply',
};

const errorClasses = Object.entries(mod).filter(
  ([, v]) => typeof v === 'function' && (v as { prototype?: unknown }).prototype instanceof Error,
);

describe('execution-docker typed errors carry remedies', () => {
  it('every exported Error class has a fixture, and no fixture is stale', () => {
    expect(errorClasses.map(([n]) => n).sort()).toEqual(Object.keys(FIXTURES).sort());
  });

  it('every exempt entry names a real fixture', () => {
    for (const name of Object.keys(EXEMPT)) expect(FIXTURES).toHaveProperty(name);
  });

  for (const [name, make] of Object.entries(FIXTURES)) {
    describe(name, () => {
      const err = make();

      it('has a string code', () => {
        expect(typeof (err as unknown as { code?: unknown }).code).toBe('string');
      });

      if (name in EXEMPT) {
        it('is exempt and carries no remedy', () => {
          expect(remedyOf(err)).toBeUndefined();
        });
        return;
      }

      it('carries a valid remedy whose id is the error code', () => {
        const r = remedyOf(err);
        expect(r).toBeDefined();
        expect(r?.id).toBe((err as unknown as { code: string }).code);
      });

      it('never proposes exposing the Docker socket (D11)', () => {
        const r = remedyOf(err);
        const text = `${r?.summary ?? ''}\n${r?.command ?? ''}`;
        expect(text).not.toMatch(/docker\.sock|DOCKER_HOST|usermod|-v\s+\S*docker/i);
      });

      it('a host remedy says "host" in its summary', () => {
        const r = remedyOf(err);
        if (r?.where === 'host') expect(r.summary).toMatch(/host/);
      });
    });
  }

  it('mount remedies never echo the personality-authored path', () => {
    for (const err of [FIXTURES.ForbiddenMountError?.(), FIXTURES.ConstitutionMountError?.()]) {
      expect(err?.message).toContain('/var/run/docker.sock');
      expect(remedyOf(err)?.summary).not.toContain('/var/run');
    }
  });
});
