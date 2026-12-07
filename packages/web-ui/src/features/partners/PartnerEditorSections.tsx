/**
 * Purpose: Modular form sections for PartnerEditorDrawer (Identity & Models, SOUL.md code editor, nativeTools grid, and Diagnostics).
 * Context: Keeps every partner configuration component well under 260 lines and every function strictly <= 50 lines.
 * Exports/Usage: Import PartnerIdentitySection, PartnerSoulCodeEditor, PartnerToolsSection, and PartnerAdvancedSection.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./partnerEditorModel.ts.
 */
import { useState, type KeyboardEvent } from 'react';
import { Check, Copy, Plus, X } from 'lucide-react';
import {
  Badge,
  Button,
  Input,
  SegmentedControl,
  Textarea,
  type SegmentedOption,
} from '../../components/ui/index.ts';
import type { ModelTier, PartnerDetailRecord } from '../../types/index.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import {
  COMMON_NATIVE_TOOLS,
  READONLY_TOOL_PRESET,
  countSoulMetrics,
  slugifyPartnerId,
  type PartnerEditorDraft,
} from './partnerEditorModel.ts';

const MODEL_TIER_OPTIONS: readonly SegmentedOption<ModelTier>[] = [
  { value: 'inherit', label: 'inherit' },
  { value: 'pro', label: 'pro' },
  { value: 'flash', label: 'flash' },
  { value: 'flash_lite', label: 'flash_lite' },
];

function PartnerRoutingAndTagsFields({
  draft,
  readOnly,
  onPatch,
}: {
  draft: PartnerEditorDraft;
  readOnly: boolean;
  onPatch: (patch: Partial<PartnerEditorDraft>) => void;
}) {
  return (
    <>
      <div className="mbot-pedit-field">
        <label className="mbot-pedit-label">模型档位 (modelTier)</label>
        <SegmentedControl size="xs" ariaLabel="模型档位" options={MODEL_TIER_OPTIONS} value={draft.modelTier} onChange={(next) => !readOnly && onPatch({ modelTier: next })} />
      </div>
      <div className="mbot-pedit-grid-2">
        <div className="mbot-pedit-field">
          <label className="mbot-pedit-label">技能挂载 (skills，逗号分隔)</label>
          <Input size="sm" value={draft.skillsText} disabled={readOnly} onChange={(e) => onPatch({ skillsText: e.target.value })} placeholder="例如 deep-research, script-standards" aria-label="挂载技能列表" />
        </div>
        <div className="mbot-pedit-field">
          <label className="mbot-pedit-label">分类标签 (tags，逗号分隔)</label>
          <Input size="sm" value={draft.tagsText} disabled={readOnly} onChange={(e) => onPatch({ tagsText: e.target.value })} placeholder="例如 review, frontend" aria-label="分类标签" />
        </div>
      </div>
    </>
  );
}

export function PartnerIdentitySection({
  draft,
  mode,
  readOnly,
  onPatch,
}: {
  draft: PartnerEditorDraft;
  mode: 'create' | 'edit';
  readOnly: boolean;
  onPatch: (patch: Partial<PartnerEditorDraft>) => void;
}) {
  const autoSlug = slugifyPartnerId(draft.name);
  return (
    <section className="mbot-pedit-section" aria-label="基础身份与模型配置">
      <div className="mbot-pedit-section__head">
        <span className="mbot-pedit-section__title">基础身份与模型路由</span>
      </div>
      <div className="mbot-pedit-grid-2">
        <div className="mbot-pedit-field">
          <label className="mbot-pedit-label">伙伴显示名称 *</label>
          <Input size="sm" value={draft.name} disabled={readOnly} onChange={(e) => onPatch({ name: e.target.value })} placeholder="例如 架构审计官" aria-label="伙伴显示名称" />
        </div>
        <div className="mbot-pedit-field">
          <label className="mbot-pedit-label">{mode === 'create' ? '伙伴标识 ID (slug)' : '伙伴标识 ID (固定)'}</label>
          <Input size="sm" value={draft.id} disabled={mode === 'edit' || readOnly} onChange={(e) => onPatch({ id: e.target.value })} placeholder={autoSlug ? `自动生成: ${autoSlug}` : '例如 arch-auditor'} aria-label="伙伴标识 ID" />
        </div>
      </div>
      <div className="mbot-pedit-field">
        <label className="mbot-pedit-label">职责简介</label>
        <Textarea rows={2} value={draft.description} disabled={readOnly} onChange={(e) => onPatch({ description: e.target.value })} placeholder="一句话概括该伙伴的核心职责与擅长场景…" aria-label="伙伴职责简介" style={{ minHeight: 58 }} />
      </div>
      <PartnerRoutingAndTagsFields draft={draft} readOnly={readOnly} onPatch={onPatch} />
    </section>
  );
}

export function PartnerSoulCodeEditor({
  value,
  readOnly,
  onChange,
}: {
  value: string;
  readOnly: boolean;
  onChange: (next: string) => void;
}) {
  const stats = countSoulMetrics(value);

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Tab' || readOnly) return;
    event.preventDefault();
    const target = event.currentTarget;
    const start = target.selectionStart ?? value.length;
    const end = target.selectionEnd ?? value.length;
    const next = `${value.slice(0, start)}  ${value.slice(end)}`;
    onChange(next);
    window.requestAnimationFrame(() => {
      target.selectionStart = start + 2;
      target.selectionEnd = start + 2;
    });
  };

  return (
    <section className="mbot-pedit-section" aria-label="SOUL.md 宪章编辑器">
      <div className="mbot-pedit-section__head">
        <span className="mbot-pedit-section__title">SOUL.md 角色宪章与系统指令</span>
        <span className="mbot-pedit-hint">支持 Markdown · Tab 缩进</span>
      </div>
      <div className="mbot-soul-editor">
        <div className="mbot-soul-editor__bar">
          <span>SOUL.md</span>
          <span className="mbot-soul-editor__stats">{`${stats.lines} 行 · ${stats.chars} 字符`}</span>
        </div>
        <textarea
          className="mbot-soul-editor__textarea"
          value={value}
          readOnly={readOnly}
          spellCheck={false}
          aria-label="SOUL.md 正文代码编辑器"
          placeholder="# 伙伴角色定义与硬性不变量…"
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={handleKeyDown}
        />
      </div>
    </section>
  );
}

function CustomToolAdder({
  extraTools,
  readOnly,
  onAdd,
  onRemove,
}: {
  extraTools: readonly string[];
  readOnly: boolean;
  onAdd: (tool: string) => void;
  onRemove: (tool: string) => void;
}) {
  const [input, setInput] = useState('');
  const submit = (): void => {
    const clean = input.trim();
    if (!clean) return;
    onAdd(clean);
    setInput('');
  };

  return (
    <>
      {!readOnly ? (
        <div className="mbot-custom-tools-bar">
          <Input size="sm" value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } }} placeholder="添加自定义工具白名单 (如 invoke_subagent)…" aria-label="自定义工具名" />
          <Button type="button" variant="secondary" size="sm" onClick={submit}><Plus size={13} /><span>添加</span></Button>
        </div>
      ) : null}
      {extraTools.length > 0 ? (
        <div className="mbot-custom-tools-chips">
          {extraTools.map((tool) => (
            <span key={tool} className="mbot-custom-tool-chip">
              <span>{tool}</span>
              {!readOnly ? <button type="button" className="mbot-custom-tool-chip__rm" aria-label={`移除 ${tool}`} onClick={() => onRemove(tool)}><X size={11} /></button> : null}
            </span>
          ))}
        </div>
      ) : null}
    </>
  );
}

function CommonToolsCheckboxGrid({
  selectedSet,
  readOnly,
  onToggle,
}: {
  selectedSet: ReadonlySet<string>;
  readOnly: boolean;
  onToggle: (id: string) => void;
}) {
  return (
    <div className="mbot-tools-grid">
      {COMMON_NATIVE_TOOLS.map((tool) => {
        const checked = selectedSet.has(tool.id);
        return (
          <button
            key={tool.id}
            type="button"
            role="checkbox"
            aria-checked={checked}
            disabled={readOnly}
            className={`mbot-tool-toggle${checked ? ' mbot-tool-toggle--checked' : ''}`}
            onClick={() => onToggle(tool.id)}
          >
            <div className="mbot-tool-toggle__info">
              <span className="mbot-tool-toggle__name">{tool.id}</span>
              <span className="mbot-tool-toggle__hint">{tool.hint}</span>
            </div>
            {checked ? <Check size={14} style={{ color: 'var(--focus-ring)', flexShrink: 0 }} /> : null}
          </button>
        );
      })}
    </div>
  );
}

export function PartnerToolsSection({
  nativeTools,
  readOnly,
  onChange,
}: {
  nativeTools: readonly string[];
  readOnly: boolean;
  onChange: (nextTools: string[]) => void;
}) {
  const selectedSet = new Set(nativeTools);
  const presetIds = new Set(COMMON_NATIVE_TOOLS.map((t) => t.id));
  const extraTools = nativeTools.filter((t) => !presetIds.has(t));
  const toggleTool = (id: string): void => {
    if (!readOnly) onChange(selectedSet.has(id) ? nativeTools.filter((t) => t !== id) : [...nativeTools, id]);
  };

  return (
    <section className="mbot-pedit-section" aria-label="原生工具权限开关">
      <div className="mbot-pedit-section__head">
        <div className="mbot-pedit-section__title-wrap">
          <span className="mbot-pedit-section__title">原生工具白名单 (nativeTools)</span>
          <Badge tone="neutral" size="xs" mono>{nativeTools.length}</Badge>
        </div>
        {!readOnly ? (
          <div className="mbot-pedit-section__btns">
            <Button type="button" variant="ghost" size="xs" onClick={() => onChange([...READONLY_TOOL_PRESET])}>仅只读</Button>
            <Button type="button" variant="ghost" size="xs" onClick={() => onChange([...COMMON_NATIVE_TOOLS.map((t) => t.id), ...extraTools])}>全选常用</Button>
            <Button type="button" variant="ghost" size="xs" onClick={() => onChange([])}>清空</Button>
          </div>
        ) : null}
      </div>
      <CommonToolsCheckboxGrid selectedSet={selectedSet} readOnly={readOnly} onToggle={toggleTool} />
      <CustomToolAdder extraTools={extraTools} readOnly={readOnly} onAdd={(t) => !selectedSet.has(t) && onChange([...nativeTools, t])} onRemove={(t) => onChange(nativeTools.filter((item) => item !== t))} />
    </section>
  );
}

export function PartnerAdvancedSection({ detail }: { detail: PartnerDetailRecord | null }) {
  const [copied, setCopied] = useState(false);
  if (!detail) return null;

  const copyEpoch = async (): Promise<void> => {
    if (!detail.runtimeEpochSha256) return;
    const ok = await copyTextToClipboard(detail.runtimeEpochSha256);
    setCopied(ok);
    if (ok) window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <details className="mbot-pedit-advanced">
      <summary className="mbot-pedit-advanced__summary">
        高级诊断 · Epoch SHA-256、来源路径与已解析技能 ({detail.mountedSkills.length})
      </summary>
      <div className="mbot-pedit-advanced__body">
        <div className="mbot-pedit-kv">
          <span className="mbot-pedit-label">数据来源 (sourceOrigin)</span>
          <Badge tone="outline" size="xs" mono>{`${detail.sourceOrigin}${detail.sourceDir ? ` · ${detail.sourceDir}` : ''}`}</Badge>
        </div>
        <div className="mbot-pedit-kv">
          <span className="mbot-pedit-label">Epoch SHA-256</span>
          <div className="mbot-pedit-section__btns">
            <code className="mbot-pedit-kv__code">{detail.runtimeEpochSha256 || '—'}</code>
            <Button type="button" variant="ghost" size="xs" iconOnly aria-label="复制 Epoch SHA-256" onClick={() => void copyEpoch()}>
              {copied ? <Check size={12} /> : <Copy size={12} />}
            </Button>
          </div>
        </div>
        {detail.mountedSkills.length > 0 ? (
          <div className="mbot-custom-tools-chips">
            {detail.mountedSkills.map((s) => <Badge key={s.name} tone="info" size="xs" mono>{`${s.name} (${s.relativePath})`}</Badge>)}
          </div>
        ) : null}
      </div>
    </details>
  );
}
