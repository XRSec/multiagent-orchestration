/**
 * Purpose: Horizontal 48x48 image attachment thumbnail strip and error notice for ComposerBar and HeroComposer.
 * Context: Renders above composer textarea when attachments or attachment errors are present.
 * Exports/Usage: Export AttachmentStrip and AttachmentStripProps.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../types/index.ts.
 */
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import { Button } from '../../components/ui/index.ts';
import '../../i18n/index.ts';
import type { ImageAttachment } from '../../types/index.ts';
import './composer.css';

export interface AttachmentStripProps {
  attachments: readonly ImageAttachment[];
  error?: string | null;
  preserveOriginalImage?: boolean;
  onTogglePreserveOriginalImage?: (next: boolean) => void;
  onRemove: (id: string) => void;
  onDismissError?: () => void;
}

function PreserveOriginalPill({ active, onToggle }: { active: boolean; onToggle: (next: boolean) => void }) {
  const { t } = useTranslation('composer');
  return (
    <button
      type="button"
      role="switch"
      aria-checked={active}
      aria-label={active ? t('attachments.preserveOriginalOnAria') : t('attachments.preserveOriginalOffAria')}
      data-testid="attachment-preserve-original-pill"
      onClick={() => onToggle(!active)}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: '4px',
        height: '24px',
        padding: '0 8px',
        borderRadius: 'var(--radius-full)',
        border: active ? '1px solid var(--focus-ring)' : '1px solid var(--border-subtle)',
        backgroundColor: active ? 'var(--bg-elevated)' : 'var(--bg-chip)',
        color: active ? 'var(--focus-ring)' : 'var(--text-secondary)',
        fontSize: '11.5px',
        fontWeight: 'var(--weight-medium)',
        cursor: 'pointer',
        flexShrink: 0,
      }}
    >
      <span>{t('attachments.preserveOriginalShort')}</span>
    </button>
  );
}

export function AttachmentStrip({
  attachments,
  error,
  preserveOriginalImage = false,
  onTogglePreserveOriginalImage,
  onRemove,
  onDismissError,
}: AttachmentStripProps) {
  const { t } = useTranslation('composer');
  if (attachments.length === 0 && !error) return null;

  return (
    <div className="mbot-attachment-area">
      {attachments.length > 0 ? (
        <div className="mbot-attachment-strip" role="list" aria-label={t('attachments.listAria')}>
          {attachments.map((item) => (
            <div key={item.id} className="mbot-attachment-thumb" role="listitem">
              <img src={`data:${item.mimeType};base64,${item.dataBase64}`} alt={item.name ?? t('attachments.pastedImageAlt')} className="mbot-attachment-thumb__img" />
              <button
                type="button"
                className="mbot-attachment-thumb__remove"
                aria-label={item.name ? t('attachments.removeNamedAria', { name: item.name }) : t('attachments.removeAria')}
                onClick={() => onRemove(item.id)}
              >
                <X size={10} aria-hidden="true" />
              </button>
            </div>
          ))}
          {onTogglePreserveOriginalImage ? <PreserveOriginalPill active={preserveOriginalImage} onToggle={onTogglePreserveOriginalImage} /> : null}
        </div>
      ) : null}
      {error ? (
        <div className="mbot-composer-error" role="alert">
          <span>{error}</span>
          {onDismissError ? (
            <Button variant="ghost" size="xs" iconOnly aria-label={t('attachments.dismissErrorAria')} onClick={onDismissError}>
              <X size={12} />
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
