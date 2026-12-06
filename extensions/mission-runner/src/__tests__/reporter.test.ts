import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { reporterSetup } from './reporter-fixtures';

describe('MissionReporter delivery', () => {
  it("delivery 'owed' keeps the marker; the delivery ledger owns the retry", async () => {
    const s = await reporterSetup({ notify: async () => 'owed' });
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.reports().map((r) => r.state)).toEqual(['owed']);
    s.at(0, '09:00');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.sent).toHaveLength(1);
    expect(s.turns).toHaveLength(1);
    expect(s.reports()).toHaveLength(1);
  });

  it("'held' counts as handed off", async () => {
    const s = await reporterSetup({ notify: async () => 'held' });
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.reports()[0]).toMatchObject({ state: 'sent', deliveryRef: 'telegram:42' });
  });

  it('a send that wrote nothing durable retries the stored body without a second LLM call', async () => {
    const s = await reporterSetup({ notify: async (_t, n) => n > 1 });
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.reports().map((r) => r.state)).toEqual(['composed']);
    expect(s.errors).toHaveLength(1);
    s.at(0, '08:45');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.turns).toHaveLength(1);
    expect(s.sent).toHaveLength(2);
    expect(s.sent[1]?.text).toBe(s.sent[0]?.text);
    expect(s.reports().map((r) => r.state)).toEqual(['sent']);
  });

  it('a notify that throws leaves the report composed and reports the error', async () => {
    const s = await reporterSetup({
      notify: async (_t, n) => {
        if (n === 1) throw new Error('gateway down');
        return true;
      },
    });
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.reports().map((r) => r.state)).toEqual(['composed']);
    expect(String(s.errors[0])).toContain('gateway down');
    s.at(0, '08:40');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.reports().map((r) => r.state)).toEqual(['sent']);
  });

  it('an external channel with no notify bound writes nothing and tries again later', async () => {
    const s = await reporterSetup({ notify: 'none' });
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.reports()).toEqual([]);
    expect(s.turns).toHaveLength(0);
  });

  it('a failed turn leaves a composed row with no body, sends nothing, and the next tick retries', async () => {
    const s = await reporterSetup({
      events: (n) =>
        n === 1
          ? [
              { type: 'error', error: 'provider down', code: 'llm' },
              { type: 'done', text: '' },
            ]
          : [{ type: 'done', text: 'Recovered.' }],
    });
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.sent).toEqual([]);
    expect(s.reports().map((r) => [r.state, r.bodyMd])).toEqual([['composed', null]]);
    expect(s.errors).toHaveLength(1);
    expect(s.drained.count).toBe(1);
    s.at(0, '08:40');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.reports().map((r) => [r.state, r.bodyMd])).toEqual([['sent', 'Recovered.']]);
  });

  it('redacts the body before it is stored or sent', async () => {
    const secret = 'AKIAIOSFODNN7EXAMPLE';
    const s = await reporterSetup({ body: `Deployed with key ${secret}.` });
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.sent[0]?.text).not.toContain(secret);
    expect(s.reports()[0]?.bodyMd).not.toContain(secret);
  });

  it('writes a report event through the audit for a delivered report', async () => {
    const s = await reporterSetup();
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    const events = s.store.listEvents('m1').filter((e) => e.kind === 'report');
    expect(events).toHaveLength(1);
    const payload = JSON.parse(events[0]?.payloadJson ?? '{}');
    expect(payload).toMatchObject({ report_id: s.reports()[0]?.id, state: 'sent' });
  });

  it('the facts hash and body are stored on the row', async () => {
    const s = await reporterSetup();
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    const [r] = s.reports();
    expect(r?.factsSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(r?.kind).toBe('daily');
    expect(r?.bodyMd).toContain('shipped a thing');
  });

  it('an unknown mission throws mission_not_found', async () => {
    const s = await reporterSetup();
    await expect(s.reporter.compose('nope')).rejects.toThrow('mission_not_found');
  });
});

describe('single owner: reports', () => {
  it('only the reporter, the store and its view touch report writes', () => {
    const root = join(import.meta.dirname, '..', '..', '..');
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        if (name === '__tests__' || name === 'node_modules' || name === 'dist') continue;
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.ts')) files.push(p);
      }
    };
    for (const pkg of ['mission-runner', 'mission-store']) walk(join(root, pkg, 'src'));
    walk(join(root, '..', 'packages', 'wiring', 'src'));
    const writers = files
      .filter((f) => /\b(settleReport|insertReport)\b/.test(readFileSync(f, 'utf8')))
      .map((f) =>
        f.slice(
          f.indexOf('/extensions/') === -1 ? f.indexOf('/packages/') : f.indexOf('/extensions/'),
        ),
      )
      .sort();
    expect(writers).toEqual([
      '/extensions/mission-runner/src/store-view.ts',
      '/extensions/mission-runner/src/tell/reporter.ts',
      '/extensions/mission-store/src/index.ts',
    ]);
  });
});
