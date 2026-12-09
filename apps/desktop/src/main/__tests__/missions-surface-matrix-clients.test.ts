import { renderMissionStatus } from '@ethosagent/wiring';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ Notification: class {} }));

import {
  type MissionNotificationLike,
  type MissionNotificationWindow,
  type MissionQuestionNotificationInput,
  missionChatPath,
  showMissionQuestionNotification,
} from '../mission-notification';

// Surface-table row "Desktop" (P5): a waiting question is a notification that opens that
// personality's chat. Enforcer: `showMissionQuestionNotification`
// (apps/desktop/src/main/mission-notification.ts).

const INPUT: MissionQuestionNotificationInput = {
  mission: {
    title: 'Weekly digest',
    state: 'active',
    level: 0,
    pausedReason: null,
    pausedReasonCode: null,
    stopReason: null,
    stopReasonCode: null,
    personalityId: 'researcher',
  },
  personalityName: 'Researcher',
  parkedItem: 'Merge the docs PR',
};

function fakes(focused = false, url = 'http://127.0.0.1:3000/p/other/memory') {
  const loaded: string[] = [];
  const win: MissionNotificationWindow = {
    show: vi.fn(),
    focus: vi.fn(),
    isFocused: () => focused,
    webContents: { getURL: () => url },
    loadURL: async (u) => {
      loaded.push(u);
    },
  };
  let click: () => void = () => {};
  const created: Array<{ title: string; body: string }> = [];
  const notification: MissionNotificationLike = {
    on: (_e, l) => {
      click = l;
    },
    show: vi.fn(),
  };
  const create = (o: { title: string; body: string }) => {
    created.push(o);
    return notification;
  };
  return { win, loaded, created, create, clickIt: () => click(), notification };
}

describe('desktop missions (surface matrix, clients)', () => {
  it('a notification for mission X opens the chat of X personality', () => {
    const f = fakes();
    showMissionQuestionNotification(f.win, INPUT, f.create);
    f.clickIt();
    expect(f.loaded).toEqual(['http://127.0.0.1:3000/p/researcher/chat']);
    expect(f.win.show).toHaveBeenCalled();
  });

  it.each(['', 'about:blank'])(
    'a click with the window URL %j shows the window and does not throw or navigate',
    (url) => {
      const f = fakes(false, url);
      showMissionQuestionNotification(f.win, INPUT, f.create);
      expect(() => f.clickIt()).not.toThrow();
      expect(f.loaded).toEqual([]);
      expect(f.win.show).toHaveBeenCalled();
    },
  );

  it('the body is the renderMissionStatus sentence', () => {
    const f = fakes();
    showMissionQuestionNotification(f.win, INPUT, f.create);
    const sentence = renderMissionStatus({
      mission: INPUT.mission,
      personality: { name: 'Researcher' },
      waitingOn: 'Merge the docs PR',
    }).sentence;
    expect(f.created[0]?.body).toBe(sentence);
  });

  it('does not notify while the window is focused', () => {
    const f = fakes(true);
    showMissionQuestionNotification(f.win, INPUT, f.create);
    expect(f.notification.show).not.toHaveBeenCalled();
  });

  it('the chat path encodes the personality id', () => {
    expect(missionChatPath('a/b')).toBe('/p/a%2Fb/chat');
  });
});
