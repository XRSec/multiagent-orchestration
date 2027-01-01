/**
 * Purpose: Compact read-only card displaying the user's submitted or skipped ask_question answers alongside original prompts.
 * Context: Rendered outside collapsed Process in ActiveTurnTrajectory (live turns) and MessageBubble (settled & reloaded messages).
 * Exports/Usage: Export SettledAskAnswersCard and SettledAskAnswersCardProps from './SettledAskAnswersCard.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./settledAskAnswers.ts, ./settledAskAnswers.css.
 */
import { useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, HelpCircle } from 'lucide-react';
import { Badge } from '../../components/ui/index.ts';
import { getResolvedAskRegistryVersion, subscribeResolvedAskRegistry } from './resolvedAskRegistry.ts';
import type { SettledAskAnswerEntry, SettledAskQaPair } from './settledAskAnswers.ts';
import './settledAskAnswers.css';

export function useResolvedAskRegistryVersion(): number {
  return useSyncExternalStore(
    subscribeResolvedAskRegistry,
    getResolvedAskRegistryVersion,
    getResolvedAskRegistryVersion,
  );
}

export interface SettledAskAnswersCardProps {
  readonly entries: readonly SettledAskAnswerEntry[];
  readonly compact?: boolean;
}

function SettledAskQaRow({
  pair,
  cancelled,
}: {
  readonly pair: SettledAskQaPair;
  readonly cancelled: boolean;
}) {
  const { t } = useTranslation('chat');
  return (
    <div className="mbot-settled-ask-card__item" data-testid="settled-ask-qa-row">
      <div className="mbot-settled-ask-card__q-row">
        {pair.header ? <Badge tone="outline" size="xs">{pair.header}</Badge> : null}
        {pair.question ? <span className="mbot-settled-ask-card__question">{pair.question}</span> : null}
      </div>
      {pair.answer ? (
        <div className="mbot-settled-ask-card__a-row" data-testid="settled-ask-answer-value">
          <Check size={12} aria-hidden="true" className="mbot-settled-ask-card__answer-icon" />
          <span className="mbot-settled-ask-card__answer">{pair.answer}</span>
        </div>
      ) : cancelled ? (
        <div className="mbot-settled-ask-card__a-row">
          <Badge tone="neutral" size="xs" data-testid="settled-ask-skipped-badge">{t('askQuestion.skippedBadge')}</Badge>
        </div>
      ) : null}
    </div>
  );
}

function SettledAskEntryBlock({ entry }: { readonly entry: SettledAskAnswerEntry }) {
  const { t } = useTranslation('chat');
  const cancelled = entry.status === 'cancelled';
  return (
    <div className="mbot-settled-ask-card__list" data-testid="settled-ask-entry" data-ask-status={entry.status}>
      {entry.pairs.map((pair, idx) => (
        <SettledAskQaRow key={`${entry.requestId}-${idx}`} pair={pair} cancelled={cancelled} />
      ))}
      {entry.customText ? (
        <div className="mbot-settled-ask-card__item" data-testid="settled-ask-custom-note">
          <div className="mbot-settled-ask-card__a-row">
            <Badge tone="info" size="xs">{t('askQuestion.customNoteLabel')}</Badge>
            <span className="mbot-settled-ask-card__note">{entry.customText}</span>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function SettledAskAnswersCard({ entries, compact = false }: SettledAskAnswersCardProps) {
  const { t } = useTranslation('chat');
  if (entries.length === 0) return null;
  const allCancelled = entries.every((e) => e.status === 'cancelled');
  return (
    <div
      className={`mbot-settled-ask-card${compact ? ' mbot-settled-ask-card--compact' : ''}`}
      role="region"
      aria-label={t('askQuestion.settledAnswersAria')}
      data-testid="settled-ask-answers-card"
    >
      <div className="mbot-settled-ask-card__head">
        <span className="mbot-settled-ask-card__title">
          <HelpCircle size={12} aria-hidden="true" className="mbot-settled-ask-card__title-icon" />
          <span>{t('askQuestion.answeredTitle')}</span>
        </span>
        <Badge tone={allCancelled ? 'neutral' : 'ok'} size="xs" data-testid="settled-ask-status-badge">
          {allCancelled ? t('askQuestion.skippedBadge') : t('askQuestion.answeredBadge')}
        </Badge>
      </div>
      {entries.map((entry) => (
        <SettledAskEntryBlock key={entry.requestId} entry={entry} />
      ))}
    </div>
  );
}
