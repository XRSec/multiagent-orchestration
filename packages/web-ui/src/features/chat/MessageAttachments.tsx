/**
 * Purpose: Image attachment parser, thumbnail grid, and lightbox modal for MessageBubble.
 * Context: Extracted from MessageBubble.tsx to keep MessageBubble <= 490 lines and functions <= 50 lines.
 * Exports/Usage: Export extractMessageImageAttachments, MessageAttachmentsGrid, and MessageImageLightbox.
 * Prerequisites: React 19, react-i18next, lucide-react, ../../types/index.ts.
 */
import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import {
  IMAGE_ATTACHMENT_MIME_TYPES,
  type ImageAttachment,
  type ImageAttachmentMimeType,
} from '../../types/index.ts';

function readNonEmptyStr(val: unknown): string | undefined {
  return typeof val === 'string' && val ? val : undefined;
}

function parseOneImageAttachment(item: unknown, idx: number): ImageAttachment | null {
  if (!item || typeof item !== 'object') return null;
  const rec = item as Record<string, unknown>;
  const mime = (readNonEmptyStr(rec.mimeType) ?? '').toLowerCase();
  const dataBase64 = readNonEmptyStr(rec.dataBase64);
  if (!dataBase64 || !(IMAGE_ATTACHMENT_MIME_TYPES as readonly string[]).includes(mime)) return null;
  const id = readNonEmptyStr(rec.id) ?? `att-${idx}`;
  const name = readNonEmptyStr(rec.name);
  return { id, ...(name ? { name } : {}), mimeType: mime as ImageAttachmentMimeType, dataBase64 };
}

export function extractMessageImageAttachments(meta?: Record<string, unknown>): ImageAttachment[] {
  const raw = meta?.attachments;
  if (!Array.isArray(raw)) return [];
  const valid: ImageAttachment[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const parsed = parseOneImageAttachment(raw[i], i);
    if (parsed) valid.push(parsed);
  }
  return valid;
}

export function MessageAttachmentsGrid({
  attachments, onPreview,
}: {
  attachments: readonly ImageAttachment[]; onPreview: (item: ImageAttachment) => void;
}) {
  const { t } = useTranslation('chat');
  return (
    <div className="mbot-msg-attachments">
      {attachments.map((item) => (
        <button
          key={item.id}
          type="button"
          className="mbot-msg-attachment-btn"
          aria-label={item.name ? t('message.viewFullImageNamed', { name: item.name }) : t('message.viewFullImage')}
          onClick={() => onPreview(item)}
        >
          <img
            src={`data:${item.mimeType};base64,${item.dataBase64}`}
            alt={item.name ?? t('message.imageAttachmentAlt')}
            className="mbot-msg-attachment-img"
          />
        </button>
      ))}
    </div>
  );
}

export function MessageImageLightbox({ attachment, onClose }: { attachment: ImageAttachment | null; onClose: () => void }) {
  const { t } = useTranslation('chat');
  useEffect(() => {
    if (!attachment) return;
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [attachment, onClose]);

  if (!attachment) return null;
  const dialog = (
    <div className="mbot-lightbox-backdrop" role="dialog" aria-modal="true" aria-label={t('message.imagePreviewAria')} onClick={onClose}>
      <div className="mbot-lightbox-content" onClick={(e) => e.stopPropagation()}>
        <button type="button" className="mbot-lightbox-close" aria-label={t('message.closeImagePreviewAria')} onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </button>
        <img
          src={`data:${attachment.mimeType};base64,${attachment.dataBase64}`}
          alt={attachment.name ?? t('message.imagePreviewAria')}
          className="mbot-lightbox-img"
        />
      </div>
    </div>
  );
  return typeof document !== 'undefined' ? createPortal(dialog, document.body) : dialog;
}
