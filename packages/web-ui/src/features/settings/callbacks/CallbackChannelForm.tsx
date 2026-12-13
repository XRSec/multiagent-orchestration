/**
 * Purpose: Inline add/edit form for custom Webhook and isolated callback-only MCP channels.
 * Context: Rendered inside ExtensibleCallbackChannelsCard when adding or editing a callback channel.
 * Exports/Usage: Export CallbackChannelForm from './CallbackChannelForm.tsx'.
 * Prerequisites: React 19, ../../../components/ui/index.ts, ./callbackChannelFormModel.ts.
 */
import { Button, Input, SegmentedControl, Switch, Textarea } from '../../../components/ui/index.ts';
import type { ChannelFormDraft } from './callbackChannelFormModel.ts';

export interface CallbackChannelFormProps {
  readonly draft: ChannelFormDraft;
  readonly saving: boolean;
  readonly errorMsg: string | null;
  readonly onChange: (next: ChannelFormDraft) => void;
  readonly onSubmit: () => void;
  readonly onCancel: () => void;
}

const KIND_OPTIONS: ReadonlyArray<{ readonly value: 'webhook' | 'mcp'; readonly label: string }> = [
  { value: 'webhook', label: 'Webhook (HTTP POST)' },
  { value: 'mcp', label: '独立 MCP 工具' },
];

const TRANSPORT_OPTIONS: ReadonlyArray<{ readonly value: 'http' | 'stdio'; readonly label: string }> = [
  { value: 'http', label: 'HTTP' },
  { value: 'stdio', label: 'Stdio' },
];

function WebhookFields({
  draft,
  onChange,
}: {
  readonly draft: ChannelFormDraft;
  readonly onChange: (next: ChannelFormDraft) => void;
}) {
  return (
    <>
      <div className="mbot-callbacks-field">
        <label className="mbot-callbacks-field__label" htmlFor="mbot-cb-webhook-url">Webhook URL</label>
        <Input
          id="mbot-cb-webhook-url"
          size="md"
          value={draft.url}
          onChange={(e) => onChange({ ...draft, url: e.target.value })}
          placeholder="https://hooks.example.com/mbot-callback"
          data-testid="channel-webhook-url-input"
        />
      </div>
      <div className="mbot-callbacks-field">
        <label className="mbot-callbacks-field__label" htmlFor="mbot-cb-headers">自定义请求头 JSON（可选）</label>
        <Textarea
          id="mbot-cb-headers"
          rows={2}
          value={draft.headersJson}
          onChange={(e) => onChange({ ...draft, headersJson: e.target.value })}
          placeholder='{"Authorization": "Bearer your-token"}'
          data-testid="channel-headers-input"
        />
      </div>
    </>
  );
}

function McpHttpFields({ draft, onChange }: { readonly draft: ChannelFormDraft; readonly onChange: (next: ChannelFormDraft) => void }) {
  return (
    <>
      <div className="mbot-callbacks-field">
        <label className="mbot-callbacks-field__label" htmlFor="mbot-cb-mcp-url">MCP Server URL</label>
        <Input id="mbot-cb-mcp-url" size="md" value={draft.url} onChange={(e) => onChange({ ...draft, url: e.target.value })} placeholder="http://127.0.0.1:19000/mcp" data-testid="channel-mcp-url-input" />
      </div>
      <div className="mbot-callbacks-field">
        <label className="mbot-callbacks-field__label" htmlFor="mbot-cb-mcp-headers">自定义请求头 JSON（可选）</label>
        <Textarea id="mbot-cb-mcp-headers" rows={2} value={draft.headersJson} onChange={(e) => onChange({ ...draft, headersJson: e.target.value })} placeholder='{"Authorization": "Bearer your-token"}' data-testid="channel-headers-input" />
      </div>
    </>
  );
}

function McpStdioFields({ draft, onChange }: { readonly draft: ChannelFormDraft; readonly onChange: (next: ChannelFormDraft) => void }) {
  return (
    <div className="mbot-callbacks-grid">
      <div className="mbot-callbacks-field">
        <label className="mbot-callbacks-field__label" htmlFor="mbot-cb-mcp-cmd">启动命令 (command)</label>
        <Input id="mbot-cb-mcp-cmd" size="md" value={draft.command} onChange={(e) => onChange({ ...draft, command: e.target.value })} placeholder="node" data-testid="channel-mcp-command-input" />
      </div>
      <div className="mbot-callbacks-field">
        <label className="mbot-callbacks-field__label" htmlFor="mbot-cb-mcp-args">命令参数（空格分隔，可选）</label>
        <Input id="mbot-cb-mcp-args" size="md" value={draft.argsText} onChange={(e) => onChange({ ...draft, argsText: e.target.value })} placeholder="./callback-mcp.mjs --port 9000" data-testid="channel-mcp-args-input" />
      </div>
    </div>
  );
}

function McpTransportFields({ draft, onChange }: { readonly draft: ChannelFormDraft; readonly onChange: (next: ChannelFormDraft) => void }) {
  return draft.transport === 'http' ? <McpHttpFields draft={draft} onChange={onChange} /> : <McpStdioFields draft={draft} onChange={onChange} />;
}

function McpChannelFields({
  draft,
  onChange,
}: {
  readonly draft: ChannelFormDraft;
  readonly onChange: (next: ChannelFormDraft) => void;
}) {
  return (
    <>
      <div className="mbot-callbacks-grid">
        <div className="mbot-callbacks-field">
          <span className="mbot-callbacks-field__label">传输方式</span>
          <SegmentedControl
            size="sm"
            options={TRANSPORT_OPTIONS}
            value={draft.transport}
            ariaLabel="MCP 传输方式"
            onChange={(transport) => onChange({ ...draft, transport })}
          />
        </div>
        <div className="mbot-callbacks-field">
          <label className="mbot-callbacks-field__label" htmlFor="mbot-cb-mcp-tool">工具名称 (toolName)</label>
          <Input
            id="mbot-cb-mcp-tool"
            size="md"
            value={draft.toolName}
            onChange={(e) => onChange({ ...draft, toolName: e.target.value })}
            placeholder="notify_task_done"
            data-testid="channel-mcp-tool-input"
          />
        </div>
      </div>
      <McpTransportFields draft={draft} onChange={onChange} />
      <div className="mbot-callbacks-field">
        <label className="mbot-callbacks-field__label" htmlFor="mbot-cb-mcp-template">
          参数模板 JSON（可选，支持 {'{{summary}}'} / {'{{status}}'} / {'{{conversationId}}'} / {'{{runId}}'} / {'{{label}}'}）
        </label>
        <Textarea
          id="mbot-cb-mcp-template"
          rows={2}
          value={draft.argsTemplateJson}
          onChange={(e) => onChange({ ...draft, argsTemplateJson: e.target.value })}
          placeholder='{"text": "{{summary}}", "status": "{{status}}"}'
          data-testid="channel-mcp-template-input"
        />
      </div>
    </>
  );
}

export function CallbackChannelForm({
  draft,
  saving,
  errorMsg,
  onChange,
  onSubmit,
  onCancel,
}: CallbackChannelFormProps) {
  return (
    <div className="mbot-callbacks-form" data-testid="callback-channel-form">
      <div className="mbot-callbacks-actions">
        <SegmentedControl
          size="sm"
          options={KIND_OPTIONS}
          value={draft.kind}
          ariaLabel="回调通道类型"
          onChange={(kind) => onChange({ ...draft, kind })}
        />
        <Switch
          checked={draft.enabled}
          label="启用此通道"
          ariaLabel="启用此回调通道"
          onCheckedChange={(enabled) => onChange({ ...draft, enabled })}
        />
      </div>
      <div className="mbot-callbacks-field">
        <label className="mbot-callbacks-field__label" htmlFor="mbot-cb-name">通道名称</label>
        <Input
          id="mbot-cb-name"
          size="md"
          value={draft.name}
          onChange={(e) => onChange({ ...draft, name: e.target.value })}
          placeholder="例如 飞书通知 Webhook 或 内部告警 MCP"
          data-testid="channel-name-input"
        />
      </div>
      {draft.kind === 'webhook' ? <WebhookFields draft={draft} onChange={onChange} /> : <McpChannelFields draft={draft} onChange={onChange} />}
      <div className="mbot-callbacks-actions">
        <div>{errorMsg ? <span className="mbot-callbacks-error" role="alert">{errorMsg}</span> : null}</div>
        <div className="mbot-callbacks-actions__btns">
          <Button variant="ghost" size="sm" onClick={onCancel} data-testid="channel-form-cancel-btn">取消</Button>
          <Button variant="cta" size="sm" loading={saving} onClick={onSubmit} data-testid="channel-form-save-btn">
            {draft.editingId ? '保存修改' : '添加通道'}
          </Button>
        </div>
      </div>
    </div>
  );
}
