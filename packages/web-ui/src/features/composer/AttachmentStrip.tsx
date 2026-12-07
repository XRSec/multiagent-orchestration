/**
 * Purpose: Horizontal 48x48 image attachment thumbnail strip and error notice for ComposerBar and HeroComposer.
 * Context: Renders above composer textarea when attachments or attachment errors are present.
 * Exports/Usage: Export AttachmentStrip and AttachmentStripProps.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../types/index.ts.
 */
import { X } from 'lucide-react';
import { Button } from '../../components/ui/index.ts';
import type { ImageAttachment } from '../../types/index.ts';
import './composer.css';

export interface AttachmentStripProps {
  attachments: readonly ImageAttachment[];
  error?: string | null;
  onRemove: (id: string) => void;
  onDismissError?: () => void;
}

export function AttachmentStrip({ attachments, error, onRemove, onDismissError }: AttachmentStripProps) {
  if (attachments.length === 0 && !error) return null;

  return (
    <div className="mbot-attachment-area">
      {attachments.length > 0 ? (
        <div className="mbot-attachment-strip" role="list" aria-label="待发送图片附件">
          {attachments.map((item) => (
            <div key={item.id} className="mbot-attachment-thumb" role="listitem">
              <img
                src={`data:${item.mimeType};base64,${item.dataBase64}`}
                alt={item.name ?? '粘贴的图片'}
                className="mbot-attachment-thumb__img"
              />
              <button
                type="button"
                className="mbot-attachment-thumb__remove"
                aria-label={item.name ? `移除图片 ${item.name}` : '移除图片'}
                onClick={() => onRemove(item.id)}
              >
                <X size={10} aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      ) : null}
      {error ? (
        <div className="mbot-composer-error" role="alert">
          <span>{error}</span>
          {onDismissError ? (
            <Button variant="ghost" size="xs" iconOnly aria-label="关闭附件错误提示" onClick={onDismissError}>
              <X size={12} />
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
