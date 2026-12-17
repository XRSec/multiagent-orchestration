/**
 * Purpose: Create/Edit Dialog for Scheduled Routines supporting 3-mode destination, UnifiedModelSelector, cron/interval, and script mode.
 * Context: Invoked by RoutinesView; delegates destination & model controls to RoutineDestinationAndModelFields to stay <= 420 lines.
 * Exports/Usage: Export RoutineFormDialog and RoutineFormDialogProps from './RoutineFormDialog.tsx'.
 * Prerequisites: React 19, ../../components/ui/index.ts, ./routineFormatters.ts, ./RoutineDestinationAndModelFields.tsx, ../../types/index.ts.
 */
import { useEffect, useMemo, useState } from 'react';
import {
  Button,
  Dialog,
  Input,
  SegmentedControl,
  Switch,
  Textarea,
  type SegmentedOption,
} from '../../components/ui/index.ts';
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

const SCHEDULE_KIND_OPTIONS: readonly SegmentedOption<ScheduleKind>[] = [
  { value: 'cron', label: 'Cron 表达式' },
  { value: 'interval', label: '固定间隔' },
];

const INTERVAL_UNIT_OPTIONS: readonly SegmentedOption<IntervalUnit>[] = [
  { value: 'minutes', label: '分钟' },
  { value: 'ms', label: '毫秒 (ms)' },
];

const EXECUTION_MODE_OPTIONS: readonly SegmentedOption<RoutineExecutionMode>[] = [
  { value: 'llm', label: 'LLM 伙伴' },
  { value: 'script', label: '脚本巡检' },
];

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
    return fields.length === 5 ? null : 'Cron 表达式须包含 5 个字段（分 时 日 月 周）。';
  }
  return computeIntervalMs(form) ? null : '请输入大于 0 的有效轮询间隔。';
}

function validateDialogForm(form: DialogRoutineFormState): string | null {
  if (form.name.trim().length === 0) return '请输入任务名称。';
  if (form.partnerId.trim().length === 0) return '请选择执行伙伴。';
  if (form.runMode === 'bound' && form.conversationId.trim().length === 0) return '请选择目标会话。';
  if (form.executionMode === 'script') {
    if (form.scriptCommand.trim().length === 0) return '请输入巡检脚本命令。';
    if (Number.isNaN(parseOptionalTimeoutMs(form.scriptTimeoutMs))) {
      return '脚本超时须为 100 - 300000 之间的整数毫秒。';
    }
    return validateSchedulePart(form);
  }
  if (form.prompt.trim().length === 0) return '请输入定时任务 Prompt。';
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

function ScheduleSection({
  form,
  onPatch,
}: {
  form: RoutineFormState;
  onPatch: (patch: Partial<RoutineFormState>) => void;
}) {
  const intervalMs = computeIntervalMs(form);
  return (
    <div className="mbot-routine-field">
      <span className="mbot-routine-field__label">触发周期</span>
      <SegmentedControl
        fullWidth
        size="sm"
        ariaLabel="触发周期类型"
        options={SCHEDULE_KIND_OPTIONS}
        value={form.scheduleKind}
        onChange={(scheduleKind) => onPatch({ scheduleKind })}
      />
      {form.scheduleKind === 'cron' ? (
        <>
          <Input size="sm" placeholder="例如 */15 * * * *" value={form.cronExpr} onChange={(e) => onPatch({ cronExpr: e.target.value })} />
          <div className="mbot-routine-presets">
            {CRON_PRESETS.map((preset) => (
              <Button key={preset.expr} variant={form.cronExpr.trim() === preset.expr ? 'primary' : 'secondary'} size="xs" onClick={() => onPatch({ cronExpr: preset.expr })}>
                {preset.label} ({preset.expr})
              </Button>
            ))}
          </div>
          <span className="mbot-routine-hint">按本机系统时区触发（5 位 Cron：分 时 日 月 周）</span>
        </>
      ) : (
        <div className="mbot-routine-field__row">
          <Input size="sm" type="number" min={1} placeholder={form.intervalUnit === 'minutes' ? '15' : '60000'} value={form.intervalValue} onChange={(e) => onPatch({ intervalValue: e.target.value })} />
          <SegmentedControl fullWidth size="sm" ariaLabel="间隔时间单位" options={INTERVAL_UNIT_OPTIONS} value={form.intervalUnit} onChange={(intervalUnit) => onPatch({ intervalUnit })} />
          <span className="mbot-routine-hint" style={{ gridColumn: '1 / -1' }}>
            {intervalMs ? `等效间隔: ${intervalMs.toLocaleString()} ms` : '请输入正整数间隔。'}
          </span>
        </div>
      )}
    </div>
  );
}

function ScriptConfigSection(props: {
  form: DialogRoutineFormState;
  onPatch: (patch: Partial<DialogRoutineFormState>) => void;
}) {
  return (
    <div className="mbot-routine-field">
      <label className="mbot-routine-field">
        <span className="mbot-routine-field__label">巡检脚本命令 (cwd 下执行)</span>
        <Input size="sm" placeholder="例如 git status --porcelain || exit 1" value={props.form.scriptCommand} onChange={(e) => props.onPatch({ scriptCommand: e.target.value })} />
      </label>
      <div className="mbot-routine-field__row">
        <label className="mbot-routine-field">
          <span className="mbot-routine-field__label">告警正则 / 关键词 (可选)</span>
          <Input size="sm" placeholder="例如 ERROR|CRITICAL" value={props.form.escalatePattern} onChange={(e) => props.onPatch({ escalatePattern: e.target.value })} />
        </label>
        <label className="mbot-routine-field">
          <span className="mbot-routine-field__label">脚本超时 (ms，默认 30000)</span>
          <Input size="sm" type="number" min={100} max={300000} placeholder="30000" value={props.form.scriptTimeoutMs} onChange={(e) => props.onPatch({ scriptTimeoutMs: e.target.value })} />
        </label>
      </div>
      <div className="mbot-routine-switches">
        <Switch checked={props.form.escalateOnNonZero} label="非零退出码时唤醒伙伴 (escalateOnNonZero)" onCheckedChange={(escalateOnNonZero) => props.onPatch({ escalateOnNonZero })} />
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
      setFormError(error instanceof Error ? error.message : '保存定时任务失败。');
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
  const isScript = props.form.executionMode === 'script';
  return (
    <div className="mbot-routine-form">
      <label className="mbot-routine-field">
        <span className="mbot-routine-field__label">任务名称</span>
        <Input size="md" placeholder="例如 每日巡检仓库状态" value={props.form.name} onChange={(e) => props.onPatch({ name: e.target.value })} />
      </label>
      <div className="mbot-routine-field">
        <span className="mbot-routine-field__label">执行模式</span>
        <SegmentedControl fullWidth size="sm" ariaLabel="选择任务执行模式" options={EXECUTION_MODE_OPTIONS} value={props.form.executionMode} onChange={(executionMode) => props.onPatch({ executionMode })} />
      </div>
      <RoutinePartnerAndModelRow form={props.form} partners={props.partners} modelTouched={props.modelTouched} onPatch={props.onPatch} onTouchModel={props.onTouchModel} />
      <RoutineDestinationSection form={props.form} conversations={props.conversations} threadsByConv={props.threadsByConv} defaultCwd={props.defaultCwd} onPatch={props.onPatch} />
      <ScheduleSection form={props.form} onPatch={props.onPatch} />
      {isScript ? <ScriptConfigSection form={props.form} onPatch={props.onPatch} /> : null}
      <label className="mbot-routine-field">
        <span className="mbot-routine-field__label">{isScript ? '异常时唤醒伙伴的指令' : '任务提示词 (Prompt)'}</span>
        <Textarea rows={3} placeholder={isScript ? '可选：脚本失败或命中告警时附带发送给伙伴的说明...' : '输入每次触发时发送给伙伴的指令内容...'} value={props.form.prompt} onChange={(e) => props.onPatch({ prompt: e.target.value })} />
      </label>
      <div className="mbot-routine-switches">
        <Switch checked={props.form.silentWhenIdle} label="空闲时静默跳过 (silentWhenIdle)" onCheckedChange={(silentWhenIdle) => props.onPatch({ silentWhenIdle })} />
        <Switch checked={props.form.persistentSession} label="持久化上下文会话 (persistentSession)" onCheckedChange={(persistentSession) => props.onPatch({ persistentSession })} />
      </div>
      {props.formError ? <div className="mbot-routine-card__feedback mbot-routine-card__feedback--error" role="alert">{props.formError}</div> : null}
    </div>
  );
}

export function RoutineFormDialog(props: RoutineFormDialogProps) {
  const isEditing = props.editingRoutine !== null;
  const defaultCwd = useDaemonStore((s) => s.settings.defaultCwd);
  const selectablePartners = useMemo(() => filterSelectablePartners(props.partners), [props.partners]);
  const state = useRoutineDialogState({ ...props, partners: selectablePartners }, defaultCwd);

  return (
    <Dialog
      open={props.open}
      onClose={() => { if (!state.submitting) props.onClose(); }}
      maxWidth="lg"
      title={isEditing ? '编辑定时任务' : '新建定时任务'}
      description={isEditing ? '调整执行伙伴、运行会话位置、模型与调度周期。' : '配置伙伴按周期向指定会话或专属工作区派发任务。'}
      footer={
        <>
          <Button variant="secondary" size="md" disabled={state.submitting} onClick={props.onClose}>取消</Button>
          <Button variant="cta" size="md" loading={state.submitting} onClick={() => void state.handleSubmit()}>
            {isEditing ? '保存修改' : '创建任务'}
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
