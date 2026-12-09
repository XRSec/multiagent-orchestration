/**
 * Purpose: Tiered idle session release and LRU resident cap settings card for GeneralSettingsSection.
 * Context: Configures primaryMinutes, automatedMinutes, companionMinutes, and maxIdleResident with custom backend fallback options.
 * Exports/Usage: Export IdleReleaseSettingsCard, IDLE_RELEASE_FIELDS, and buildIdleReleaseSelectOptions.
 * Prerequisites: React 19, lucide-react, ../../types/index.ts.
 */
import type { CSSProperties } from 'react';
import { Bot, Layers, MessageSquare, Sparkles } from 'lucide-react';
import type { IdleReleaseSettings } from '../../types/index.ts';

export interface IdleReleaseSelectOption {
  readonly value: number;
  readonly label: string;
}

export interface IdleReleaseFieldConfig {
  readonly key: keyof IdleReleaseSettings;
  readonly title: string;
  readonly desc: string;
  readonly customSuffix: string;
  readonly options: readonly IdleReleaseSelectOption[];
}

export const IDLE_RELEASE_FIELDS: readonly IdleReleaseFieldConfig[] = [
  {
    key: 'primaryMinutes',
    title: '人工对话空闲释放',
    desc: '人工发起的主会话静默超时后自动释放后台进程',
    customSuffix: ' 分钟（自定义）',
    options: [
      { value: 5, label: '5 分钟' },
      { value: 15, label: '15 分钟（推荐）' },
      { value: 30, label: '30 分钟' },
      { value: 60, label: '60 分钟' },
      { value: 90, label: '90 分钟' },
      { value: 0, label: '永不自动释放 (0)' },
    ],
  },
  {
    key: 'automatedMinutes',
    title: '自动化 / MCP 对话空闲释放',
    desc: '定时任务、MCP 或非人工触发会话的空闲释放阈值',
    customSuffix: ' 分钟（自定义）',
    options: [
      { value: 2, label: '2 分钟' },
      { value: 3, label: '3 分钟（推荐）' },
      { value: 5, label: '5 分钟' },
      { value: 15, label: '15 分钟' },
      { value: 0, label: '永不 (0)' },
    ],
  },
  {
    key: 'companionMinutes',
    title: '1:1 伴生理解空闲释放',
    desc: '伴生蒸馏子会话空闲后关闭进程并保留 Token 水位',
    customSuffix: ' 分钟（自定义）',
    options: [
      { value: 3, label: '3 分钟' },
      { value: 5, label: '5 分钟（推荐）' },
      { value: 10, label: '10 分钟' },
      { value: 30, label: '30 分钟' },
      { value: 0, label: '永不 (0)' },
    ],
  },
  {
    key: 'maxIdleResident',
    title: '常驻空闲进程上限 (LRU)',
    desc: '超过上限时按最近最少使用顺序淘汰空闲 ≥5 分钟的进程',
    customSuffix: '（自定义）',
    options: [
      { value: 4, label: '4' },
      { value: 8, label: '8（推荐）' },
      { value: 12, label: '12' },
      { value: 16, label: '16' },
      { value: 0, label: '不限制 (0)' },
    ],
  },
];

const FIELD_ICONS: Readonly<Record<keyof IdleReleaseSettings, typeof MessageSquare>> = {
  primaryMinutes: MessageSquare,
  automatedMinutes: Bot,
  companionMinutes: Sparkles,
  maxIdleResident: Layers,
};

const SELECT_STYLE: CSSProperties = {
  height: 30,
  minWidth: 164,
  padding: '0 10px',
  borderRadius: 'var(--radius-composer)',
  border: '1px solid var(--border-subtle)',
  backgroundColor: 'var(--bg-surface)',
  color: 'var(--text-primary)',
  fontSize: 12.5,
  fontWeight: 500,
  cursor: 'pointer',
  flexShrink: 0,
};

export function buildIdleReleaseSelectOptions(
  field: IdleReleaseFieldConfig,
  currentValue: number,
): readonly IdleReleaseSelectOption[] {
  if (field.options.some((opt) => opt.value === currentValue)) {
    return field.options;
  }
  const customOpt: IdleReleaseSelectOption = {
    value: currentValue,
    label: `${currentValue}${field.customSuffix}`,
  };
  return [customOpt, ...field.options];
}

function IdleReleaseFieldRow({
  field,
  value,
  disabled,
  onSelect,
}: {
  readonly field: IdleReleaseFieldConfig;
  readonly value: number;
  readonly disabled?: boolean;
  readonly onSelect: (nextValue: number) => void;
}) {
  const Icon = FIELD_ICONS[field.key];
  const options = buildIdleReleaseSelectOptions(field, value);

  return (
    <label className="mbot-shortcut-row">
      <div className="mbot-shortcut-row__left">
        <span className="mbot-shortcut-row__icon">
          <Icon size={15} />
        </span>
        <div className="mbot-shortcut-row__text">
          <span className="mbot-shortcut-row__title">{field.title}</span>
          <span className="mbot-shortcut-row__desc">{field.desc}</span>
        </div>
      </div>
      <select
        style={SELECT_STYLE}
        aria-label={field.title}
        value={String(value)}
        disabled={disabled}
        onChange={(ev) => onSelect(Number(ev.target.value))}
      >
        {options.map((opt) => (
          <option key={opt.value} value={String(opt.value)}>
            {opt.label}
          </option>
        ))}
      </select>
    </label>
  );
}

export interface IdleReleaseSettingsCardProps {
  readonly idleRelease: IdleReleaseSettings;
  readonly disabled?: boolean;
  readonly embedded?: boolean;
  readonly onUpdate: (patch: Partial<IdleReleaseSettings>) => void;
}

export function IdleReleaseSettingsCard({
  idleRelease,
  disabled,
  embedded = false,
  onUpdate,
}: IdleReleaseSettingsCardProps) {
  const rows = (
    <div className="mbot-shortcut-rows">
      {IDLE_RELEASE_FIELDS.map((field) => (
        <IdleReleaseFieldRow
          key={field.key}
          field={field}
          value={idleRelease[field.key]}
          disabled={disabled}
          onSelect={(nextValue) => onUpdate({ [field.key]: nextValue })}
        />
      ))}
    </div>
  );

  if (embedded) return rows;

  return (
    <section className="mbot-settings-card" aria-label="空闲会话回收">
      <div className="mbot-settings-card__head">
        <div>
          <h3 className="mbot-settings-card__title">空闲会话回收</h3>
          <p className="mbot-settings-card__desc">
            释放仅关闭后台空闲进程以节省内存，不丢失历史；下次发消息自动 Resume 续接。
          </p>
        </div>
      </div>
      {rows}
    </section>
  );
}
