/**
 * Purpose: Main conversation timeline pane with 46px ConversationHeaderBar, empty state, inline cards slot, outline rail, and F6 cycling.
 * Context: Primary chat viewport in the MBot workbench shell; remains tolerant when conversationId is null.
 * Exports/Usage: Import ChatTimelinePane and ChatTimelinePaneProps from './ChatTimelinePane.tsx'.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ./ConversationHeaderBar.tsx, ./ScopeMessageStream.tsx.
 */
import { useEffect, type ReactNode } from 'react';
import { MessageSquare } from 'lucide-react';
import { useDaemonStore } from '../../store/daemonStore.ts';
import { MissingWorktreeRestoreBanner } from '../projects/MissingWorktreeRestoreBanner.tsx';
import { ChatOutlineRail } from './ChatOutlineRail.tsx';
import { ConversationHeaderBar } from './ConversationHeaderBar.tsx';
import { installLandmarkFocusCycle } from './landmarkFocusCycle.ts';
import { ScopeMessageStream } from './ScopeMessageStream.tsx';
import { WorkflowProgressStrip } from './WorkflowProgressStrip.tsx';
import './chat.css';

export interface ChatTimelinePaneProps {
  conversationId?: string | null;
  renderExtraCards?: (conversationId: string) => ReactNode;
  overrideBody?: ReactNode;
  className?: string;
}

export function ChatTimelinePane({
  conversationId, renderExtraCards, overrideBody, className = '',
}: ChatTimelinePaneProps) {
  const activeConversationId = useDaemonStore((s) => s.activeConversationId);
  const conversations = useDaemonStore((s) => s.conversations);
  useEffect(() => installLandmarkFocusCycle(), []);

  const resolvedConvId = conversationId !== undefined ? conversationId : activeConversationId;
  const conversation = resolvedConvId ? conversations.find((c) => c.id === resolvedConvId) ?? null : null;
  const paneClasses = ['mbot-chat-pane', className].filter(Boolean).join(' ');

  if (!resolvedConvId || !conversation) {
    return (
      <section className={paneClasses} aria-label="对话时间线">
        <div className="mbot-chat-pane__empty">
          <MessageSquare size={26} aria-hidden="true" style={{ color: 'var(--text-tertiary)' }} />
          <div className="mbot-chat-pane__empty-title">选择一个对话或发起新协作</div>
          <div className="mbot-chat-pane__empty-desc">
            从左侧栏选择现有私聊或群聊，即可实时查看伙伴的思考过程、工具轨迹与权限审批。
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className={paneClasses} aria-label={`对话: ${conversation.title}`}>
      <ConversationHeaderBar conversation={conversation} />
      <WorkflowProgressStrip conversationId={conversation.id} />
      <MissingWorktreeRestoreBanner conversation={conversation} />
      {overrideBody ? overrideBody : (
        <div className="mbot-chat-outline-host">
          {renderExtraCards ? <div className="mbot-chat-pane__extra">{renderExtraCards(conversation.id)}</div> : null}
          <ScopeMessageStream key={conversation.id} conversationId={conversation.id} threadId={null} />
          <ChatOutlineRail conversationId={conversation.id} threadId={null} />
        </div>
      )}
    </section>
  );
}
