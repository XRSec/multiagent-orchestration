/**
 * Purpose: Cindy elevated HeroComposer card with left Workspace/Permission pills and right-docked UnifiedModelSelector (with partner picker) + Send button.
 * Context: Primary input surface on NewCollaborationHome; Enter immediately executes createAndSend with model-synced harness and runtime overrides.
 * Exports/Usage: Export HeroComposer and HeroComposerProps.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../composer/*, ../model-selector/*, ./HeroToolbarPopovers.tsx.
 */
import { useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, FolderOpen, Ghost, X } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import { Button } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import { AttachmentStrip, ComposerAddButton, ComposerLinkRefStrip, ComposerRichEditor, ComposerSendButton, MentionPicker, SlashCommandPalette } from '../composer/index.ts';
import { isMobileTouchComposerRuntime, resolveComposerEnterKeyHint } from '../composer/mobileEnterPolicy.ts';
import { PERMISSION_MODE_ICONS, PERMISSION_MODE_META, UnifiedModelSelector } from '../model-selector/index.ts';
import {
  PermissionModePopover,
  useDismissiblePopover,
} from './HeroToolbarPopovers.tsx';
import { HeroDeviceSelector } from './HeroDeviceSelector.tsx';
import type { useHeroComposerState } from './useHeroComposerState.ts';
import './home.css';

export interface HeroComposerProps {
  controller: ReturnType<typeof useHeroComposerState>;
}

function HeroActivePopoverLayer({ controller }: { controller: ReturnType<typeof useHeroComposerState> }) {
  const { selection, activePopover, closePopover } = controller;
  if (activePopover === 'permission') {
    return (
      <PermissionModePopover
        value={selection.permissionMode}
        onSelect={(m) => { selection.setPermissionMode(m); closePopover(); }}
      />
    );
  }
  return null;
}

function HeroAddActionButton({ controller }: { controller: ReturnType<typeof useHeroComposerState> }) {
  const { t } = useTranslation('home');
  const { workspace, activePopover, togglePopover, closePopover } = controller;
  return (
    <ComposerAddButton
      size="md"
      open={activePopover === 'add'}
      onOpenChange={(nextOpen) => {
        if (nextOpen) {
          if (activePopover !== 'add') togglePopover('add');
        } else if (activePopover === 'add') {
          closePopover();
        }
      }}
      attachmentCount={controller.imageAttachments.attachments.length}
      onFileInput={controller.imageAttachments.handleFileInput}
      onInsertMention={controller.insertMentionTrigger}
      extraActions={[
        {
          id: 'workspace',
          label: t('composer.switchWorkspace'),
          subtitle: t('composer.currentWorkspace', { name: workspace.cwdBasename }),
          icon: FolderOpen,
          onSelect: () => togglePopover('workspace'),
        },
      ]}
    />
  );
}

function HeroToolbarLeftPills({ controller }: { controller: ReturnType<typeof useHeroComposerState> }) {
  const { t } = useTranslation('home');
  const { selection, activePopover, togglePopover, ephemeral, toggleEphemeral } = controller;
  const PermIcon = PERMISSION_MODE_ICONS[selection.permissionMode];
  const permMeta = PERMISSION_MODE_META[selection.permissionMode];
  const permBtnClass = `mbot-hero-pill mbot-hero-pill--perm${activePopover === 'permission' ? ' mbot-hero-pill--open' : ''}${selection.permissionMode === 'bypass' ? ' mbot-hero-pill--bypass' : ''}`;
  const ephemeralActive = Boolean(ephemeral);
  const ephemeralBtnClass = `mbot-hero-pill mbot-hero-pill--ephemeral${ephemeralActive ? ' mbot-hero-pill--active' : ''}`;

  return (
    <div className="mbot-hero-toolbar__left">
      <HeroAddActionButton controller={controller} />
      <button
        type="button"
        className={permBtnClass}
        aria-expanded={activePopover === 'permission'}
        aria-label={t('composer.switchPermissionAria', { label: permMeta.label })}
        title={permMeta.label}
        onClick={() => togglePopover('permission')}
      >
        <PermIcon size={13} aria-hidden="true" />
        <span className="mbot-hero-pill__label">{permMeta.short}</span>
        <ChevronDown size={11} className="mbot-hero-pill__caret" aria-hidden="true" />
      </button>
      <button
        type="button"
        className={ephemeralBtnClass}
        aria-pressed={ephemeralActive}
        aria-label={t(ephemeralActive ? 'composer.ephemeralAriaActive' : 'composer.ephemeralAriaInactive')}
        title={t('composer.ephemeralTitle')}
        data-testid="hero-ephemeral-toggle"
        onClick={toggleEphemeral}
      >
        <Ghost size={13} aria-hidden="true" />
        <span className="mbot-hero-pill__label">{t('composer.ephemeralLabel')}</span>
      </button>
      <HeroDeviceSelector />
    </div>
  );
}

function buildHeroPartnerPicker(selection: ReturnType<typeof useHeroComposerState>['selection']) {
  return {
    partners: selection.selectablePartners.map((p) => ({
      id: p.partnerId,
      name: p.name,
      isDefault: p.partnerId === 'default' || Boolean(p.useDefaultAgent),
    })),
    selectedId: selection.selectedIds[0] ?? 'default',
    onSelectPartner: selection.selectSolo,
    mode: selection.mode,
    selectedIds: selection.selectedIds,
    onModeChange: selection.setMode,
    onTogglePartner: selection.toggleGroupMember,
    replyMode: selection.replyMode,
    onReplyModeChange: selection.setReplyMode,
  };
}

function HeroToolbarRightActions({ controller }: { controller: ReturnType<typeof useHeroComposerState> }) {
  const { t } = useTranslation('home');
  const { selection, closePopover } = controller;
  const partnerPicker = useMemo(() => buildHeroPartnerPicker(selection), [
    selection.selectablePartners,
    selection.selectedIds,
    selection.selectSolo,
    selection.mode,
    selection.setMode,
    selection.toggleGroupMember,
    selection.replyMode,
    selection.setReplyMode,
  ]);

  return (
    <div className="mbot-hero-toolbar__right">
      <UnifiedModelSelector
        compact
        placement="top"
        align="right"
        engine={selection.activeEngine}
        engineFilter="all"
        modelId={selection.modelOverride}
        effortLevel={selection.effortLevel}
        ultracode={selection.ultracode}
        fastMode={selection.fastMode}
        partnerPicker={partnerPicker}
        onChange={(next) => { closePopover(); selection.applyModelPatch(next); }}
      />
      <ComposerSendButton
        canSend={controller.canSend}
        sending={controller.submitting}
        sendLabel={t('composer.sendLabel')}
        onSend={() => void controller.handleSubmit()}
      />
    </div>
  );
}

function HeroToolbar({ controller }: { controller: ReturnType<typeof useHeroComposerState> }) {
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const toolbarPopover = controller.activePopover === 'permission' || controller.activePopover === 'add'
    ? controller.activePopover
    : null;
  useDismissiblePopover(toolbarPopover, toolbarRef, controller.closePopover);

  return (
    <div ref={toolbarRef} className="mbot-hero-toolbar">
      <HeroActivePopoverLayer controller={controller} />
      <HeroToolbarLeftPills controller={controller} />
      <HeroToolbarRightActions controller={controller} />
    </div>
  );
}

function resolveHeroPlaceholder(
  selection: ReturnType<typeof useHeroComposerState>['selection'],
  isMobileTouch: boolean,
): string {
  const isGroup = selection.mode === 'group' || selection.selectedIds.length >= 2;
  if (isMobileTouch) {
    return i18n.t(isGroup ? 'home:composer.placeholderGroupMobile' : 'home:composer.placeholderDmMobile');
  }
  return i18n.t(isGroup ? 'home:composer.placeholderGroupDesktop' : 'home:composer.placeholderDmDesktop');
}

function HeroComposerPickers({ controller }: { controller: ReturnType<typeof useHeroComposerState> }) {
  return (
    <>
      {controller.mentionPicker.pickerOpen ? (
        <MentionPicker
          candidates={controller.mentionPicker.filteredCandidates}
          activeIndex={controller.mentionPicker.activeIndex}
          onSelect={controller.mentionPicker.selectCandidate}
          onHoverIndex={controller.mentionPicker.setActiveIndex}
          onDismiss={controller.mentionPicker.dismiss}
        />
      ) : null}
      {controller.skillPalette.paletteOpen ? (
        <SlashCommandPalette
          commands={[]}
          skills={controller.skillPalette.filteredSkills}
          activeIndex={controller.skillPalette.activeIndex}
          onSelectSkill={controller.skillPalette.selectSkill}
          onHoverIndex={controller.skillPalette.setActiveIndex}
          onDismiss={controller.skillPalette.dismissPalette}
        />
      ) : null}
    </>
  );
}

export function HeroComposer({ controller }: HeroComposerProps) {
  const { t } = useTranslation('home');
  const isMobileTouch = isMobileTouchComposerRuntime();
  const placeholder = resolveHeroPlaceholder(controller.selection, isMobileTouch);
  const conversations = useDaemonStore((s) => s.conversations);

  return (
    <div className="mbot-hero-composer-wrap">
      <HeroComposerPickers controller={controller} />
      <div className="mbot-hero-box" data-testid="hero-composer" onDragOver={controller.imageAttachments.handleDragOver} onDrop={controller.imageAttachments.handleDrop}>
        <AttachmentStrip attachments={controller.imageAttachments.attachments} error={controller.imageAttachments.error} onRemove={controller.imageAttachments.removeAttachment} onDismissError={controller.imageAttachments.clearError} />
        <ComposerLinkRefStrip />
        <ComposerRichEditor
          ref={controller.textareaRef}
          className="mbot-composer-rich-editor mbot-hero-textarea"
          value={controller.draft}
          placeholder={placeholder}
          disabled={controller.provisioningWorktree}
          enterKeyHint={resolveComposerEnterKeyHint(isMobileTouch)}
          ariaLabel={t('composer.inputAriaLabel')}
          skills={controller.availableSkills}
          mentionCandidates={controller.mentionCandidates}
          conversations={conversations}
          onChange={controller.updateDraft}
          onCursorChange={controller.setCursorPos}
          onKeyDown={controller.handleKeyDown}
          onPaste={controller.imageAttachments.handlePaste}
          onCompositionStart={controller.handleCompositionStart}
          onCompositionEnd={controller.handleCompositionEnd}
        />
        {controller.provisioningWorktree ? (
          <div className="mbot-hero-provisioning" role="status" aria-live="polite" data-testid="hero-worktree-provisioning">
            <span className="mbot-spinner" aria-hidden="true" />
            <span>{t('composer.provisioningWorktree')}</span>
          </div>
        ) : null}
        {controller.submitError ? (
          <div className="mbot-composer-error" role="alert">
            <span>{controller.submitError}</span>
            <Button variant="ghost" size="xs" iconOnly aria-label={t('composer.dismissErrorAria')} onClick={controller.dismissError}><X size={12} /></Button>
          </div>
        ) : null}
        <HeroToolbar controller={controller} />
      </div>
    </div>
  );
}
