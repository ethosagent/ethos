import { MISSION_STATUS_VERBS } from '@ethosagent/web-contracts';
import { describe, expect, it } from 'vitest';
import { primaryAction } from '../primary-action';

describe('primaryAction', () => {
  it('maps every server verb to an action', () => {
    for (const verb of MISSION_STATUS_VERBS) {
      expect(primaryAction(verb, 'pm'), verb).toBeDefined();
    }
  });

  it('Start, Pause and Resume are the state-change RPCs; Answer opens that personality chat', () => {
    expect(primaryAction('Start', 'pm')).toEqual({ kind: 'activate' });
    expect(primaryAction('Pause', 'pm')).toEqual({ kind: 'pause' });
    expect(primaryAction('Resume', 'pm')).toEqual({ kind: 'resume' });
    expect(primaryAction('Answer', 'pm')).toEqual({ kind: 'link', to: '/p/pm/chat' });
  });
});
