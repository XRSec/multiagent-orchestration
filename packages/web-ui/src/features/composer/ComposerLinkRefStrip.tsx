/**
 * Purpose: Preview strip above ComposerBar textarea for pasted MBot internal workbench deep links (?conv=...).
 * Context: Shows resolved conversation title, kind pill, click-to-jump navigation, and × button to remove the URL from draft.
 * Exports/Usage: Export ComposerLinkRefStrip and ComposerLinkRefStripProps from './ComposerLinkRefStrip.tsx'.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ../../utils/workbenchLinkChip.ts, ../chat/WorkbenchLinkChip.tsx.
 */
import { useMemo, type MouseEvent } from 'react';
import { X } from 'lucide-react';
import { useDaemonStore } from '../../store/daemonStore.ts';
import {
  extractInternalWorkbenchLinks,
  type ParsedInternalWorkbenchLink,
} from '../../utils/workbenchLinkChip.ts';
import {
  WorkbenchLinkChip,
  resolveWorkbenchLinkDisplayTitle,
} from '../chat/WorkbenchLinkChip.tsx';
import '../chat/workbenchLinkChip.css';

export interface ComposerLinkRefStripProps {
  readonly draft: string;
  readonly onRemoveLink: (href: string) => void;
}

function ComposerLinkRefItem({
  link,
  onRemove,
}: {
  readonly link: ParsedInternalWorkbenchLink;
  readonly onRemove: (href: string) => void;
}) {
  const conversationTitle = useDaemonStore(
    (s) => s.conversations.find((c) => c.id === link.convId)?.title,
  );
  const displayTitle = resolveWorkbenchLinkDisplayTitle(link.convId, conversationTitle);

  const handleRemove = (event: MouseEvent<HTMLButtonElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    onRemove(link.href);
  };

  return (
    <div className="mbot-composer-link-item" role="listitem">
      <WorkbenchLinkChip link={link} className="mbot-workbench-link-chip--composer" />
      <button
        type="button"
        className="mbot-composer-link-item__remove"
        aria-label={`移除引用 ${displayTitle}`}
        title="从草稿中移除此链接"
        data-testid="composer-link-ref-remove"
        onClick={handleRemove}
      >
        <X size={11} aria-hidden="true" />
      </button>
    </div>
  );
}

export function ComposerLinkRefStrip({ draft, onRemoveLink }: ComposerLinkRefStripProps) {
  const links = useMemo(() => extractInternalWorkbenchLinks(draft), [draft]);
  if (links.length === 0) return null;

  return (
    <div
      className="mbot-composer-link-strip"
      role="list"
      aria-label="引用的工作台链接"
      data-testid="composer-link-ref-strip"
    >
      {links.map((link) => (
        <ComposerLinkRefItem key={link.href} link={link} onRemove={onRemoveLink} />
      ))}
    </div>
  );
}
