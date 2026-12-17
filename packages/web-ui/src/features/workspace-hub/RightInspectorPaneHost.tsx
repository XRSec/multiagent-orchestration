/**
 * Purpose: Push-layout host rendering docked GroupSettingsDrawer or PartnerSettingsDrawer beside ActiveChatCenter.
 * Context: Mounted inside ChatWorkspace (both Home and active conversation); mutually coordinated with WorkspaceHubPane.
 * Exports/Usage: Export RightInspectorPaneHost from './RightInspectorPaneHost.tsx' or './index.ts'.
 * Prerequisites: React 19, ../../store/daemonStore.ts, ../chat/GroupSettingsDrawer.tsx, ../partners/PartnerSettingsDrawer.tsx.
 */
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useDaemonStore } from '../../store/daemonStore.ts';
import type { ConversationRecord } from '../../types/index.ts';
import { GroupSettingsDrawer } from '../chat/GroupSettingsDrawer.tsx';
import { PartnerSettingsDrawer } from '../partners/PartnerSettingsDrawer.tsx';
import {
  closeRightInspector,
  observeActiveConversationForRightInspector,
  useRightInspectorTarget,
  type RightInspectorTarget,
} from './rightInspectorStore.ts';
import './rightInspector.css';

function useRightInspectorEscape(open: boolean): void {
  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      if (document.querySelector('.mbot-modal-scrim, .mbot-file-viewer-scrim, .mbot-settings-overlay')) return;
      event.preventDefault();
      closeRightInspector();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open]);
}

function resolveDockedGroupConv(
  target: RightInspectorTarget,
  conversations: readonly ConversationRecord[],
): ConversationRecord | null {
  if (target?.kind !== 'group-settings') return null;
  const conv = conversations.find((c) => c.id === target.conversationId);
  return conv && conv.kind === 'group' ? conv : null;
}

function RightInspectorBody({
  target,
  groupConv,
}: {
  target: NonNullable<RightInspectorTarget>;
  groupConv: ConversationRecord | null;
}) {
  if (target.kind === 'group-settings') {
    if (!groupConv) return null;
    return <GroupSettingsDrawer open={true} docked={true} conversation={groupConv} onClose={closeRightInspector} />;
  }
  return <PartnerSettingsDrawer docked={true} />;
}

export function RightInspectorPaneHost() {
  const { t } = useTranslation('workspace');
  const target = useRightInspectorTarget();
  const activeConversationId = useDaemonStore((s) => s.activeConversationId);
  const conversations = useDaemonStore((s) => s.conversations);
  useEffect(() => {
    observeActiveConversationForRightInspector(activeConversationId, conversations);
  }, [activeConversationId, conversations]);

  const groupConv = resolveDockedGroupConv(target, conversations);
  const visible = target !== null && (target.kind === 'partner-settings' || groupConv !== null);
  useRightInspectorEscape(visible);

  if (!visible || target === null) return null;
  return (
    <aside
      className="mbot-right-inspector-pane"
      aria-label={target.kind === 'group-settings' ? t('hub.groupSettingsPanelAria') : t('hub.partnerSettingsPanelAria')}
      data-testid="right-inspector-pane-host"
      data-inspector-kind={target.kind}
    >
      <RightInspectorBody target={target} groupConv={groupConv} />
    </aside>
  );
}
