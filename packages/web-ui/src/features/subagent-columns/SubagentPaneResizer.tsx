/**
 * Purpose: Vertical drag resizer handle for cascading subagent columns.
 * Context: Extracted from SubagentColumnPane.tsx to keep every module comfortably <= 500 lines.
 * Exports/Usage: Export SubagentPaneResizer from './SubagentPaneResizer.tsx'.
 * Prerequisites: React 19, react-i18next, ../../store/daemonStore.ts.
 */
import { useState, type MouseEvent as ReactMouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { SUBAGENT_PANE_WIDTH_DEFAULT, daemonStore } from '../../store/daemonStore.ts';

export function SubagentPaneResizer({ currentWidth }: { readonly currentWidth: number }) {
  const { t } = useTranslation('workspace');
  const [dragging, setDragging] = useState(false);

  const handleMouseDown = (event: ReactMouseEvent<HTMLDivElement>): void => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = currentWidth;
    setDragging(true);
    const onMove = (ev: MouseEvent): void => daemonStore.setSubagentPaneWidth(startWidth + (startX - ev.clientX));
    const onUp = (): void => {
      setDragging(false);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t('subagent.resizeAria')}
      onMouseDown={handleMouseDown}
      onDoubleClick={() => daemonStore.setSubagentPaneWidth(SUBAGENT_PANE_WIDTH_DEFAULT)}
      className={`mbot-subagent-pane__resizer${dragging ? ' mbot-subagent-pane__resizer--active' : ''}`}
    />
  );
}
