/**
 * Purpose: Visual mcp.json server list editor supporting both stdio (command + args + cwd) and HTTP (url + warmup) entries.
 * Context: Embedded inside PartnerEditorDrawer so operators can add/edit/remove partner MCP servers without raw JSON errors.
 * Exports/Usage: Export PartnerMcpEditor and PartnerMcpEditorProps.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./partnerEditorModel.ts.
 */
import { Globe, Plus, Terminal, Trash2 } from 'lucide-react';
import {
  Badge,
  Button,
  Input,
  SegmentedControl,
  Switch,
  type SegmentedOption,
} from '../../components/ui/index.ts';
import { createMcpDraftRow, type McpServerDraftRow } from './partnerEditorModel.ts';

export interface PartnerMcpEditorProps {
  rows: readonly McpServerDraftRow[];
  readOnly?: boolean;
  onChange: (nextRows: McpServerDraftRow[]) => void;
}

const MCP_TYPE_OPTIONS: readonly SegmentedOption<'stdio' | 'http'>[] = [
  { value: 'stdio', label: 'stdio 进程' },
  { value: 'http', label: 'HTTP 远端' },
];

function McpTransportFields({
  row,
  readOnly,
  onUpdate,
}: {
  row: McpServerDraftRow;
  readOnly: boolean;
  onUpdate: (patch: Partial<McpServerDraftRow>) => void;
}) {
  if (row.type === 'stdio') {
    return (
      <div className="mbot-mcp-row__fields">
        <Input size="sm" value={row.command} disabled={readOnly} leading={<Terminal size={13} style={{ color: 'var(--text-tertiary)' }} />} onChange={(e) => onUpdate({ command: e.target.value })} placeholder="启动命令 (例如 npx 或 node)" aria-label="MCP 启动命令" />
        <Input size="sm" value={row.argsText} disabled={readOnly} onChange={(e) => onUpdate({ argsText: e.target.value })} placeholder="启动参数，空格分隔 (例如 -y @modelcontextprotocol/server-filesystem .)" aria-label="MCP 启动参数" />
      </div>
    );
  }
  return (
    <div className="mbot-mcp-row__http">
      <div className="mbot-mcp-row__url">
        <Input size="sm" value={row.url} disabled={readOnly} leading={<Globe size={13} style={{ color: 'var(--text-tertiary)' }} />} onChange={(e) => onUpdate({ url: e.target.value })} placeholder="HTTP/SSE 地址 (例如 http://127.0.0.1:8787/mcp)" aria-label="MCP HTTP URL" />
      </div>
      <label className="mbot-mcp-row__warmup">
        <Switch checked={row.warmup} disabled={readOnly} aria-label="连接预热" onCheckedChange={(checked) => onUpdate({ warmup: checked })} />
        <span>启动预热</span>
      </label>
    </div>
  );
}

function McpRowItem({
  row,
  readOnly,
  onUpdate,
  onRemove,
}: {
  row: McpServerDraftRow;
  readOnly: boolean;
  onUpdate: (patch: Partial<McpServerDraftRow>) => void;
  onRemove: () => void;
}) {
  return (
    <div className="mbot-mcp-row">
      <div className="mbot-mcp-row__top">
        <div className="mbot-mcp-row__name">
          <Input size="sm" value={row.name} disabled={readOnly} onChange={(e) => onUpdate({ name: e.target.value })} placeholder="服务标识 (例如 docs-mcp)" aria-label="MCP 服务名称" />
        </div>
        <SegmentedControl size="xs" ariaLabel="MCP 传输类型" options={MCP_TYPE_OPTIONS} value={row.type} onChange={(nextType) => { if (!readOnly) onUpdate({ type: nextType }); }} />
        {!readOnly ? (
          <Button variant="ghost" size="xs" iconOnly aria-label={`移除 MCP 服务 ${row.name}`} onClick={onRemove}><Trash2 size={13} /></Button>
        ) : null}
      </div>
      <McpTransportFields row={row} readOnly={readOnly} onUpdate={onUpdate} />
    </div>
  );
}

export function PartnerMcpEditor({ rows, readOnly = false, onChange }: PartnerMcpEditorProps) {
  const updateRow = (rowId: string, patch: Partial<McpServerDraftRow>): void =>
    onChange(rows.map((item) => (item.rowId === rowId ? { ...item, ...patch } : item)));
  const removeRow = (rowId: string): void => onChange(rows.filter((item) => item.rowId !== rowId));
  const appendRow = (type: 'stdio' | 'http'): void => onChange([...rows, createMcpDraftRow(type, rows.length + 1)]);

  return (
    <section className="mbot-pedit-section" aria-label="MCP 服务配置">
      <div className="mbot-pedit-section__head">
        <div className="mbot-pedit-section__title-wrap">
          <span className="mbot-pedit-section__title">MCP 服务挂载 (mcp.json)</span>
          <Badge tone="outline" size="xs" mono>{rows.length}</Badge>
        </div>
        {!readOnly ? (
          <div className="mbot-pedit-section__btns">
            <Button type="button" variant="secondary" size="xs" onClick={() => appendRow('stdio')}><Plus size={12} /><span>stdio 服务</span></Button>
            <Button type="button" variant="secondary" size="xs" onClick={() => appendRow('http')}><Plus size={12} /><span>HTTP 服务</span></Button>
          </div>
        ) : null}
      </div>
      {rows.length === 0 ? (
        <div className="mbot-mcp-empty">当前未挂载专属 MCP 服务；点击上方按钮可添加进程型 stdio 或远端 HTTP 服务。</div>
      ) : (
        <div className="mbot-mcp-list">
          {rows.map((row) => <McpRowItem key={row.rowId} row={row} readOnly={readOnly} onUpdate={(p) => updateRow(row.rowId, p)} onRemove={() => removeRow(row.rowId)} />)}
        </div>
      )}
    </section>
  );
}
