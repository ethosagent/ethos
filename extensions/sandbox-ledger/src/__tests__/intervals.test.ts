import { describe, expect, it } from 'vitest';
import { SQLiteSandboxLedger } from '../index';

describe('SQLiteSandboxLedger — intervals', () => {
  it('stores vcpu and memory per interval and refuses a second open one', () => {
    const l = new SQLiteSandboxLedger(':memory:');
    l.openInterval('goal:a', 10, 'create', 2, 4096);
    expect(() => l.openInterval('goal:a', 11, 'restore', 2, 4096)).toThrow(/open interval/);
    l.closeInterval('goal:a', 20);
    l.openInterval('goal:a', 30, 'restore', 4, 8192);
    expect(l.intervals('goal:a')).toEqual([
      {
        id: 1,
        workspaceKey: 'goal:a',
        startedAt: 10,
        endedAt: 20,
        cause: 'create',
        vcpu: 2,
        memoryMb: 4096,
      },
      {
        id: 2,
        workspaceKey: 'goal:a',
        startedAt: 30,
        endedAt: null,
        cause: 'restore',
        vcpu: 4,
        memoryMb: 8192,
      },
    ]);
    l.close();
  });
});
