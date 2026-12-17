/**
 * Purpose: Create/Edit Dialog for Scheduled Routines supporting 3-mode destination, UnifiedModelSelector, cron/interval, and script mode.
 * Context: Invoked by RoutinesView; delegates destination & model controls to RoutineDestinationAndModelFields to stay <= 420 lines.
 * Exports/Usage: Export RoutineFormDialog and RoutineFormDialogProps from './RoutineFormDialog.tsx'.
 * Prerequisites: React 19, ../../components/ui/index.ts, ./routineFormatters.ts, ./RoutineDestinationAndModelFields.tsx, ../../types/index.ts.
 */
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Button,
  Dialog,
  Input,
  SegmentedControl,
  Switch,
  Textarea,
  type SegmentedOption,
} from '../../components/ui/index.ts';
import { getEffectiveUiLocale, i18n } from '../../i18n/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import type {
  ConversationRecord,
  CreateRoutineInput,
  RegisteredPartnerRecord,
  RoutineExecutionMode,
  RoutineRecord,
  RoutineScriptConfig,
  ScheduleKind,
  TopicThreadRecord,
  UpdateRoutineInput,
} from '../../types/index.ts';
import { filterSelectablePartners } from '../partners/partnerVisibility.ts';
import {
  RoutineDestinationSection,
  RoutinePartnerAndModelRow,
} from './RoutineDestinationAndModelFields.tsx';
import {
  CRON_PRESETS,
  buildRoutineFormInitial,
  computeIntervalMs,
  type IntervalUnit,
  type RoutineFormState,
} from './routineFormatters.ts';

export interface RoutineFormDialogProps {
  open: boolean;
  editingRoutine: RoutineRecord | null;
  partners: readonly RegisteredPartnerRecord[];
  conversations: readonly ConversationRecord[];
  threadsByConv: Record<string, TopicThreadRecord[]>;
  onClose: () => void;
  onCreate: (input: CreateRoutineInput) => Promise<void>;
  onUpdate: (routineId: string, patch: UpdateRoutineInput) => Promise<void>;
}

interface DialogRoutineFormState extends RoutineFormState {
  executionMode: RoutineExecutionMode;
  scriptCommand: string;
  scriptTimeoutMs: string;
  escalateOnNonZero: boolean;
  escalatePattern: string;
}

function buildDialogFormInitial(
  routine: RoutineRecord | null,
  partners: readonly RegisteredPartnerRecord[],
  conversations: readonly ConversationRecord[],
  defaultCwd: string,
): DialogRoutineFormState {
  const base = buildRoutineFormInitial(routine, partners, conversations, defaultCwd);
  const cfg = routine?.scriptConfig;
  return {
    ...base,
    executionMode: routine?.executionMode === 'script' ? 'script' : 'llm',
    scriptCommand: cfg?.command ?? '',
    scriptTimeoutMs: cfg?.timeoutMs ? String(cfg.timeoutMs) : '',
    escalateOnNonZero: cfg?.escalateOnNonZero !== false,
    escalatePattern: cfg?.escalatePattern ?? '',
  };
}

function parseOptionalTimeoutMs(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < 100 || num > 300_000) return NaN;
  return num;
}

function validateSchedulePart(form: DialogRoutineFormState): string | null {
  if (form.scheduleKind === 'cron') {
    const fields = form.cronExpr.trim().split(/\s+/).filter(Boolean);
    return fields.length === 5 ? null : i18n.t('routines:routines.validation.cronFields');
  }
  return computeIntervalMs(form) ? null : i18n.t('routines:routines.validation.invalidInterval');
}

function validateDialogForm(form: DialogRoutineFormState): string | null {
  if (form.name.trim().length === 0) return i18n.t('routines:routines.validation.missingName');
  if (form.partnerId.trim().length === 0) return i18n.t('routines:routines.validation.missingPartner');
  if (form.runMode === 'bound' && form.conversationId.trim().length === 0) return i18n.t('routines:routines.validation.missingConversation');
  if (form.executionMode === 'script') {
    if (form.scriptCommand.trim().length === 0) return i18n.t('routines:routines.validation.missingScriptCommand');
    if (Number.isNaN(parseOptionalTimeoutMs(form.scriptTimeoutMs))) {
      return i18n.t('routines:routines.validation.invalidScriptTimeout');
    }
    return validateSchedulePart(form);
  }
  if (form.prompt.trim().length === 0) return i18n.t('routines:routines.validation.missingPrompt');
  return validateSchedulePart(form);
}

function buildScriptConfigPayload(form: DialogRoutineFormState): RoutineScriptConfig | undefined {
  if (form.executionMode !== 'script') return undefined;
  const timeoutMs = parseOptionalTimeoutMs(form.scriptTimeoutMs);
  const pattern = form.escalatePattern.trim();
  return {
    command: form.scriptCommand.trim(),
    ...(typeof timeoutMs === 'number' && !Number.isNaN(timeoutMs) ? { timeoutMs } : {}),
    escalateOnNonZero: form.escalateOnNonZero,
    ...(pattern ? { escalatePattern: pattern } : {}),
  };
}

function ScheduleIntervalControls({ form, onPatch }: { form: RoutineFormState; onPatch: (patch: Partial<RoutineFormState>) => void }) {
  const { t } = useTranslation('routines');
  const intervalUnitOptions: readonly SegmentedOption<IntervalUnit>[] = [
    { value: 'minutes', label: t('routines.form.intervalUnitMinutes') },
    { value: 'ms', label: t('routines.form.intervalUnitMs') },
  ];
  const intervalMs = computeIntervalMs(form);
  const formattedInterval = intervalMs ? intervalMs.toLocaleString(getEffectiveUiLocale()) : '';
  return (
    <div className="mbot-routine-field__row">
      <Input size="sm" type="number" min={1} placeholder={form.intervalUnit === 'minutes' ? '15' : '60000'} value={form.intervalValue} onChange={(e) => onPatch({ intervalValue: e.target.value })} />
      <SegmentedControl fullWidth size="sm" ariaLabel={t('routines.form.intervalUnitAria')} options={intervalUnitOptions} value={form.intervalUnit} onChange={(intervalUnit) => onPatch({ intervalUnit })} />
      <span className="mbot-routine-hint" style={{ gridColumn: '1 / -1' }}>
        {intervalMs ? t('routines.form.equivalentInterval', { ms: formattedInterval }) : t('routines.form.positiveIntegerHint')}
      </span>
    </div>
  );
}

function ScheduleSection({ form, onPatch }: { form: RoutineFormState; onPatch: (patch: Partial<RoutineFormState>) => void }) {
  const { t } = useTranslation('routines');
  const scheduleKindOptions: readonly SegmentedOption<ScheduleKind>[] = [
    { value: 'cron', label: t('routines.form.scheduleKindCron') },
    { value: 'interval', label: t('routines.form.scheduleKindInterval') },
  ];
  return (
    <div className="mbot-routine-field">
      <span className="mbot-routine-field__label">{t('routines.form.scheduleLabel')}</span>
      <SegmentedControl fullWidth size="sm" ariaLabel={t('routines.form.scheduleKindAria')} options={scheduleKindOptions} value={form.scheduleKind} onChange={(scheduleKind) => onPatch({ scheduleKind })} />
      {form.scheduleKind === 'cron' ? (
        <>
          <Input size="sm" placeholder={t('routines.form.cronPlaceholder')} value={form.cronExpr} onChange={(e) => onPatch({ cronExpr: e.target.value })} />
          <div className="mbot-routine-presets">
            {CRON_PRESETS.map((preset) => (
              <Button key={preset.expr} variant={form.cronExpr.trim() === preset.expr ? 'primary' : 'secondary'} size="xs" onClick={() => onPatch({ cronExpr: preset.expr })}>
                {preset.label} ({preset.expr})
              </Button>
            ))}
          </div>
          <span className="mbot-routine-hint">{t('routines.form.cronHint')}</span>
        </>
      ) : (
        <ScheduleIntervalControls form={form} onPatch={onPatch} />
      )}
    </div>
  );
}

function ScriptConfigSection(props: {
  form: DialogRoutineFormState;
  onPatch: (patch: Partial<DialogRoutineFormState>) => void;
}) {
  const { t } = useTranslation('routines');
  return (
    <div className="mbot-routine-field">
      <label className="mbot-routine-field">
        <span className="mbot-routine-field__label">{t('routines.form.scriptCommandLabel')}</span>
        <Input size="sm" placeholder={t('routines.form.scriptCommandPlaceholder')} value={props.form.scriptCommand} onChange={(e) => props.onPatch({ scriptCommand: e.target.value })} />
      </label>
      <div className="mbot-routine-field__row">
        <label className="mbot-routine-field">
          <span className="mbot-routine-field__label">{t('routines.form.escalatePatternLabel')}</span>
          <Input size="sm" placeholder={t('routines.form.escalatePatternPlaceholder')} value={props.form.escalatePattern} onChange={(e) => props.onPatch({ escalatePattern: e.target.value })} />
        </label>
        <label className="mbot-routine-field">
          <span className="mbot-routine-field__label">{t('routines.form.scriptTimeoutLabel')}</span>
          <Input size="sm" type="number" min={100} max={300000} placeholder="30000" value={props.form.scriptTimeoutMs} onChange={(e) => props.onPatch({ scriptTimeoutMs: e.target.value })} />
        </label>
      </div>
      <div className="mbot-routine-switches">
        <Switch checked={props.form.escalateOnNonZero} label={t('routines.form.escalateOnNonZeroLabel')} onCheckedChange={(escalateOnNonZero) => props.onPatch({ escalateOnNonZero })} />
      </div>
    </div>
  );
}

function buildDestinationMutationFields(form: DialogRoutineFormState) {
  const isBound = form.runMode === 'bound';
  const modelOverride = form.modelOverride?.trim() || null;
  const targetScope = isBound
    ? { conversationId: form.conversationId, threadId: form.threadId || null }
    : { threadId: null };
  return {
    runMode: form.runMode,
    ...targetScope,
    cwd: isBound ? null : (form.cwd.trim() || null),
    modelOverride,
    effortLevel: modelOverride ? (form.effortLevel ?? null) : null,
  };
}

function buildSharedRoutineMutationFields(form: DialogRoutineFormState) {
  const intervalMs = form.scheduleKind === 'interval' ? computeIntervalMs(form) : undefined;
  const cronExpr = form.scheduleKind === 'cron' ? form.cronExpr.trim() : undefined;
  const scriptConfig = buildScriptConfigPayload(form);
  return {
    name: form.name.trim(),
    partnerId: form.partnerId,
    harness: form.harness,
    ...buildDestinationMutationFields(form),
    prompt: form.prompt.trim(),
    executionMode: form.executionMode,
    ...(scriptConfig ? { scriptConfig } : {}),
    scheduleKind: form.scheduleKind,
    intervalMs,
    cronExpr,
    silentWhenIdle: form.silentWhenIdle,
    persistentSession: form.persistentSession,
  };
}

async function submitRoutineForm(
  form: DialogRoutineFormState,
  editingRoutine: RoutineRecord | null,
  onCreate: (input: CreateRoutineInput) => Promise<void>,
  onUpdate: (routineId: string, patch: UpdateRoutineInput) => Promise<void>,
): Promise<void> {
  const shared = buildSharedRoutineMutationFields(form);
  if (editingRoutine) {
    await onUpdate(editingRoutine.id, shared);
    return;
  }
  await onCreate({ ...shared, enabled: true });
}

function useRoutineDialogState(props: RoutineFormDialogProps, defaultCwd: string) {
  const { open, editingRoutine, partners, conversations, onClose, onCreate, onUpdate } = props;
  const [form, setForm] = useState<DialogRoutineFormState>(() =>
    buildDialogFormInitial(editingRoutine, partners, conversations, defaultCwd),
  );
  const [modelTouched, setModelTouched] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setForm(buildDialogFormInitial(editingRoutine, partners, conversations, defaultCwd));
    setModelTouched(false);
    setFormError(null);
  }, [open, editingRoutine, partners, conversations, defaultCwd]);

  const patchForm = (patch: Partial<DialogRoutineFormState>): void => setForm((prev) => ({ ...prev, ...patch }));
  const handleSubmit = async (): Promise<void> => {
    const err = validateDialogForm(form);
    if (err) { setFormError(err); return; }
    setSubmitting(true);
    setFormError(null);
    try {
      await submitRoutineForm(form, editingRoutine, onCreate, onUpdate);
      onClose();
    } catch (error) {
      setFormError(error instanceof Error ? error.message : i18n.t('routines:routines.feedback.saveFailed'));
    } finally {
      setSubmitting(false);
    }
  };
  return { form, modelTouched, setModelTouched, submitting, formError, patchForm, handleSubmit };
}

function RoutineFormFields(props: {
  form: DialogRoutineFormState;
  partners: readonly RegisteredPartnerRecord[];
  conversations: readonly ConversationRecord[];
  threadsByConv: Record<string, TopicThreadRecord[]>;
  defaultCwd: string;
  modelTouched: boolean;
  formError: string | null;
  onPatch: (patch: Partial<DialogRoutineFormState>) => void;
  onTouchModel: () => void;
}) {
  const { t } = useTranslation('routines');
  const executionModeOptions: readonly SegmentedOption<RoutineExecutionMode>[] = [
    { value: 'llm', label: t('routines.form.executionModeLlm') },
    { value: 'script', label: t('routines.form.executionModeScript') },
  ];
  const isScript = props.form.executionMode === 'script';
  return (
    <div className="mbot-routine-form">
      <label className="mbot-routine-field">
        <span className="mbot-routine-field__label">{t('routines.form.nameLabel')}</span>
        <Input size="md" placeholder={t('routines.form.namePlaceholder')} value={props.form.name} onChange={(e) => props.onPatch({ name: e.target.value })} />
      </label>
      <div className="mbot-routine-field">
        <span className="mbot-routine-field__label">{t('routines.form.executionModeLabel')}</span>
        <SegmentedControl fullWidth size="sm" ariaLabel={t('routines.form.executionModeAria')} options={executionModeOptions} value={props.form.executionMode} onChange={(executionMode) => props.onPatch({ executionMode })} />
      </div>
      <RoutinePartnerAndModelRow form={props.form} partners={props.partners} modelTouched={props.modelTouched} onPatch={props.onPatch} onTouchModel={props.onTouchModel} />
      <RoutineDestinationSection form={props.form} conversations={props.conversations} threadsByConv={props.threadsByConv} defaultCwd={props.defaultCwd} onPatch={props.onPatch} />
      <ScheduleSection form={props.form} onPatch={props.onPatch} />
      {isScript ? <ScriptConfigSection form={props.form} onPatch={props.onPatch} /> : null}
      <label className="mbot-routine-field">
        <span className="mbot-routine-field__label">{isScript ? t('routines.form.scriptPromptLabel') : t('routines.form.llmPromptLabel')}</span>
        <Textarea rows={3} placeholder={isScript ? t('routines.form.scriptPromptPlaceholder') : t('routines.form.llmPromptPlaceholder')} value={props.form.prompt} onChange={(e) => props.onPatch({ prompt: e.target.value })} />
      </label>
      <div className="mbot-routine-switches">
        <Switch checked={props.form.silentWhenIdle} label={t('routines.form.silentWhenIdleLabel')} onCheckedChange={(silentWhenIdle) => props.onPatch({ silentWhenIdle })} />
        <Switch checked={props.form.persistentSession} label={t('routines.form.persistentSessionLabel')} onCheckedChange={(persistentSession) => props.onPatch({ persistentSession })} />
      </div>
      {props.formError ? <div className="mbot-routine-card__feedback mbot-routine-card__feedback--error" role="alert">{props.formError}</div> : null}
    </div>
  );
}

export function RoutineFormDialog(props: RoutineFormDialogProps) {
  const { t } = useTranslation(['routines', 'common']);
  const isEditing = props.editingRoutine !== null;
  const defaultCwd = useDaemonStore((s) => s.settings.defaultCwd);
  const selectablePartners = useMemo(() => filterSelectablePartners(props.partners), [props.partners]);
  const state = useRoutineDialogState({ ...props, partners: selectablePartners }, defaultCwd);

  return (
    <Dialog
      open={props.open}
      onClose={() => { if (!state.submitting) props.onClose(); }}
      maxWidth="lg"
      title={isEditing ? t('routines.form.editTitle') : t('routines.form.createTitle')}
      description={isEditing ? t('routines.form.editDescription') : t('routines.form.createDescription')}
      footer={
        <>
          <Button variant="secondary" size="md" disabled={state.submitting} onClick={props.onClose}>{t('common:cancel')}</Button>
          <Button variant="cta" size="md" loading={state.submitting} onClick={() => void state.handleSubmit()}>
            {isEditing ? t('routines.form.saveChanges') : t('routines.form.createRoutine')}
          </Button>
        </>
      }
    >
      <RoutineFormFields
        form={state.form}
        partners={selectablePartners}
        conversations={props.conversations}
        threadsByConv={props.threadsByConv}
        defaultCwd={defaultCwd}
        modelTouched={state.modelTouched}
        formError={state.formError}
        onPatch={state.patchForm}
        onTouchModel={() => state.setModelTouched(true)}
      />
    </Dialog>
  );
}
