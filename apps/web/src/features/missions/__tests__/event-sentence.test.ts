import { describe, expect, it } from 'vitest';
import { eventSentence } from '../event-sentence';

const ev = (kind: string, actor: string, payloadJson = '{}') => ({ kind, actor, payloadJson });

describe('eventSentence', () => {
  it('says what the owner did in the second person', () => {
    const paused = ev('state_changed', 'cli', '{"state":{"from":"active","to":"paused"}}');
    expect(eventSentence(paused, 'Coach')).toBe('You paused it');
    const started = ev('state_changed', 'web:admin', '{"state":{"from":"draft","to":"active"}}');
    expect(eventSentence(started, 'Coach')).toBe('You started it');
  });

  it('names the personality for its own events', () => {
    expect(eventSentence(ev('suggestion', 'mission:m1abc'), 'Coach')).toBe(
      'Coach suggested an idea',
    );
    expect(eventSentence(ev('report', 'mission:m1abc'), 'Coach')).toBe('Report sent');
  });

  it('says in words what the version events mean', () => {
    expect(eventSentence(ev('premortem', 'mission:auto'), 'Coach')).toBe(
      'Coach listed what could go wrong with the next version',
    );
    expect(eventSentence(ev('version_scoped', 'system'), 'Coach')).toBe(
      'Ethos agreed what the next version covers',
    );
    expect(eventSentence(ev('version_achieved', 'system'), 'Coach')).toBe(
      'Ethos finished a version',
    );
  });

  it('says in words what the network audit rows mean', () => {
    expect(eventSentence(ev('network_exempt', 'mission:m1abc'), 'Coach')).toBe(
      'Coach used a local port you allowed',
    );
    expect(eventSentence(ev('tool_blocked', 'mission:m1abc'), 'Coach')).toBe(
      'Coach was stopped from an action',
    );
  });

  it('shows no sentence for an internal fyi marker with no text, and keeps a real update', () => {
    expect(
      eventSentence(ev('fyi', 'system', '{"drift_failed":"error","at":"t"}'), 'Coach'),
    ).toBeNull();
    expect(
      eventSentence(ev('fyi', 'system', '{"discovery_attempt":"d","outcome":"ok"}'), 'Coach'),
    ).toBeNull();
    expect(eventSentence(ev('fyi', 'system', 'not json'), 'Coach')).toBeNull();
    expect(eventSentence(ev('fyi', 'mission:auto', '{"text":"Shipped it"}'), 'Coach')).toBe(
      'Coach shared an update',
    );
  });

  it('falls back to a generic sentence for unknown kinds and unreadable payloads', () => {
    expect(eventSentence(ev('tool_call', 'mission:m1abc'), 'Coach')).toBe('Coach made a change');
    expect(eventSentence(ev('state_changed', 'system', 'not json'), 'Coach')).toBe(
      'Ethos changed its state',
    );
  });
});
