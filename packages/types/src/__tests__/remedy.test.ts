import { describe, expect, it } from 'vitest';
import { REMEDY_COMMAND_MAX, REMEDY_SUMMARY_MAX, remedyOf } from '../remedy';

const valid = {
  id: 'DOCKER_IMAGE_NOT_PULLED',
  summary: 'The sandbox image is not in the local Docker cache of the host running Ethos.',
  command: 'docker pull node@sha256:abc',
  where: 'host',
  safeToAutoApply: true,
};

describe('remedyOf', () => {
  it('accepts a valid shape carried on err.remedy', () => {
    expect(remedyOf(Object.assign(new Error('x'), { remedy: valid }))).toEqual(valid);
  });

  it('accepts a remedy without a command', () => {
    const { command: _c, ...noCommand } = valid;
    expect(remedyOf({ remedy: noCommand })).toEqual(noCommand);
  });

  it('rejects a missing where', () => {
    const { where: _w, ...bad } = valid;
    expect(remedyOf({ remedy: bad })).toBeUndefined();
  });

  it('rejects an unknown where', () => {
    expect(remedyOf({ remedy: { ...valid, where: 'sandbox' } })).toBeUndefined();
  });

  it('rejects an over-cap command', () => {
    const command = 'x'.repeat(REMEDY_COMMAND_MAX + 1);
    expect(remedyOf({ remedy: { ...valid, command } })).toBeUndefined();
  });

  it('rejects an over-cap summary', () => {
    const summary = 'x'.repeat(REMEDY_SUMMARY_MAX + 1);
    expect(remedyOf({ remedy: { ...valid, summary } })).toBeUndefined();
  });

  it('rejects a multi-line command', () => {
    expect(remedyOf({ remedy: { ...valid, command: 'docker pull a\nrm -rf /' } })).toBeUndefined();
  });

  it('rejects control characters in summary and command', () => {
    for (const c of ['\r', '\n', '\t', '\u0000', '\u001b', '\u007f']) {
      expect(remedyOf({ remedy: { ...valid, summary: `a${c}b` } })).toBeUndefined();
      expect(remedyOf({ remedy: { ...valid, command: `a${c}b` } })).toBeUndefined();
    }
  });

  it('rejects Unicode line separators and C1 controls in summary and command', () => {
    for (const c of ['\u2028', '\u2029', '\u0085', '\u0080', '\u009f']) {
      expect(remedyOf({ remedy: { ...valid, summary: `a${c}b` } })).toBeUndefined();
      expect(remedyOf({ remedy: { ...valid, command: `a${c}b` } })).toBeUndefined();
    }
  });

  it('requires id to be SCREAMING_SNAKE', () => {
    for (const id of ['docker_image', 'Docker', '1ABC', 'A-B', 'A B']) {
      expect(remedyOf({ remedy: { ...valid, id } })).toBeUndefined();
    }
    expect(remedyOf({ remedy: { ...valid, id: 'A1_B2' } })).toBeDefined();
  });

  it('rejects a non-boolean safeToAutoApply and an empty id', () => {
    expect(remedyOf({ remedy: { ...valid, safeToAutoApply: 'yes' } })).toBeUndefined();
    expect(remedyOf({ remedy: { ...valid, id: '' } })).toBeUndefined();
  });

  it('returns undefined for non-objects and errors without a remedy', () => {
    expect(remedyOf(undefined)).toBeUndefined();
    expect(remedyOf(null)).toBeUndefined();
    expect(remedyOf('boom')).toBeUndefined();
    expect(remedyOf(42)).toBeUndefined();
    expect(remedyOf(new Error('x'))).toBeUndefined();
    expect(remedyOf({ remedy: 'nope' })).toBeUndefined();
  });
});
