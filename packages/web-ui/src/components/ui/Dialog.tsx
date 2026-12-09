/**
 * Purpose: Accessible modal Dialog primitive following Cindy modal-scrim and non-scrim-dismissal rules.
 * Context: Used for confirmation prompts and structured creation forms without accidental outside-click dismissal.
 * Exports/Usage: Import Dialog and DialogProps from './Dialog.tsx' or './index.ts'.
 * Prerequisites: React 19 and src/styles/global.css modal classes.
 */
import { useEffect, useId, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  maxWidth?: 'sm' | 'md' | 'lg' | 'xl';
  closeOnEsc?: boolean;
}

function useDialogEscapeClose(open: boolean, closeOnEsc: boolean, onClose: () => void): void {
  useEffect(() => {
    if (!open || !closeOnEsc) return;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, closeOnEsc, onClose]);
}

export function Dialog({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  maxWidth = 'md',
  closeOnEsc = true,
}: DialogProps) {
  const titleId = useId();
  const descId = useId();
  useDialogEscapeClose(open, closeOnEsc, onClose);
  if (!open) return null;

  const panelClass = ['mbot-modal-panel', maxWidth !== 'md' ? `mbot-modal-panel--${maxWidth}` : '']
    .filter(Boolean)
    .join(' ');

  const node = (
    <div className="mbot-modal-scrim" role="presentation">
      <div
        className={panelClass}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descId : undefined}
      >
        <div className="mbot-modal-header">
          <h2 id={titleId} className="mbot-modal-title">{title}</h2>
          {description ? <p id={descId} className="mbot-modal-desc">{description}</p> : null}
        </div>
        <div className="mbot-modal-body">{children}</div>
        {footer ? <div className="mbot-modal-footer">{footer}</div> : null}
      </div>
    </div>
  );

  return typeof document !== 'undefined' && document.body ? createPortal(node, document.body) : node;
}
