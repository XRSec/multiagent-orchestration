/**
 * Purpose: Cindy-style inline reference chip for internal MBot deep links (?conv=...) with in-app navigation.
 * Context: Rendered inside MarkdownContent for pasted/shared conversation, message, process, and subagent URLs.
 * Exports/Usage: Export WorkbenchLinkChip, WorkbenchLinkChipProps, and resolveWorkbenchLinkDisplayTitle.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ../../utils/workbenchLinkChip.ts, ./workbenchLinkChip.css.
 */
import type { MouseEvent } from 'react';
import { Bot, CornerDownRight, MessagesSquare, Sparkles, Terminal } from 'lucide-react';
import { useDaemonStore } from '../../store/daemonStore.ts';
import {
  navigateToWorkbenchLink,
  parseInternalWorkbenchLink,
  type ParsedInternalWorkbenchLink,
  type WorkbenchLinkKindLabel,
} from '../../utils/workbenchLinkChip.ts';
import './workbenchLinkChip.css';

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
    case '伴生理解':
      return <Sparkles size={12} aria-hidden="true" />;
    case '子代理':
      return <Bot size={12} aria-hidden="true" />;
    case '过程':
      return <Terminal size={12} aria-hidden="true" />;
    case '消息':
      return <MessagesSquare size={12} aria-hidden="true" />;
    case '会话':
      return <CornerDownRight size={12} aria-hidden="true" />;
  }
}

export function WorkbenchLinkChip({ link, explicitLabel, className }: WorkbenchLinkChipProps) {
  const conversationTitle = useDaemonStore(
    (s) => s.conversations.find((c) => c.id === link.convId)?.title,
  );
  const displayTitle = resolveWorkbenchLinkDisplayTitle(link.convId, conversationTitle, explicitLabel);
  const chipClass = className ? `mbot-workbench-link-chip ${className}` : 'mbot-workbench-link-chip';

  const handleClick = (event: MouseEvent<HTMLButtonElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    navigateToWorkbenchLink(link);
  };

  return (
    <button
      type="button"
      className={chipClass}
      data-workbench-link-chip=""
      data-workbench-link-kind={link.kindLabel}
      title={link.href}
      aria-label={`${displayTitle} · ${link.kindLabel}`}
      onClick={handleClick}
    >
      <span className="mbot-workbench-link-chip__icon">{renderKindIcon(link.kindLabel)}</span>
      <span className="mbot-workbench-link-chip__label">{displayTitle}</span>
      <span className="mbot-workbench-link-chip__kind">{link.kindLabel}</span>
    </button>
  );
}
