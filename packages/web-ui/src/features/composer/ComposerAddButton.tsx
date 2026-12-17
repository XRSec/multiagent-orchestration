/**
 * Purpose: Cindy-style leftmost "+" circular trigger and floating action popover for ComposerBar and HeroComposer.
 * Context: Supports controlled (HeroComposer activePopover) and uncontrolled (ComposerBar) modes while keeping file input mounted.
 * Exports/Usage: Export ComposerAddButton, ComposerAddButtonProps, and ComposerAddMenuAction.
 * Prerequisites: React 19, lucide-react, ./useImageAttachments.ts, ./composerAddButton.css.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { AtSign, Camera, ImagePlus, Maximize2, Plus, type LucideIcon } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import { MAX_IMAGE_ATTACHMENTS } from './useImageAttachments.ts';
import './composerAddButton.css';

export interface ComposerAddMenuAction {
  id: string;
  label: string;
  subtitle?: string;
  badge?: string;
  icon: LucideIcon;
  disabled?: boolean;
  onSelect: () => void;
}

export interface ComposerAddButtonProps {
  size?: 'sm' | 'md';
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  attachmentCount: number;
  maxAttachments?: number;
  showCameraCapture?: boolean;
  preserveOriginalImage?: boolean;
  onTogglePreserveOriginalImage?: (next: boolean) => void;
  onFileInput: (event: ChangeEvent<HTMLInputElement>) => void;
  onInsertMention?: () => void;
  extraActions?: readonly ComposerAddMenuAction[];
  disabled?: boolean;
}

function AddMenuRow({ action, onClose }: { action: ComposerAddMenuAction; onClose: () => void }) {
  const Icon = action.icon;
  return (
    <button
      type="button"
      role="menuitem"
      className="mbot-composer-add-row"
      disabled={action.disabled}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        if (action.disabled) return;
        onClose();
        action.onSelect();
      }}
    >
      <span className="mbot-composer-add-row__icon" aria-hidden="true">
        <Icon size={14} />
      </span>
      <span className="mbot-composer-add-row__body">
        <span className="mbot-composer-add-row__title">{action.label}</span>
        {action.subtitle ? <span className="mbot-composer-add-row__sub">{action.subtitle}</span> : null}
      </span>
      {action.badge ? <span className="mbot-composer-add-row__badge">{action.badge}</span> : null}
    </button>
  );
}

function useAddPopoverState(open: boolean | undefined, onOpenChange: ((open: boolean) => void) | undefined) {
  const [internalOpen, setInternalOpen] = useState(false);
  const slotRef = useRef<HTMLDivElement | null>(null);
  const isControlled = open !== undefined;
  const isOpen = isControlled ? open : internalOpen;

  const setOpen = useCallback(
    (next: boolean) => {
      if (!isControlled) setInternalOpen(next);
      onOpenChange?.(next);
    },
    [isControlled, onOpenChange],
  );

  useEffect(() => {
    if (!isOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (slotRef.current && target && !slotRef.current.contains(target)) setOpen(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [isOpen, setOpen]);

  return { slotRef, isOpen, setOpen };
}

function buildComposerAddActions(params: {
  attachmentCount: number;
  maxAttachments: number;
  showCameraCapture: boolean;
  preserveOriginalImage: boolean;
  onTriggerFilePicker: () => void;
  onTriggerCameraCapture: () => void;
  onTogglePreserveOriginalImage?: (next: boolean) => void;
  onInsertMention?: () => void;
  extraActions?: readonly ComposerAddMenuAction[];
}): ComposerAddMenuAction[] {
  const { attachmentCount, maxAttachments, showCameraCapture, preserveOriginalImage, onTriggerFilePicker, onTriggerCameraCapture, onTogglePreserveOriginalImage, onInsertMention, extraActions } = params;
  const full = attachmentCount >= maxAttachments;
  const items: ComposerAddMenuAction[] = [{
    id: 'attach-image', label: i18n.t('composer:addMenu.attachImage'), subtitle: i18n.t('composer:addMenu.attachImageSub'),
    badge: attachmentCount > 0 ? `${attachmentCount}/${maxAttachments}` : undefined, icon: ImagePlus, disabled: full, onSelect: onTriggerFilePicker,
  }];
  if (showCameraCapture) {
    items.push({ id: 'camera-capture', label: i18n.t('composer:addMenu.cameraCapture'), subtitle: i18n.t('composer:addMenu.cameraCaptureSub'), icon: Camera, disabled: full, onSelect: onTriggerCameraCapture });
  }
  if (onInsertMention) {
    items.push({ id: 'insert-mention', label: i18n.t('composer:addMenu.insertMention'), subtitle: i18n.t('composer:addMenu.insertMentionSub'), icon: AtSign, onSelect: onInsertMention });
  }
  if (onTogglePreserveOriginalImage) {
    items.push({
      id: 'preserve-original-image', label: i18n.t('composer:addMenu.preserveOriginal'),
      subtitle: preserveOriginalImage ? i18n.t('composer:addMenu.preserveOriginalOnSub') : i18n.t('composer:addMenu.preserveOriginalOffSub'),
      badge: preserveOriginalImage ? i18n.t('composer:addMenu.badgeOn') : i18n.t('composer:addMenu.badgeOff'), icon: Maximize2, onSelect: () => onTogglePreserveOriginalImage(!preserveOriginalImage),
    });
  }
  if (extraActions) items.push(...extraActions);
  return items;
}

export function ComposerAddButton({
  size = 'sm', open, onOpenChange, attachmentCount, maxAttachments = MAX_IMAGE_ATTACHMENTS,
  showCameraCapture = true, preserveOriginalImage = false, onTogglePreserveOriginalImage,
  onFileInput, onInsertMention, extraActions, disabled = false,
}: ComposerAddButtonProps) {
  const { t } = useTranslation('composer');
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const { slotRef, isOpen, setOpen } = useAddPopoverState(open, onOpenChange);
  const actions = useMemo(
    () => buildComposerAddActions({
      attachmentCount, maxAttachments, showCameraCapture, preserveOriginalImage,
      onTriggerFilePicker: () => fileInputRef.current?.click(),
      onTriggerCameraCapture: () => cameraInputRef.current?.click(),
      onTogglePreserveOriginalImage, onInsertMention, extraActions,
    }),
    [attachmentCount, maxAttachments, showCameraCapture, preserveOriginalImage, onTogglePreserveOriginalImage, onInsertMention, extraActions, t],
  );
  const btnClass = ['mbot-composer-add-btn', size === 'md' ? 'mbot-composer-add-btn--md' : 'mbot-composer-add-btn--sm', isOpen ? 'mbot-composer-add-btn--open' : ''].filter(Boolean).join(' ');

  return (
    <div ref={slotRef} className="mbot-composer-add-slot">
      <input ref={fileInputRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple className="mbot-composer-file-input" onChange={onFileInput} />
      {showCameraCapture ? (
        <input ref={cameraInputRef} type="file" accept="image/*" capture="environment" className="mbot-composer-file-input" data-testid="composer-camera-input" onChange={onFileInput} />
      ) : null}
      <button type="button" disabled={disabled} className={btnClass} aria-expanded={isOpen} aria-haspopup="menu" aria-label={t('addMenu.triggerAria')} title={t('addMenu.triggerTitle')} onMouseDown={(e) => e.preventDefault()} onClick={() => setOpen(!isOpen)}>
        <Plus size={size === 'md' ? 15 : 14} strokeWidth={2} aria-hidden="true" />
      </button>
      {isOpen ? (
        <div className="mbot-composer-add-menu" role="menu" aria-label={t('addMenu.menuAria')}>
          {actions.map((action) => <AddMenuRow key={action.id} action={action} onClose={() => setOpen(false)} />)}
        </div>
      ) : null}
    </div>
  );
}
