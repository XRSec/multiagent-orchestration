/**
 * Purpose: Individual session candidate row inside SessionImportModal with multi-select checkbox and launch identity pills.
 * Context: Displays title, short externalId, displayPath, --agent/Default Agent pill, model badge, step count, and direct-open CTA.
 * Exports/Usage: Export ImportCandidateRow and ImportCandidateRowProps.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./importModalModel.ts.
 */
import { ArrowRight, Check } from 'lucide-react';
import { Badge, Button } from '../../components/ui/index.ts';
import type { ImportSessionCandidate } from '../../types/index.ts';
import {
  formatCandidateStepsZh,
  formatImportTimestamp,
  formatShortExternalId,
  formatSourceMicroTag,
} from './importModalModel.ts';

export interface ImportCandidateRowProps {
  candidate: ImportSessionCandidate;
  selected: boolean;
  importedConversationId: string | null;
  disabled: boolean;
  onToggleSelect: (key: string) => void;
  onOpenConversation: (conversationId: string) => void;
  onQuickImportSingle: (candidate: ImportSessionCandidate) => void;
}

interface CandidateTrailingActionProps {
  isImported: boolean;
  importedConversationId: string | null;
  disabled: boolean;
  onOpen: (id: string) => void;
  onQuickImport: () => void;
}

function CandidateIdentityMeta({ candidate }: { candidate: ImportSessionCandidate }) {
  const hasCustomAgent = Boolean(!candidate.useDefaultAgent && candidate.detectedAgent);
  return (
    <div className="mbot-imp-row__meta">
      <span className="mbot-imp-row__path" title={candidate.cwd || candidate.displayPath}>
        {candidate.displayPath}
      </span>
      {hasCustomAgent ? (
        <Badge tone="info" size="xs" mono>{`--agent ${candidate.detectedAgent}`}</Badge>
      ) : (
        <Badge tone="neutral" size="xs">Default Agent</Badge>
      )}
      {candidate.model ? <Badge tone="outline" size="xs" mono>{candidate.model}</Badge> : null}
      <span className="mbot-imp-row__steps">{formatCandidateStepsZh(candidate.stepCount)}</span>
    </div>
  );
}

function CandidateTrailingAction(props: CandidateTrailingActionProps) {
  return (
    <div className="mbot-imp-row__actions">
      {props.importedConversationId ? (
        <Button variant="primary" size="xs" disabled={props.disabled} onClick={() => props.onOpen(props.importedConversationId!)}>
          <span>已导入 · 直接打开</span>
          <ArrowRight size={12} aria-hidden="true" />
        </Button>
      ) : props.isImported ? (
        <Badge tone="ok" size="xs">已导入</Badge>
      ) : (
        <Button variant="ghost" size="xs" disabled={props.disabled} onClick={props.onQuickImport}>导入</Button>
      )}
    </div>
  );
}

export function ImportCandidateRow(props: ImportCandidateRowProps) {
  const { candidate } = props;
  const isImported = Boolean(candidate.alreadyImported || props.importedConversationId);
  const shortId = formatShortExternalId(candidate.externalId);
  const sourceTag = formatSourceMicroTag(candidate.sourceCategory, candidate.variantLabel);
  const checked = props.selected || isImported;
  const rowClass = `mbot-imp-row${props.selected && !isImported ? ' mbot-imp-row--selected' : ''}${isImported ? ' mbot-imp-row--imported' : ''}`;

  return (
    <div className={rowClass} data-external-id={candidate.externalId}>
      <button
        type="button"
        role="checkbox"
        aria-checked={checked}
        aria-label={`选择会话 ${candidate.title}`}
        disabled={isImported || props.disabled}
        className={`mbot-imp-checkbox${checked ? ' mbot-imp-checkbox--checked' : ''}`}
        onClick={() => props.onToggleSelect(candidate.key)}
      >
        {checked ? <Check size={11} strokeWidth={2.5} aria-hidden="true" /> : null}
      </button>
      <div className="mbot-imp-row__main" onClick={() => { if (!isImported && !props.disabled) props.onToggleSelect(candidate.key); }}>
        <div className="mbot-imp-row__top">
          <Badge tone={sourceTag.tone} size="xs" mono>{sourceTag.label}</Badge>
          {sourceTag.variantLabel && sourceTag.variantLabel.toLowerCase() !== sourceTag.label.toLowerCase() ? (
            <Badge tone="outline" size="xs">{sourceTag.variantLabel}</Badge>
          ) : null}
          <span className="mbot-imp-row__title" title={candidate.title}>{candidate.title}</span>
          <span className="mbot-imp-row__short-id" title={candidate.externalId}>{shortId}</span>
          <span className="mbot-imp-row__time">{formatImportTimestamp(candidate.updatedAt)}</span>
        </div>
        <CandidateIdentityMeta candidate={candidate} />
      </div>
      <CandidateTrailingAction
        isImported={isImported}
        importedConversationId={props.importedConversationId}
        disabled={props.disabled}
        onOpen={props.onOpenConversation}
        onQuickImport={() => props.onQuickImportSingle(candidate)}
      />
    </div>
  );
}
