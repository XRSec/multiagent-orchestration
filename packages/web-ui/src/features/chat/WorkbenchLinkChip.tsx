/**
 * Purpose: Cindy-style inline reference chip for internal MBot deep links (?conv=...) with in-app navigation.
 * Context: Rendered inside MarkdownContent for pasted/shared conversation, message, process, and subagent URLs.
 * Exports/Usage: Export WorkbenchLinkChip, WorkbenchLinkChipProps, resolveWorkbenchLinkDisplayTitle, openInternalWorkbenchLink, cancelPendingWorkbenchNavigation, and OpenWorkbenchLinkOptions.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ../../utils/workbenchLinkChip.ts, ../../utils/workbenchNavigationReadiness.ts, ./workbenchLinkChip.css.
 */
import type { MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Bot, CornerDownRight, MessagesSquare, Sparkles, Terminal } from 'lucide-react';
import { useDaemonStore } from '../../store/daemonStore.ts';
import {
  parseInternalWorkbenchLink,
  type ParsedInternalWorkbenchLink,
  type WorkbenchLinkKindLabel,
} from '../../utils/workbenchLinkChip.ts';
import {
  cancelPendingWorkbenchNavigation,
  openInternalWorkbenchLink,
  type OpenWorkbenchLinkOptions,
} from '../../utils/workbenchNavigationReadiness.ts';
import './workbenchLinkChip.css';

export { cancelPendingWorkbenchNavigation, openInternalWorkbenchLink, type OpenWorkbenchLinkOptions };

export interface WorkbenchLinkChipProps {
  readonly link: ParsedInternalWorkbenchLink;
  readonly explicitLabel?: string;
  readonly className?: string;
}

export function resolveWorkbenchLinkDisplayTitle(
  convId: string,
  conversationTitle: string | undefined,
  explicitLabel?: string,
): string {
  const cleanExplicit = explicitLabel?.trim();
  if (cleanExplicit && !parseInternalWorkbenchLink(cleanExplicit)) {
    return cleanExplicit;
  }
  const cleanTitle = conversationTitle?.trim();
  return cleanTitle || convId.slice(0, 12);
}

function renderKindIcon(kindLabel: WorkbenchLinkKindLabel) {
  switch (kindLabel) {
    case '伴生理解': // i18n-ignore
      return <Sparkles size={12} aria-hidden="true" />;
    case '子代理': // i18n-ignore
      return <Bot size={12} aria-hidden="true" />;
    case '过程': // i18n-ignore
      return <Terminal size={12} aria-hidden="true" />;
    case '消息': // i18n-ignore
      return <MessagesSquare size={12} aria-hidden="true" />;
    case '会话': // i18n-ignore
      return <CornerDownRight size={12} aria-hidden="true" />;
  }
}

function resolveKindTranslationKey(kindLabel: WorkbenchLinkKindLabel) {
  switch (kindLabel) {
    case '伴生理解': return 'workbenchLink.kindCompanion' as const; // i18n-ignore
    case '子代理': return 'workbenchLink.kindSubagent' as const; // i18n-ignore
    case '过程': return 'workbenchLink.kindProcess' as const; // i18n-ignore
    case '消息': return 'workbenchLink.kindMessage' as const; // i18n-ignore
    case '会话': return 'workbenchLink.kindSession' as const; // i18n-ignore
  }
}

export function WorkbenchLinkChip({ link, explicitLabel, className }: WorkbenchLinkChipProps) {
  const { t } = useTranslation('chat');
  const conversationTitle = useDaemonStore(
    (s) => s.conversations.find((c) => c.id === link.convId)?.title,
  );
  const displayTitle = resolveWorkbenchLinkDisplayTitle(link.convId, conversationTitle, explicitLabel);
  const kindText = t(resolveKindTranslationKey(link.kindLabel));
  const chipClass = className ? `mbot-workbench-link-chip ${className}` : 'mbot-workbench-link-chip';

  const handleClick = (event: MouseEvent<HTMLButtonElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    openInternalWorkbenchLink(link);
  };

  return (
    <button
      type="button"
      className={chipClass}
      data-workbench-link-chip=""
      data-workbench-link-kind={link.kindLabel}
      title={link.href}
      aria-label={`${displayTitle} · ${kindText}`}
      onClick={handleClick}
    >
      <span className="mbot-workbench-link-chip__icon">{renderKindIcon(link.kindLabel)}</span>
      <span className="mbot-workbench-link-chip__label">{displayTitle}</span>
      <span className="mbot-workbench-link-chip__kind">{kindText}</span>
    </button>
  );
}
