/**
 * Purpose: Interactive clickable ask_question / AskUserQuestion choice card for live permissions and settled replies.
 * Context: Supports single/multi-select options, (Recommended) badge, custom input row, collapsible header, and 200ms auto-advance stepper.
 * Exports/Usage: Export InteractiveAskQuestionCard, InteractiveAskQuestionCardProps, InteractiveAskQuestionSubmitPayload.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./askQuestionTimeline.ts, ./useAskQuestionStepper.ts, ./interactiveAskQuestion.css.
 */
import { Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, HelpCircle, MessageSquarePlus } from 'lucide-react';
import { Badge, Button } from '../../components/ui/index.ts';
import { type StructuredAskOption, type StructuredAskQuestion } from './askQuestionTimeline.ts';
import { useAskQuestionStepper, type InteractiveAskQuestionSubmitPayload } from './useAskQuestionStepper.ts';
import './interactiveAskQuestion.css';

export type { InteractiveAskQuestionSubmitPayload };

export interface InteractiveAskQuestionCardProps {
  readonly questions: readonly StructuredAskQuestion[];
  readonly mode: 'permission' | 'settled';
  readonly variant?: 'docked' | 'inline';
  readonly enableHotkeys?: boolean;
  readonly partnerName?: string;
  readonly compact?: boolean;
  readonly submitting?: boolean;
  readonly errorMsg?: string | null;
  readonly onSubmit: (payload: InteractiveAskQuestionSubmitPayload) => void | Promise<void>;
  readonly onSkip: () => void | Promise<void>;
  readonly onFillDraft?: (formattedText: string) => void;
}

function AskOptionRow({
  index, opt, selected, focused, multiSelect, onSelect,
}: {
  index: number; opt: StructuredAskOption; selected: boolean; focused: boolean; multiSelect: boolean; onSelect: () => void;
}) {
  const cls = `mbot-ask-card__opt${selected ? ' mbot-ask-card__opt--selected' : ''}${focused ? ' mbot-ask-card__opt--focused' : ''}`;
  return (
    <button
      type="button" role={multiSelect ? 'checkbox' : 'radio'} aria-checked={selected}
      className={cls} data-testid={`ask-option-${index}`} onClick={onSelect}
    >
      <span className="mbot-ask-card__keycap" aria-hidden="true">{index < 9 ? index + 1 : '·'}</span>
      <span className="mbot-ask-card__opt-body">
        <span className="mbot-ask-card__opt-row">
          <span className="mbot-ask-card__opt-label">{opt.label}</span>
          {opt.recommended ? <span className="mbot-ask-card__rec">推荐</span> : null}
          {selected ? <Check size={13} aria-hidden="true" style={{ color: 'var(--focus-ring)', marginLeft: 'auto' }} /> : null}
        </span>
        {opt.description ? <span className="mbot-ask-card__desc">{opt.description}</span> : null}
      </span>
    </button>
  );
}

function AskCustomInputRow({
  index, active, focused, value, inputRef, onActivate, onChange, onEnter, onEscape,
}: {
  index: number; active: boolean; focused: boolean; value: string;
  inputRef: { current: HTMLInputElement | null };
  onActivate: () => void; onChange: (val: string) => void; onEnter: () => void; onEscape: () => void;
}) {
  const cls = `mbot-ask-card__opt${active ? ' mbot-ask-card__opt--selected' : ''}${focused ? ' mbot-ask-card__opt--focused' : ''}`;
  return (
    <div className="mbot-ask-card__custom-wrap">
      <button type="button" className={cls} data-testid="ask-option-custom-toggle" onClick={onActivate}>
        <span className="mbot-ask-card__keycap" aria-hidden="true">{index < 9 ? index + 1 : '·'}</span>
        <span className="mbot-ask-card__opt-body">
          <span className="mbot-ask-card__opt-row">
            <MessageSquarePlus size={13} aria-hidden="true" />
            <span className="mbot-ask-card__opt-label">其他 / 自定义输入…</span>
          </span>
        </span>
      </button>
      {active ? (
        <input
          ref={inputRef} type="text" className="mbot-ask-card__custom-input" data-testid="ask-custom-input"
          placeholder="输入自定义回答，按 Enter 提交…" value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Enter') { e.preventDefault(); onEnter(); }
            else if (e.key === 'Escape') { e.preventDefault(); onEscape(); }
          }}
        />
      ) : null}
    </div>
  );
}

function AskCardHeader({
  partnerName, headerLabel, mode, stepIdx, totalSteps, collapsed, onPrev, onNext, onToggleCollapse,
}: {
  partnerName?: string; headerLabel?: string; mode: 'permission' | 'settled';
  stepIdx: number; totalSteps: number; collapsed: boolean;
  onPrev: () => void; onNext: () => void; onToggleCollapse: () => void;
}) {
  return (
    <div className="mbot-ask-card__head">
      <div className="mbot-ask-card__meta">
        <HelpCircle size={14} aria-hidden="true" style={{ color: 'var(--focus-ring)' }} />
        <span>{partnerName?.trim() || '伙伴'}</span>
        <Badge tone={mode === 'permission' ? 'warn' : 'info'} size="xs">
          {mode === 'permission' ? '等待回答' : '可选回复'}
        </Badge>
        {headerLabel ? <Badge tone="outline" size="xs">{headerLabel}</Badge> : null}
      </div>
      <div className="mbot-ask-card__head-actions">
        {totalSteps > 1 ? (
          <div className="mbot-ask-card__stepper" data-testid="ask-stepper">
            <Button size="xs" variant="ghost" iconOnly aria-label="上一题" disabled={stepIdx === 0} onClick={onPrev}>
              <ChevronLeft size={12} />
            </Button>
            <span>{stepIdx + 1} / {totalSteps}</span>
            <Button size="xs" variant="ghost" iconOnly aria-label="下一题" disabled={stepIdx >= totalSteps - 1} onClick={onNext}>
              <ChevronRight size={12} />
            </Button>
          </div>
        ) : null}
        <Button
          size="xs" variant="ghost" iconOnly
          aria-label={collapsed ? '展开问题' : '收起问题'}
          aria-expanded={!collapsed}
          title={collapsed ? '展开问题' : '收起问题'}
          data-testid="ask-collapse-toggle"
          onClick={onToggleCollapse}
        >
          {collapsed ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
        </Button>
      </div>
    </div>
  );
}

function AskCardFooter({
  mode, isMulti, submitting, canSubmit, formattedText, onFillDraft, onSkip, onSubmit,
}: {
  mode: 'permission' | 'settled'; isMulti: boolean; submitting: boolean; canSubmit: boolean;
  formattedText: string; onFillDraft?: (text: string) => void; onSkip: () => void; onSubmit: () => void;
}) {
  return (
    <div className="mbot-ask-card__footer">
      <span className="mbot-ask-card__hint">{isMulti ? '可多选 · ' : ''}1-9 快选 · Enter 提交 · Esc 跳过</span>
      <div className="mbot-ask-card__actions">
        {mode === 'settled' && onFillDraft && formattedText ? (
          <Button size="xs" variant="ghost" disabled={submitting} onClick={() => onFillDraft(formattedText)}>填入输入框</Button>
        ) : null}
        <Button size="xs" variant="secondary" disabled={submitting} onClick={onSkip}>跳过</Button>
        <Button size="xs" variant="cta" loading={submitting} disabled={!canSubmit} data-testid="ask-submit-btn" onClick={onSubmit}>
          {mode === 'permission' ? '提交选择' : '发送选择'}
        </Button>
      </div>
    </div>
  );
}

export function InteractiveAskQuestionCard({
  questions, mode, variant = 'docked', enableHotkeys = variant === 'docked', partnerName, compact = false,
  submitting = false, errorMsg = null, onSubmit, onSkip, onFillDraft,
}: InteractiveAskQuestionCardProps) {
  const st = useAskQuestionStepper({ questions, enableHotkeys, submitting, onSubmit, onSkip });
  if (!st.current) return null;
  const currentOptions = st.current.options;
  const cardCls = [
    'mbot-ask-card',
    `mbot-ask-card--${variant}`,
    compact && variant === 'docked' ? 'mbot-ask-card--compact' : '',
    st.collapsed ? 'mbot-ask-card--collapsed' : '',
  ].filter(Boolean).join(' ');

  return (
    <div className={cardCls} role="region" aria-label={`交互式问题：${st.current.question}`} data-testid="interactive-ask-question-card" data-ask-mode={mode}>
      <AskCardHeader
        partnerName={partnerName} headerLabel={st.current.header} mode={mode}
        stepIdx={st.stepIdx} totalSteps={questions.length} collapsed={st.collapsed}
        onPrev={st.goPrev} onNext={st.goNext} onToggleCollapse={st.toggleCollapsed}
      />
      {!st.collapsed ? (
        <>
          <div className="mbot-ask-card__question">{st.current.question}</div>
          <div className="mbot-ask-card__options" role={st.isMulti ? 'group' : 'radiogroup'} aria-label={st.current.question}>
            {currentOptions.map((opt, idx) => (
              <AskOptionRow key={`${opt.label}:${idx}`} index={idx} opt={opt} selected={(st.selections[st.stepIdx] ?? []).includes(opt.label)} focused={st.focusedIdx === idx} multiSelect={st.isMulti} onSelect={() => st.toggleOption(opt.label)} />
            ))}
            <AskCustomInputRow index={currentOptions.length} active={Boolean(st.customOpen[st.stepIdx] || currentOptions.length === 0)} focused={st.focusedIdx === currentOptions.length} value={st.customTexts[st.stepIdx] ?? ''} inputRef={st.customInputRef} onActivate={st.activateCustom} onChange={(val) => st.setCustomTexts((p) => ({ ...p, [st.stepIdx]: val }))} onEnter={st.advanceOrSubmit} onEscape={() => void onSkip()} />
          </div>
          {errorMsg ? <div className="mbot-ask-card__err">{errorMsg}</div> : null}
          <AskCardFooter mode={mode} isMulti={st.isMulti} submitting={submitting} canSubmit={st.canSubmit} formattedText={st.formattedText} onFillDraft={onFillDraft} onSkip={() => void onSkip()} onSubmit={st.handleSubmit} />
        </>
      ) : null}
    </div>
  );
}
