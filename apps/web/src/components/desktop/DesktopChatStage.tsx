import { ConfigProvider } from 'antd';
import type { ComponentProps } from 'react';
import { personalityTheme } from '../../lib/theme';
import { ApprovalModal } from '../chat/ApprovalModal';
import { DesktopMode } from './DesktopMode';

// Plan 08 Task 6.5, the desktop stage that replaces the chat column (the same stage-swap as the
// browser takeover). An approval for a desktop action keeps its own modal on top of it.
export function DesktopChatStage({
  sessionId,
  personalityId,
  pendingApproval,
  onBackToChat,
}: {
  sessionId: string;
  personalityId: Parameters<typeof personalityTheme>[0];
  pendingApproval: ComponentProps<typeof ApprovalModal>['request'] | undefined;
  onBackToChat: () => void;
}) {
  return (
    <ConfigProvider theme={personalityTheme(personalityId)}>
      <div className="chat-tab chat-tab-call">
        <DesktopMode key={sessionId} sessionId={sessionId} onBackToChat={onBackToChat} />
        {pendingApproval ? (
          <ApprovalModal key={pendingApproval.approvalId} request={pendingApproval} />
        ) : null}
      </div>
    </ConfigProvider>
  );
}
