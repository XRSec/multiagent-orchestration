/**
 * Purpose: Profile ('资料') and Personality ('性格与说话习惯' SOUL.md editor + Markdown preview) sub-pages for Cindy Partner Settings.
 * Context: Rendered inside PartnerSettingsPanel when activePage is 'profile' or 'personality'.
 * Exports/Usage: Export PartnerProfileSubpage and PartnerPersonalitySubpage from './PartnerProfileSubpages.tsx'.
 * Prerequisites: React 19, ../../components/ui/index.ts, ../model-selector/index.ts, ./partnerEditorModel.ts, ./partnerSoulMarkdown.ts.
 */
import { useState, type ReactNode } from 'react';
import {
  Badge,
  Button,
  Input,
  SegmentedControl,
  Switch,
  Textarea,
  type SegmentedOption,
} from '../../components/ui/index.ts';
import type { PermissionMode } from '../../types/index.ts';
import { AvatarPickerDialog, EntityAvatar } from '../avatar/index.ts';
import { PERMISSION_MODE_META } from '../model-selector/index.ts';
import { countSoulMetrics, isDefaultPartnerId, type PartnerEditorDraft } from './partnerEditorModel.ts';
import { parseSoulMarkdown, tokenizeSoulInline, type SoulBlock } from './partnerSoulMarkdown.ts';

const PERM_OPTIONS: readonly SegmentedOption<PermissionMode>[] = [
  { value: 'default', label: PERMISSION_MODE_META.default.label },
  { value: 'accept-edits', label: PERMISSION_MODE_META['accept-edits'].label },
  { value: 'auto', label: PERMISSION_MODE_META.auto.label },
  { value: 'bypass', label: PERMISSION_MODE_META.bypass.label },
];

function renderSoulInline(text: string): ReactNode {
  return tokenizeSoulInline(text).map((tok, i) => {
    if (tok.kind === 'code') return <code key={i} className="mbot-soul-doc__inline-code">{tok.value}</code>;
    if (tok.kind === 'strong') return <strong key={i}>{tok.value}</strong>;
    return <span key={i}>{tok.value}</span>;
  });
}

function renderSoulBlock(block: SoulBlock, idx: number): ReactNode {
  switch (block.kind) {
    case 'heading':
      return <div key={idx} className={`mbot-soul-doc__h${block.level}`}>{renderSoulInline(block.text)}</div>;
    case 'paragraph':
      return <p key={idx} className="mbot-soul-doc__p">{renderSoulInline(block.text)}</p>;
    case 'ul':
      return <ul key={idx} className="mbot-soul-doc__list">{block.items.map((it, j) => <li key={j}>{renderSoulInline(it)}</li>)}</ul>;
    case 'ol':
      return <ol key={idx} className="mbot-soul-doc__list mbot-soul-doc__list--ordered">{block.items.map((it, j) => <li key={j}>{renderSoulInline(it)}</li>)}</ol>;
    case 'quote':
      return <blockquote key={idx} className="mbot-soul-doc__quote">{block.lines.map((l, j) => <div key={j}>{renderSoulInline(l)}</div>)}</blockquote>;
    case 'code':
      return <pre key={idx} className="mbot-soul-doc__code"><code>{block.code}</code></pre>;
    case 'hr':
      return <hr key={idx} className="mbot-soul-doc__hr" />;
  }
}

function ProfileBanner({ readOnly, isDefault, onClone }: { readonly readOnly: boolean; readonly isDefault: boolean; readonly onClone: () => void }) {
  if (readOnly) {
    return (
      <div className="mbot-pedit-readonly-banner">
        <span>该伙伴为系统内置只读伙伴；可克隆为自定义伙伴后再编辑。</span>
        <Button type="button" variant="secondary" size="xs" onClick={onClone}>克隆新建</Button>
      </div>
    );
  }
  if (!isDefault) return null;
  return (
    <div className="mbot-pedit-readonly-banner" role="note">
      <span>默认伙伴 (@default) 的资料与 SOUL.md 可跨引擎定制，但不可删除。</span>
    </div>
  );
}

function PartnerAvatarFieldRow({
  avatarId, avatarName, avatar, avatarColor, readOnly, onOpenPicker,
}: {
  readonly avatarId: string;
  readonly avatarName: string;
  readonly avatar?: string | null;
  readonly avatarColor?: string | null;
  readonly readOnly: boolean;
  readonly onOpenPicker: () => void;
}) {
  return (
    <div className="mbot-avatar-field-row">
      <EntityAvatar id={avatarId} name={avatarName} avatar={avatar} avatarColor={avatarColor} size="lg" onClick={readOnly ? undefined : onOpenPicker} />
      <div className="mbot-avatar-field-row__meta">
        <span className="mbot-avatar-field-row__title">伙伴头像</span>
        <span className="mbot-avatar-field-row__hint">支持内置矢量图标、共享图片库裁剪复用或 Emoji</span>
      </div>
      {!readOnly ? (
        <Button type="button" variant="secondary" size="xs" data-testid="partner-change-avatar-btn" onClick={onOpenPicker}>更换头像</Button>
      ) : null}
    </div>
  );
}

function ProfileBasicCard({ draft, displayId, readOnly, onPatch }: {
  readonly draft: PartnerEditorDraft;
  readonly displayId: string;
  readonly readOnly: boolean;
  readonly onPatch: (patch: Partial<PartnerEditorDraft>) => void;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const avatarId = draft.id || 'partner-preview';
  const avatarName = draft.name || displayId || 'P';
  return (
    <div className="mbot-pedit-section">
      <PartnerAvatarFieldRow avatarId={avatarId} avatarName={avatarName} avatar={draft.avatar} avatarColor={draft.avatarColor} readOnly={readOnly} onOpenPicker={() => setPickerOpen(true)} />
      <div className="mbot-pedit-grid-2">
        <div className="mbot-pedit-field">
          <label className="mbot-pedit-label">伙伴显示名称 *</label>
          <Input size="sm" value={draft.name} disabled={readOnly} aria-label="伙伴显示名称" onChange={(e) => onPatch({ name: e.target.value })} />
        </div>
        <div className="mbot-pedit-field">
          <label className="mbot-pedit-label">伙伴标识 ID</label>
          <Input size="sm" value={displayId} disabled aria-label="伙伴标识 ID" />
        </div>
      </div>
      <div className="mbot-pedit-field">
        <label className="mbot-pedit-label">职责简介</label>
        <Textarea rows={3} value={draft.description} disabled={readOnly} placeholder="一句话概括该伙伴的专长与协作定位…" aria-label="伙伴职责简介" onChange={(e) => onPatch({ description: e.target.value })} />
      </div>
      <div className="mbot-pedit-field">
        <label className="mbot-pedit-label">分类标签 (tags，逗号分隔)</label>
        <Input size="sm" value={draft.tagsText} disabled={readOnly} placeholder="例如 review, frontend, research" aria-label="分类标签" onChange={(e) => onPatch({ tagsText: e.target.value })} />
      </div>
      <AvatarPickerDialog
        open={pickerOpen} mode="partner" entityId={avatarId} entityName={avatarName}
        currentAvatar={draft.avatar} currentAvatarColor={draft.avatarColor}
        onClose={() => setPickerOpen(false)} onApply={(next) => onPatch({ avatar: next.avatar, avatarColor: next.avatarColor })}
      />
    </div>
  );
}

function ProfileRoleCard({ draft, readOnly, onPatch }: {
  readonly draft: PartnerEditorDraft;
  readonly readOnly: boolean;
  readonly onPatch: (patch: Partial<PartnerEditorDraft>) => void;
}) {
  return (
    <div className="mbot-pedit-section">
      <div className="mbot-pedit-field">
        <label className="mbot-pedit-label">默认会话权限档位</label>
        <SegmentedControl size="xs" ariaLabel="伙伴默认权限档位" options={PERM_OPTIONS} value={draft.defaultPermissionMode} onChange={(mode) => !readOnly && onPatch({ defaultPermissionMode: mode })} />
        <span className="mbot-pedit-hint">{PERMISSION_MODE_META[draft.defaultPermissionMode].hint}</span>
      </div>
      <div className="mbot-pedit-role-switches">
        <label className="mbot-pedit-switch-item">
          <Switch checked={draft.mainAgent} disabled={readOnly} ariaLabel="允许作为主会话智能体" onCheckedChange={(v) => onPatch({ mainAgent: v })} />
          <span>主会话智能体 (mainAgent)</span>
        </label>
        <label className="mbot-pedit-switch-item">
          <Switch checked={draft.subagent} disabled={readOnly} ariaLabel="允许作为被委派子智能体" onCheckedChange={(v) => onPatch({ subagent: v })} />
          <span>允许子智能体委派 (subagent)</span>
        </label>
      </div>
    </div>
  );
}

export function PartnerProfileSubpage({ draft, readOnly, onPatch, onClone }: {
  readonly draft: PartnerEditorDraft;
  readonly readOnly: boolean;
  readonly onPatch: (patch: Partial<PartnerEditorDraft>) => void;
  readonly onClone: () => void;
}) {
  const isDefault = isDefaultPartnerId(draft.id);
  return (
    <div className="mbot-cindy-subpage" data-testid="partner-subpage-profile">
      <ProfileBanner readOnly={readOnly} isDefault={isDefault} onClone={onClone} />
      <ProfileBasicCard draft={draft} displayId={isDefault ? 'default' : draft.id} readOnly={readOnly} onPatch={onPatch} />
      <ProfileRoleCard draft={draft} readOnly={readOnly} onPatch={onPatch} />
    </div>
  );
}

export function PartnerPersonalitySubpage({ soulMarkdown, readOnly, onChange }: {
  readonly soulMarkdown: string;
  readonly readOnly: boolean;
  readonly onChange: (next: string) => void;
}) {
  const [viewMode, setViewMode] = useState<'edit' | 'preview'>(readOnly ? 'preview' : 'edit');
  const stats = countSoulMetrics(soulMarkdown);
  const blocks = parseSoulMarkdown(soulMarkdown);

  return (
    <div className="mbot-cindy-subpage" data-testid="partner-subpage-personality">
      <div className="mbot-pedit-section">
        <div className="mbot-pedit-section__head">
          <div className="mbot-pedit-section__title-wrap">
            <span className="mbot-pedit-section__title">SOUL.md 角色宪章与说话习惯</span>
            <Badge tone="outline" size="xs" mono>{`${stats.lines} 行 · ${stats.chars} 字符`}</Badge>
          </div>
          <SegmentedControl size="xs" ariaLabel="SOUL.md 视图模式" options={[{ value: 'edit', label: '编辑' }, { value: 'preview', label: '预览' }]} value={viewMode} onChange={setViewMode} />
        </div>
        {viewMode === 'edit' ? (
          <div className="mbot-soul-editor">
            <div className="mbot-soul-editor__bar"><span>SOUL.md</span><span className="mbot-soul-editor__stats">{readOnly ? '只读' : '可独立保存'}</span></div>
            <textarea className="mbot-soul-editor__textarea" style={{ minHeight: 320 }} value={soulMarkdown} readOnly={readOnly} spellCheck={false} aria-label="性格与说话习惯 SOUL.md 编辑器" placeholder="# 伙伴性格、语言风格与硬性工作原则…" onChange={(e) => onChange(e.target.value)} />
          </div>
        ) : (
          <div className="mbot-cindy-soul-preview">
            {blocks.length === 0 ? <div className="mbot-pedit-hint">尚未编写 SOUL.md 内容。</div> : blocks.map((block, idx) => renderSoulBlock(block, idx))}
          </div>
        )}
      </div>
    </div>
  );
}
