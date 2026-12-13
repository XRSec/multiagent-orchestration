/**
 * Purpose: Interactive clickable ask_question / AskUserQuestion choice card for live permissions and settled replies.
 * Context: Supports single/multi-select options, (Recommended) badge, custom input row, multi-step stepper, and guarded hotkeys.
 * Exports/Usage: Export InteractiveAskQuestionCard and InteractiveAskQuestionCardProps for ComposerAskQuestionDock and InlinePermissionBar.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./askQuestionTimeline.ts, ./interactiveAskQuestion.css.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, HelpCircle, MessageSquarePlus } from 'lucide-react';
import { Badge, Button } from '../../components/ui/index.ts';
import { formatUserChoiceReply, type StructuredAskOption, type StructuredAskQuestion } from './askQuestionTimeline.ts';
import './interactiveAskQuestion.css';

export interface InteractiveAskQuestionSubmitPayload {
  readonly answers: Record<string, string>;
  readonly customText?: string;
  readonly formattedText: string;
}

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

function isTypingElement(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { tagName?: string; isContentEditable?: boolean };
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || Boolean(el.isContentEditable);
}

function buildAnswersPayload(
  questions: readonly StructuredAskQuestion[],
  selections: Readonly<Record<number, readonly string[]>>,
  customTexts: Readonly<Record<number, string>>,
): { answers: Record<string, string>; customText?: string } {
  const answers: Record<string, string> = {};
  const customParts: string[] = [];
  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i];
    const picked = [...(selections[i] ?? [])];
    const custom = (customTexts[i] ?? '').trim();
    if (custom) {
      customParts.push(custom);
      if (!picked.includes(custom)) picked.push(custom);
    }
    if (picked.length > 0) answers[q.question] = picked.join(', ');
  }
  return { answers, ...(customParts.length > 0 ? { customText: customParts.join(' | ') } : {}) };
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
  partnerName, headerLabel, mode, stepIdx, totalSteps, onPrev, onNext,
}: {
  partnerName?: string; headerLabel?: string; mode: 'permission' | 'settled';
  stepIdx: number; totalSteps: number; onPrev: () => void; onNext: () => void;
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

interface AskHotkeysInput {
  enabled: boolean;
  options: readonly StructuredAskOption[];
  hasSelection: boolean;
  customIsOpen: boolean;
  focusedIdx: number;
  setFocusedIdx: (updater: (prev: number) => number) => void;
  onPickOption: (label: string) => void;
  onActivateCustom: () => void;
  onEnter: () => void;
  onSkip: () => void;
}

function useAskCardHotkeys(p: AskHotkeysInput): void {
  useEffect(() => {
    if (!p.enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
      if (isTypingElement(event.target)) return;
      const totalRows = p.options.length + 1;
      if (event.key >= '1' && event.key <= '9') {
        const idx = Number(event.key) - 1;
        if (idx >= totalRows) return;
        event.preventDefault();
        if (idx < p.options.length) p.onPickOption(p.options[idx].label);
        else p.onActivateCustom();
        p.setFocusedIdx(() => idx);
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        p.setFocusedIdx((prev) => (prev < 0 ? (delta > 0 ? 0 : totalRows - 1) : (prev + delta + totalRows) % totalRows));
      } else if (event.key === 'Enter') {
        event.preventDefault();
        if (p.focusedIdx >= 0 && p.focusedIdx < p.options.length && !p.hasSelection) p.onPickOption(p.options[p.focusedIdx].label);
        else if (p.focusedIdx === p.options.length && !p.customIsOpen) p.onActivateCustom();
        else p.onEnter();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        p.onSkip();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [p]);
}

function useAskCardState(questions: readonly StructuredAskQuestion[]) {
  const questionsKey = useMemo(() => questions.map((q) => q.question).join('\n'), [questions]);
  const [stepIdx, setStepIdx] = useState(0);
  const [selections, setSelections] = useState<Record<number, string[]>>({});
  const [customTexts, setCustomTexts] = useState<Record<number, string>>({});
  const [customOpen, setCustomOpen] = useState<Record<number, boolean>>({});
  const [focusedIdx, setFocusedIdx] = useState(-1);
  const customInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => { setStepIdx(0); setSelections({}); setCustomTexts({}); setCustomOpen({}); setFocusedIdx(-1); }, [questionsKey]);

  const current = questions[Math.min(stepIdx, Math.max(0, questions.length - 1))];
  const isMulti = Boolean(current?.multiSelect);

  const toggleOption = useCallback((label: string) => {
    setSelections((prev) => {
      const existing = prev[stepIdx] ?? [];
      if (!isMulti) return { ...prev, [stepIdx]: [label] };
      return { ...prev, [stepIdx]: existing.includes(label) ? existing.filter((l) => l !== label) : [...existing, label] };
    });
    if (!isMulti) setCustomOpen((prev) => ({ ...prev, [stepIdx]: false }));
  }, [stepIdx, isMulti]);

  const activateCustom = useCallback(() => {
    setCustomOpen((prev) => ({ ...prev, [stepIdx]: true }));
    if (!isMulti) setSelections((prev) => ({ ...prev, [stepIdx]: [] }));
    setTimeout(() => customInputRef.current?.focus(), 0);
  }, [stepIdx, isMulti]);

  return {
    stepIdx, setStepIdx, selections, customTexts, setCustomTexts, customOpen, focusedIdx, setFocusedIdx,
    customInputRef, current, isMulti, toggleOption, activateCustom,
  };
}

export function InteractiveAskQuestionCard({
  questions, mode, variant = 'docked', enableHotkeys = variant === 'docked', partnerName, compact = false,
  submitting = false, errorMsg = null, onSubmit, onSkip, onFillDraft,
}: InteractiveAskQuestionCardProps) {
  const st = useAskCardState(questions);
  const currentOptions = st.current?.options ?? [];
  const formattedText = useMemo(() => formatUserChoiceReply(questions, st.selections, st.customTexts), [questions, st.selections, st.customTexts]);
  const canSubmit = formattedText.trim().length > 0 && !submitting;

  const handleSubmit = useCallback(() => {
    if (!canSubmit) return;
    const { answers, customText } = buildAnswersPayload(questions, st.selections, st.customTexts);
    void onSubmit({ answers, ...(customText ? { customText } : {}), formattedText });
  }, [canSubmit, questions, st.selections, st.customTexts, onSubmit, formattedText]);

  const advanceOrSubmit = useCallback(() => {
    if (st.stepIdx < questions.length - 1) st.setStepIdx((s) => Math.min(questions.length - 1, s + 1));
    else handleSubmit();
  }, [st.stepIdx, st.setStepIdx, questions.length, handleSubmit]);

  useAskCardHotkeys({
    enabled: Boolean(enableHotkeys && st.current && !submitting), options: currentOptions,
    hasSelection: Boolean(st.selections[st.stepIdx]?.length), customIsOpen: Boolean(st.customOpen[st.stepIdx]),
    focusedIdx: st.focusedIdx, setFocusedIdx: st.setFocusedIdx,
    onPickOption: st.toggleOption, onActivateCustom: st.activateCustom, onEnter: advanceOrSubmit, onSkip: () => void onSkip(),
  });

  if (!st.current) return null;
  const cardCls = `mbot-ask-card mbot-ask-card--${variant}${compact && variant === 'docked' ? ' mbot-ask-card--compact' : ''}`;
  return (
    <div className={cardCls} role="region" aria-label={`交互式问题：${st.current.question}`} data-testid="interactive-ask-question-card" data-ask-mode={mode}>
      <AskCardHeader partnerName={partnerName} headerLabel={st.current.header} mode={mode} stepIdx={st.stepIdx} totalSteps={questions.length} onPrev={() => st.setStepIdx((s) => Math.max(0, s - 1))} onNext={() => st.setStepIdx((s) => Math.min(questions.length - 1, s + 1))} />
      <div className="mbot-ask-card__question">{st.current.question}</div>
      <div className="mbot-ask-card__options" role={st.isMulti ? 'group' : 'radiogroup'} aria-label={st.current.question}>
        {currentOptions.map((opt, idx) => (
          <AskOptionRow key={`${opt.label}:${idx}`} index={idx} opt={opt} selected={(st.selections[st.stepIdx] ?? []).includes(opt.label)} focused={st.focusedIdx === idx} multiSelect={st.isMulti} onSelect={() => st.toggleOption(opt.label)} />
        ))}
        <AskCustomInputRow index={currentOptions.length} active={Boolean(st.customOpen[st.stepIdx] || currentOptions.length === 0)} focused={st.focusedIdx === currentOptions.length} value={st.customTexts[st.stepIdx] ?? ''} inputRef={st.customInputRef} onActivate={st.activateCustom} onChange={(val) => st.setCustomTexts((p) => ({ ...p, [st.stepIdx]: val }))} onEnter={advanceOrSubmit} onEscape={() => void onSkip()} />
      </div>
      {errorMsg ? <div className="mbot-ask-card__err">{errorMsg}</div> : null}
      <AskCardFooter mode={mode} isMulti={st.isMulti} submitting={submitting} canSubmit={canSubmit} formattedText={formattedText} onFillDraft={onFillDraft} onSkip={() => void onSkip()} onSubmit={handleSubmit} />
    </div>
  );
}
