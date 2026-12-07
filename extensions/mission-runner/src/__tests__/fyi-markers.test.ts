// 4.5 review: internal fyi marker events (drift, discovery attempts) carry no `text`; the owner's FYI
// list must not show them or let them crowd out real FYIs.
import { describe, expect, it } from 'vitest';
import { world } from './question-fixtures';

describe('recentFyis and internal marker events', () => {
  it('skips fyi events with no text, so 12 markers do not hide a real FYI', () => {
    const w = world('standard');
    w.h.audit.append({
      missionId: 'm1',
      kind: 'fyi',
      actor: 'mission:auto',
      payload: { key: 'real:1', text: 'Shipped the shorter form' },
    });
    for (let i = 0; i < 12; i++) {
      w.h.audit.append({
        missionId: 'm1',
        kind: 'fyi',
        actor: 'system',
        payload:
          i % 2 === 0
            ? { discovery_attempt: `d${i}`, outcome: 'error' }
            : { drift_failed: 'error', at: 't' },
      });
    }
    const shown = w.questions.recentFyis('m1');
    expect(shown.map((f) => f.text)).toEqual(['Shipped the shorter form']);
  });
});
