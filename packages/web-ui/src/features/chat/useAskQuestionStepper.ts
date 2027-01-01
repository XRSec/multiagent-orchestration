/**
 * Purpose: Stateful stepper controller hook, 200ms single-select auto-advance scheduler, and guarded hotkeys for InteractiveAskQuestionCard.
 * Context: Aligns multi-question choice stepping with T3Code ComposerPendingUserInputPanel without exceeding card line budgets.
 * Exports/Usage: Export AUTO_ADVANCE_DELAY_MS, buildAnswersPayload, createAutoAdvanceScheduler, shouldAutoAdvanceStep, useAskQuestionStepper.
 * Prerequisites: React 19, ./askQuestionTimeline.ts.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSplitPaneFocus } from '../split-pane/splitPaneFocusContext.ts';
import {
  formatUserChoiceReply,
  type StructuredAskOption,
  type StructuredAskQuestion,
} from './askQuestionTimeline.ts';

export const AUTO_ADVANCE_DELAY_MS = 200;

export interface InteractiveAskQuestionSubmitPayload {
  readonly answers: Record<string, string>;
  readonly customText?: string;
  readonly formattedText: string;
}

export interface AutoAdvanceTimerApi {
  readonly setTimeout: (fn: () => void, ms: number) => ReturnType<typeof globalThis.setTimeout>;
  readonly clearTimeout: (id: ReturnType<typeof globalThis.setTimeout>) => void;
}

export interface AutoAdvanceScheduler {
  readonly schedule: (onAdvance: () => void) => void;
  readonly cancel: () => void;
  readonly isPending: () => boolean;
}

export interface UseAskQuestionStepperOptions {
  readonly questions: readonly StructuredAskQuestion[];
  readonly resetKey?: string;
  readonly enableHotkeys?: boolean;
  readonly submitting?: boolean;
  readonly autoAdvanceDelayMs?: number;
  readonly onSubmit: (payload: InteractiveAskQuestionSubmitPayload) => void | Promise<void>;
  readonly onSkip: () => void | Promise<void>;
  readonly onStepStateChange?: (snapshot: {
    readonly stepIdx: number;
    readonly selections: Readonly<Record<number, readonly string[]>>;
    readonly customTexts: Readonly<Record<number, string>>;
  }) => void;
}

export function shouldAutoAdvanceStep(params: {
  readonly questionCount: number;
  readonly stepIdx: number;
  readonly isMulti: boolean;
}): boolean {
  return params.questionCount > 1 && !params.isMulti && params.stepIdx < params.questionCount - 1;
}

export function createAutoAdvanceScheduler(
  delayMs = AUTO_ADVANCE_DELAY_MS,
  timers: AutoAdvanceTimerApi = {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id),
  },
): AutoAdvanceScheduler {
  let timerId: ReturnType<typeof globalThis.setTimeout> | null = null;
  const cancel = () => {
    if (timerId === null) return;
    timers.clearTimeout(timerId);
    timerId = null;
  };
  const schedule = (onAdvance: () => void) => {
    cancel();
    timerId = timers.setTimeout(() => {
      timerId = null;
      onAdvance();
    }, delayMs);
  };
  return { schedule, cancel, isPending: () => timerId !== null };
}

export function buildAnswersPayload(
  questions: readonly StructuredAskQuestion[],
  selections: Readonly<Record<string | number, readonly string[]>>,
  customTexts: Readonly<Record<string | number, string>>,
): { answers: Record<string, string>; customText?: string } {
  const answers: Record<string, string> = {};
  const customParts: string[] = [];
  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i];
    const rawPicked = selections[i] ?? selections[q.question] ?? [];
    const picked = rawPicked.map((s) => s.trim()).filter(Boolean);
    const custom = (customTexts[i] ?? customTexts[q.question] ?? '').trim();
    if (custom) {
      customParts.push(custom);
      if (!picked.includes(custom)) picked.push(custom);
    }
    if (picked.length > 0 && q.question) answers[q.question] = picked.join(', ');
  }
  return { answers, ...(customParts.length > 0 ? { customText: customParts.join(' | ') } : {}) };
}

function isTypingElement(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { tagName?: string; isContentEditable?: boolean };
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || Boolean(el.isContentEditable);
}

interface AskHotkeysInput {
  readonly enabled: boolean;
  readonly options: readonly StructuredAskOption[];
  readonly hasSelection: boolean;
  readonly customIsOpen: boolean;
  readonly focusedIdx: number;
  readonly setFocusedIdx: (updater: (prev: number) => number) => void;
  readonly onPickOption: (label: string) => void;
  readonly onActivateCustom: () => void;
  readonly onEnter: () => void;
  readonly onSkip: () => void;
}

function handleDigitHotkey(event: KeyboardEvent, p: AskHotkeysInput): boolean {
  if (event.key < '1' || event.key > '9') return false;
  const idx = Number(event.key) - 1;
  if (idx >= p.options.length + 1) return false;
  event.preventDefault();
  if (event.repeat) return true;
  if (idx < p.options.length) p.onPickOption(p.options[idx].label);
  else p.onActivateCustom();
  p.setFocusedIdx(() => idx);
  return true;
}

function handleNavHotkey(event: KeyboardEvent, p: AskHotkeysInput): void {
  const totalRows = p.options.length + 1;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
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
}

function useAskCardHotkeys(p: AskHotkeysInput): void {
  useEffect(() => {
    if (!p.enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.isComposing || event.keyCode === 229) return;
      if (isTypingElement(event.target)) return;
      if (!handleDigitHotkey(event, p)) handleNavHotkey(event, p);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [p]);
}

function useAskStepDrafts(questionsKey: string, resetKey: string | undefined, scheduler: AutoAdvanceScheduler) {
  const [stepIdx, setStepIdx] = useState(0);
  const [selections, setSelections] = useState<Record<number, string[]>>({});
  const [customTexts, setCustomTexts] = useState<Record<number, string>>({});
  const [customOpen, setCustomOpen] = useState<Record<number, boolean>>({});
  const [focusedIdx, setFocusedIdx] = useState(-1);
  const [collapsed, setCollapsed] = useState(false);
  const customInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    scheduler.cancel();
    setStepIdx(0);
    setSelections({});
    setCustomTexts({});
    setCustomOpen({});
    setFocusedIdx(-1);
    setCollapsed(false);
  }, [questionsKey, resetKey, scheduler]);

  useEffect(() => () => scheduler.cancel(), [scheduler]);

  return {
    stepIdx, setStepIdx, selections, setSelections, customTexts, setCustomTexts,
    customOpen, setCustomOpen, focusedIdx, setFocusedIdx, collapsed, setCollapsed, customInputRef,
  };
}

function useAskStepActions(
  st: ReturnType<typeof useAskStepDrafts>,
  questions: readonly StructuredAskQuestion[],
  isMulti: boolean,
  scheduler: AutoAdvanceScheduler,
) {
  const goPrev = useCallback(() => {
    scheduler.cancel();
    st.setFocusedIdx(-1);
    st.setStepIdx((s) => Math.max(0, s - 1));
  }, [scheduler, st]);

  const goNext = useCallback(() => {
    scheduler.cancel();
    st.setFocusedIdx(-1);
    st.setStepIdx((s) => Math.min(questions.length - 1, s + 1));
  }, [scheduler, st, questions.length]);

  const toggleCollapsed = useCallback(() => {
    scheduler.cancel();
    st.setCollapsed((prev) => !prev);
  }, [scheduler, st]);

  const toggleOption = useCallback((label: string) => {
    const activeStep = st.stepIdx;
    st.setSelections((prev) => {
      const existing = prev[activeStep] ?? [];
      if (!isMulti) return { ...prev, [activeStep]: [label] };
      return { ...prev, [activeStep]: existing.includes(label) ? existing.filter((l) => l !== label) : [...existing, label] };
    });
    if (!isMulti) {
      st.setCustomOpen((prev) => ({ ...prev, [activeStep]: false }));
      st.setCustomTexts((prev) => (prev[activeStep] ? { ...prev, [activeStep]: '' } : prev));
    }
    if (shouldAutoAdvanceStep({ questionCount: questions.length, stepIdx: activeStep, isMulti })) {
      const targetStep = Math.min(questions.length - 1, activeStep + 1);
      scheduler.schedule(() => {
        st.setStepIdx((s) => (s === activeStep ? targetStep : s));
        st.setFocusedIdx(-1);
      });
    }
  }, [st, isMulti, questions.length, scheduler]);

  const activateCustom = useCallback(() => {
    scheduler.cancel();
    st.setCustomOpen((prev) => ({ ...prev, [st.stepIdx]: true }));
    if (!isMulti) st.setSelections((prev) => ({ ...prev, [st.stepIdx]: [] }));
    setTimeout(() => st.customInputRef.current?.focus(), 0);
  }, [scheduler, st, isMulti]);

  return { goPrev, goNext, toggleCollapsed, toggleOption, activateCustom };
}

export function useAskQuestionStepper({
  questions, resetKey, enableHotkeys = true, submitting = false, autoAdvanceDelayMs = AUTO_ADVANCE_DELAY_MS, onSubmit, onSkip, onStepStateChange,
}: UseAskQuestionStepperOptions) {
  const questionsKey = useMemo(() => questions.map((q) => q.question).join('\n'), [questions]);
  const scheduler = useMemo(() => createAutoAdvanceScheduler(autoAdvanceDelayMs), [autoAdvanceDelayMs]);
  const st = useAskStepDrafts(questionsKey, resetKey, scheduler);
  const current = questions[Math.min(st.stepIdx, Math.max(0, questions.length - 1))];
  const currentOptions = current?.options ?? [];
  const customIsOpen = Boolean(st.customOpen[st.stepIdx] || currentOptions.length === 0);
  const isMulti = Boolean(current?.multiSelect);
  useEffect(() => { if (submitting) scheduler.cancel(); }, [submitting, scheduler]);
  useEffect(() => {
    onStepStateChange?.({ stepIdx: st.stepIdx, selections: st.selections, customTexts: st.customTexts });
  }, [onStepStateChange, st.stepIdx, st.selections, st.customTexts]);

  const actions = useAskStepActions(st, questions, isMulti, scheduler);
  const formattedText = useMemo(() => formatUserChoiceReply(questions, st.selections, st.customTexts), [questions, st.selections, st.customTexts]);
  const canSubmit = formattedText.trim().length > 0 && !submitting;

  const handleSubmit = useCallback(() => {
    if (!canSubmit) return;
    scheduler.cancel();
    const { answers, customText } = buildAnswersPayload(questions, st.selections, st.customTexts);
    void onSubmit({ answers, ...(customText ? { customText } : {}), formattedText });
  }, [canSubmit, scheduler, questions, st.selections, st.customTexts, onSubmit, formattedText]);

  const advanceOrSubmit = useCallback(() => {
    if (st.stepIdx < questions.length - 1) actions.goNext();
    else handleSubmit();
  }, [st.stepIdx, questions.length, actions, handleSubmit]);

  const isPaneFocused = useSplitPaneFocus();
  useAskCardHotkeys({
    enabled: Boolean(enableHotkeys && isPaneFocused && current && !submitting && !st.collapsed),
    options: currentOptions,
    hasSelection: Boolean(st.selections[st.stepIdx]?.length),
    customIsOpen,
    focusedIdx: st.focusedIdx,
    setFocusedIdx: st.setFocusedIdx,
    onPickOption: actions.toggleOption,
    onActivateCustom: actions.activateCustom,
    onEnter: advanceOrSubmit,
    onSkip: () => void onSkip(),
  });

  return {
    stepIdx: st.stepIdx, setStepIdx: st.setStepIdx, selections: st.selections,
    customTexts: st.customTexts, setCustomTexts: st.setCustomTexts, customOpen: st.customOpen,
    focusedIdx: st.focusedIdx, setFocusedIdx: st.setFocusedIdx, collapsed: st.collapsed,
    customInputRef: st.customInputRef, current, isMulti, formattedText, canSubmit,
    handleSubmit, advanceOrSubmit, ...actions,
  };
}
