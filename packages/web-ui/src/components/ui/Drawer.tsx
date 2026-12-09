/**
 * Purpose: Edge-anchored Drawer primitive for topic threads and inspector panels.
 * Context: Shares Cindy modal scrim with tap-outside and Escape dismissal enabled for side drawers.
 * Exports/Usage: Import Drawer and DrawerProps from './Drawer.tsx' or './index.ts'.
 * Prerequisites: React 19, lucide-react, and Button from './Button.tsx'.
 */
import { useEffect, useId, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { Button } from './Button.tsx';

export interface DrawerProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  subtitle?: ReactNode;
  side?: 'left' | 'right';
  width?: number;
  children: ReactNode;
  footer?: ReactNode;
}

function useDrawerEscapeClose(open: boolean, onClose: () => void): void {
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);
}

export function Drawer({
  open,
  onClose,
  title,
  subtitle,
  side = 'right',
  width = 380,
  children,
  footer,
}: DrawerProps) {
  const titleId = useId();
  useDrawerEscapeClose(open, onClose);
  if (!open) return null;

  const justifyContent = side === 'right' ? 'flex-end' : 'flex-start';
  const panelClass = ['mbot-drawer-panel', side === 'left' ? 'mbot-drawer-panel--left' : ''].filter(Boolean).join(' ');

  const node = (
    <div
      className="mbot-drawer-scrim"
      style={{ justifyContent }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <aside className={panelClass} style={{ width }} role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="mbot-drawer-header">
          <div>
            <h2 id={titleId} style={{ fontSize: 15, fontWeight: 500 }}>{title}</h2>
            {subtitle ? <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{subtitle}</div> : null}
          </div>
          <Button variant="ghost" size="sm" iconOnly aria-label="Close drawer" onClick={onClose}><X size={15} /></Button>
        </div>
        <div className="mbot-drawer-body">{children}</div>
        {footer ? <div className="mbot-modal-footer">{footer}</div> : null}
      </aside>
    </div>
  );

  return typeof document !== 'undefined' && document.body ? createPortal(node, document.body) : node;
}
