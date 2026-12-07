import { describe, expect, it } from 'vitest';
import { MissionAudit } from '../tell/audit';
import { briefIntake, briefOptions, type IntakeBrief } from '../think/brief-intake';
import { FakeStore } from './fixtures';

function setup(briefs: IntakeBrief[]) {
  const store = new FakeStore();
  store.insertMission({
    id: 'm1',
    personalityId: 'engineer',
    title: 't',
    charterPath: 'p',
    charterSha256: 'a'.repeat(64),
    level: 0,
    mode: 'standard',
    traceId: 'trace-m1',
  });
  let n = 0;
  const audit = new MissionAudit(store, { newId: () => `e${++n}` });
  const calls: string[] = [];
  const port = {
    listBriefsForMission: (id: string) => {
      calls.push(id);
      return briefs;
    },
  };
  return { store, audit, deps: { briefs: port, audit, events: store }, calls };
}

const brief = (id: string, body: string, rec: string | null = null): IntakeBrief => ({
  id,
  explorationId: 'EXP-0001',
  version: 1,
  bodyMd: body,
  recommendedOption: rec,
  partial: false,
});
const BODY = '## Found\n- x\n\n## Options\n- Ship the wizard\n* Cut the form\n\n## Risk\nlow\n';

describe('brief intake', () => {
  it('parses only the Options section', () => {
    expect(briefOptions(BODY)).toEqual(['Ship the wizard', 'Cut the form']);
    expect(briefOptions('## Found\n- x')).toEqual([]);
  });

  describe('option parsing', () => {
    it('keeps top-level bullets and strips numbers, ignores nesting, paragraphs and code', () => {
      expect(briefOptions('## Options\n1. one\n2. two')).toEqual(['one', 'two']);
      expect(briefOptions('## Options\n- A\n  - sub of A\n- B')).toEqual(['A', 'B']);
      expect(briefOptions('## Options\r\n- A\r\n- B\r\n\r\n## Evidence\r\n- e')).toEqual([
        'A',
        'B',
      ]);
      expect(briefOptions('## Options\nplain line\n```\n- in code\n# c\n```\n- A')).toEqual(['A']);
    });

    it('stops at any heading level', () => {
      expect(briefOptions('## Options\n- A\n### Details\nplain\n# Top\n- B')).toEqual(['A']);
    });

    it('a partial-brief sentence is not an option when it is a paragraph', () => {
      const body =
        '## Options\nThe window ended before the question was answered; no options were weighed.\n\n## Evidence\n- x';
      expect(briefOptions(body)).toEqual([]);
    });
  });

  it('creates one suggestion event per brief option, no duplicates on re-run', () => {
    const { deps, store, calls } = setup([
      brief('B-1', BODY, 'Cut the form'),
      { ...brief('B-2', BODY), explorationId: 'EXP-0002' },
    ]);
    const first = briefIntake('m1', deps);
    expect(first.created).toHaveLength(4);
    expect(first.duplicates).toBe(0);
    expect(store.events.map((e) => e.kind)).toEqual(Array(4).fill('suggestion'));
    expect(store.events.every((e) => e.refStore === 'initiatives')).toBe(true);
    expect(store.events.map((e) => e.refId)).toEqual(['B-1', 'B-1', 'B-2', 'B-2']);
    const first1 = JSON.parse(store.events[1]?.payloadJson ?? '{}');
    expect(first1).toMatchObject({ option: 'Cut the form', recommendation: 'Cut the form' });
    expect(first1).not.toHaveProperty('recommended');
    expect(store.events.every((e) => e.actor === 'system')).toBe(true);

    const again = briefIntake('m1', deps);
    expect(again.created).toEqual([]);
    expect(again.duplicates).toBe(4);
    expect(store.events).toHaveLength(4);
    // Only the read port was called; nothing else on Think is reachable from here.
    expect(calls).toEqual(['m1', 'm1']);
  });

  it('records a new brief version without repeating the old one', () => {
    const briefs = [brief('B-1', BODY)];
    const { deps, store } = setup(briefs);
    briefIntake('m1', deps);
    briefs.push({ ...brief('B-2', '## Options\n- Dig deeper'), version: 2 });
    expect(briefIntake('m1', deps).created).toHaveLength(1);
    expect(store.events).toHaveLength(3);
  });

  describe('option dedupe', () => {
    it('a v2 with an identical body, or reordered, adds nothing; one new option adds one', () => {
      const briefs = [brief('B-1', '## Options\n- Ship the wizard\n- Cut the form')];
      const { deps, store } = setup(briefs);
      expect(briefIntake('m1', deps).created).toHaveLength(2);
      briefs.push({ ...brief('B-2', briefs[0]?.bodyMd ?? ''), version: 2 });
      expect(briefIntake('m1', deps).created).toHaveLength(0);
      briefs.push({
        ...brief('B-3', '## Options\n- cut  the FORM\n- Ship the wizard'),
        version: 3,
      });
      expect(briefIntake('m1', deps).created).toHaveLength(0);
      briefs.push({
        ...brief('B-4', '## Options\n- Ship the wizard\n- Add a video\n- Cut the form'),
        version: 4,
      });
      const r = briefIntake('m1', deps);
      expect(r.created).toHaveLength(1);
      expect(JSON.parse(r.created[0]?.payloadJson ?? '{}')).toMatchObject({
        option: 'Add a video',
      });
      expect(store.events.filter((e) => e.kind === 'suggestion')).toHaveLength(3);
    });

    it('the same text under a different exploration is a different suggestion', () => {
      const { deps } = setup([
        brief('B-1', '## Options\n- Same'),
        { ...brief('B-2', '## Options\n- Same'), explorationId: 'EXP-0002' },
      ]);
      expect(briefIntake('m1', deps).created).toHaveLength(2);
    });

    it('redaction patterns cannot break dedupe', () => {
      const briefs = [brief('B-1', '## Options\n- Ship the wizard\n- Cut the form')];
      const store = new FakeStore();
      store.insertMission({
        id: 'm1',
        personalityId: 'engineer',
        title: 't',
        charterPath: 'p',
        charterSha256: 'a'.repeat(64),
        level: 0,
        mode: 'standard',
        traceId: 'trace-m1',
      });
      let n = 0;
      const audit = new MissionAudit(store, {
        newId: () => `e${++n}`,
        redactPatterns: ['brief:[^\\s"]+', 'wizard', 'EXP-\\d+'],
      });
      const deps = { briefs: { listBriefsForMission: () => briefs }, audit, events: store };
      expect(briefIntake('m1', deps).created).toHaveLength(2);
      expect(store.events.some((e) => e.redacted)).toBe(true);
      expect(briefIntake('m1', deps).created).toHaveLength(0);
      expect(store.events).toHaveLength(2);
    });
  });

  describe('no options', () => {
    it('a partial brief yields no suggestion and one fyi, once', () => {
      const partial = { ...brief('B-1', '## Options\n- looks like an option', 'x'), partial: true };
      const { deps, store } = setup([partial]);
      const r = briefIntake('m1', deps);
      expect(r.created).toEqual([]);
      expect(r.noOptions).toHaveLength(1);
      expect(store.events.map((e) => [e.kind, e.actor, e.refId])).toEqual([
        ['fyi', 'system', 'B-1'],
      ]);
      expect(JSON.parse(store.events[0]?.payloadJson ?? '{}').note).toBe(
        'brief B-1 has no options',
      );
      expect(briefIntake('m1', deps).noOptions).toEqual([]);
      expect(store.events).toHaveLength(1);
    });

    it('a brief with no Options section yields no suggestion, and recommendedOption is not used', () => {
      const { deps, store } = setup([brief('B-1', '## Found\n- x', 'Do the thing')]);
      expect(briefIntake('m1', deps).created).toEqual([]);
      expect(store.events.map((e) => e.kind)).toEqual(['fyi']);
    });
  });
});

describe('brief intake with no briefs', () => {
  it('returns an empty result without reading the timeline', () => {
    const { deps, store } = setup([]);
    let reads = 0;
    const events = {
      listEvents: (id: string) => {
        reads++;
        return store.listEvents(id);
      },
    };
    expect(briefIntake('m1', { ...deps, events })).toEqual({
      created: [],
      noOptions: [],
      duplicates: 0,
    });
    expect(reads).toBe(0);
  });
});
