import type { Mission } from '@ethosagent/types';
import { renderMissionStatus } from '@ethosagent/wiring';
import { Notification } from 'electron';

// Missions task 5.5, surface table row "Desktop": a waiting question is a desktop notification
// that opens that personality's chat. The body is `renderMissionStatus`'s sentence (the same string
// every surface shows). The click shows the main window and loads `missionChatPath(personalityId)`
// in it, the web route `/p/:personalityId/chat` (apps/web `scopeNav.ts`). The window shows the
// question card inside that chat; the notification itself carries no answer button.
// Tests: `__tests__/missions-surface-matrix-clients.test.ts`.
// Binding: the desktop host calls `showMissionQuestionNotification` from the question-card sender it
// registers with `MissionsRuntime.setQuestionCardSender` (see the 5.5b report).

export function missionChatPath(personalityId: string): string {
  return `/p/${encodeURIComponent(personalityId)}/chat`;
}

/** The part of `BrowserWindow` this file uses. */
export interface MissionNotificationWindow {
  show(): void;
  focus(): void;
  isFocused(): boolean;
  webContents: { getURL(): string };
  loadURL(url: string): Promise<void>;
}

export interface MissionNotificationLike {
  on(event: 'click', listener: () => void): void;
  show(): void;
}

export interface MissionQuestionNotificationInput {
  mission: Pick<
    Mission,
    | 'title'
    | 'state'
    | 'level'
    | 'pausedReason'
    | 'pausedReasonCode'
    | 'stopReason'
    | 'stopReasonCode'
    | 'personalityId'
  >;
  /** The personality's display name, or null when it is missing. */
  personalityName: string | null;
  /** The item the question parked, named in the sentence. */
  parkedItem: string;
}

export function showMissionQuestionNotification(
  mainWindow: MissionNotificationWindow,
  input: MissionQuestionNotificationInput,
  create: (opts: { title: string; body: string }) => MissionNotificationLike = (opts) =>
    new Notification(opts),
): void {
  // The owner is already looking at the app: the chat shows the card.
  if (mainWindow.isFocused()) return;
  const body = renderMissionStatus({
    mission: input.mission,
    personality: input.personalityName === null ? null : { name: input.personalityName },
    waitingOn: input.parkedItem,
  }).sentence;
  const notification = create({ title: input.mission.title, body });
  notification.on('click', () => {
    mainWindow.show();
    mainWindow.focus();
    // An empty or `about:blank` window URL cannot be a base: show the window, skip navigation.
    // Pinned by the "window URL" case in `__tests__/missions-surface-matrix-clients.test.ts`.
    try {
      const target = new URL(
        missionChatPath(input.mission.personalityId),
        mainWindow.webContents.getURL(),
      );
      if (target.protocol === 'http:' || target.protocol === 'https:') {
        void mainWindow.loadURL(target.toString());
      }
    } catch {
      // not navigable: the window is already in front
    }
  });
  notification.show();
}
