/**
 * Purpose: Visual mcp.json server list editor supporting both stdio (command + args + cwd) and HTTP (url + warmup) entries.
 * Context: Embedded inside PartnerEditorDrawer so operators can add/edit/remove partner MCP servers without raw JSON errors.
 * Exports/Usage: Export PartnerMcpEditor and PartnerMcpEditorProps.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./partnerEditorModel.ts.
 */
import { useTranslation } from 'react-i18next';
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

function McpTransportFields({
  row,
  readOnly,
  onUpdate,
}: {
  row: McpServerDraftRow;
  readOnly: boolean;
  onUpdate: (patch: Partial<McpServerDraftRow>) => void;
}) {
  const { t } = useTranslation('partners');
  if (row.type === 'stdio') {
    return (
      <div className="mbot-mcp-row__fields">
        <Input size="sm" value={row.command} disabled={readOnly} leading={<Terminal size={13} style={{ color: 'var(--text-tertiary)' }} />} onChange={(e) => onUpdate({ command: e.target.value })} placeholder={t('mcp.commandPlaceholder')} aria-label={t('mcp.commandAria')} />
        <Input size="sm" value={row.argsText} disabled={readOnly} onChange={(e) => onUpdate({ argsText: e.target.value })} placeholder={t('mcp.argsPlaceholder')} aria-label={t('mcp.argsAria')} />
      </div>
    );
  }
  return (
    <div className="mbot-mcp-row__http">
      <div className="mbot-mcp-row__url">
        <Input size="sm" value={row.url} disabled={readOnly} leading={<Globe size={13} style={{ color: 'var(--text-tertiary)' }} />} onChange={(e) => onUpdate({ url: e.target.value })} placeholder={t('mcp.urlPlaceholder')} aria-label={t('mcp.urlAria')} />
      </div>
      <label className="mbot-mcp-row__warmup">
        <Switch checked={row.warmup} disabled={readOnly} ariaLabel={t('mcp.warmupAria')} onCheckedChange={(checked) => onUpdate({ warmup: checked })} />
        <span>{t('mcp.warmupLabel')}</span>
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
  const { t } = useTranslation('partners');
  const mcpTypeOptions: readonly SegmentedOption<'stdio' | 'http'>[] = [
    { value: 'stdio', label: t('mcp.typeStdio') },
    { value: 'http', label: t('mcp.typeHttp') },
  ];
  return (
    <div className="mbot-mcp-row">
      <div className="mbot-mcp-row__top">
        <div className="mbot-mcp-row__name">
          <Input size="sm" value={row.name} disabled={readOnly} onChange={(e) => onUpdate({ name: e.target.value })} placeholder={t('mcp.namePlaceholder')} aria-label={t('mcp.nameAria')} />
        </div>
        <SegmentedControl size="xs" ariaLabel={t('mcp.transportAria')} options={mcpTypeOptions} value={row.type} onChange={(nextType) => { if (!readOnly) onUpdate({ type: nextType }); }} />
        {!readOnly ? (
          <Button variant="ghost" size="xs" iconOnly aria-label={t('mcp.removeAria', { name: row.name })} onClick={onRemove}><Trash2 size={13} /></Button>
        ) : null}
      </div>
      <McpTransportFields row={row} readOnly={readOnly} onUpdate={onUpdate} />
    </div>
  );
}

export function PartnerMcpEditor({ rows, readOnly = false, onChange }: PartnerMcpEditorProps) {
  const { t } = useTranslation('partners');
  const updateRow = (rowId: string, patch: Partial<McpServerDraftRow>): void =>
    onChange(rows.map((item) => (item.rowId === rowId ? { ...item, ...patch } : item)));
  const removeRow = (rowId: string): void => onChange(rows.filter((item) => item.rowId !== rowId));
  const appendRow = (type: 'stdio' | 'http'): void => onChange([...rows, createMcpDraftRow(type, rows.length + 1)]);

  return (
    <section className="mbot-pedit-section" aria-label={t('mcp.sectionAria')}>
      <div className="mbot-pedit-section__head">
        <div className="mbot-pedit-section__title-wrap">
          <span className="mbot-pedit-section__title">{t('mcp.sectionTitle')}</span>
          <Badge tone="outline" size="xs" mono>{rows.length}</Badge>
        </div>
        {!readOnly ? (
          <div className="mbot-pedit-section__btns">
            <Button type="button" variant="secondary" size="xs" onClick={() => appendRow('stdio')}><Plus size={12} /><span>{t('mcp.addStdio')}</span></Button>
            <Button type="button" variant="secondary" size="xs" onClick={() => appendRow('http')}><Plus size={12} /><span>{t('mcp.addHttp')}</span></Button>
          </div>
        ) : null}
      </div>
      {rows.length === 0 ? (
        <div className="mbot-mcp-empty">{t('mcp.empty')}</div>
      ) : (
        <div className="mbot-mcp-list">
          {rows.map((row) => <McpRowItem key={row.rowId} row={row} readOnly={readOnly} onUpdate={(p) => updateRow(row.rowId, p)} onRemove={() => removeRow(row.rowId)} />)}
        </div>
      )}
    </section>
  );
}
