/**
 * Purpose: Modal Dialog for creating a partner-to-partner Task Handoff inside a conversation or thread scope.
 * Context: Invoked by ConversationInlineCards; submits directly to daemonStore.createHandoff with anti-wrap pill controls.
 * Exports/Usage: Export HandoffCreateDialog and HandoffCreateDialogProps from './HandoffCreateDialog.tsx'.
 * Prerequisites: React 19, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./threadsCardsModel.ts.
 */
import { useEffect, useId, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, Dialog, SegmentedControl, Textarea } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { ConversationRecord, MessageDeliveryMode, RegisteredPartnerRecord } from '../../types/index.ts';
import { pickDefaultHandoffPartners } from './threadsCardsModel.ts';
import './threadsCards.css';

export interface HandoffCreateDialogProps {
  open: boolean;
  onClose: () => void;
  conversationId: string;
  threadId?: string | null;
}

interface PartnerChoice {
  partnerId: string;
  label: string;
}

interface HandoffFormDraft {
  fromPartnerId: string;
  toPartnerId: string;
  deliveryMode: MessageDeliveryMode;
  objective: string;
}

function buildPartnerOptions(
  memberIds: readonly string[],
  partners: readonly RegisteredPartnerRecord[],
): PartnerChoice[] {
  const byId = new Map(partners.map((p) => [p.partnerId, p.name]));
  const seen = new Set<string>();
  const result: PartnerChoice[] = [];
  for (const id of [...memberIds, ...partners.map((p) => p.partnerId)]) {
    if (seen.has(id)) continue;
    seen.add(id);
    const name = byId.get(id)?.trim();
    result.push({ partnerId: id, label: name || id });
  }
  return result;
}

function PartnerSelectField(props: {
  label: string;
  value: string;
  options: readonly PartnerChoice[];
  onChange: (value: string) => void;
}) {
  const selectId = useId();
  return (
    <div className="mbot-handoff-form__field">
      <label htmlFor={selectId} className="mbot-handoff-form__label">{props.label}</label>
      <select id={selectId} className="mbot-handoff-select" value={props.value} onChange={(e) => props.onChange(e.target.value)}>
        {props.options.map((opt) => <option key={opt.partnerId} value={opt.partnerId}>{opt.label}</option>)}
      </select>
    </div>
  );
}

function useHandoffDialogForm(input: {
  open: boolean;
  conversationId: string;
  threadId: string | null;
  conversation: ConversationRecord | undefined;
  partners: readonly RegisteredPartnerRecord[];
  onClose: () => void;
}) {
  const { t } = useTranslation('chat');
  const [draft, setDraft] = useState<HandoffFormDraft>({ fromPartnerId: '', toPartnerId: '', deliveryMode: 'queue', objective: '' });
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!input.open) return;
    const defaults = pickDefaultHandoffPartners(input.conversation, input.partners);
    setDraft({ ...defaults, deliveryMode: 'queue', objective: '' });
    setErrorMsg(null);
  }, [input.open, input.conversationId, input.threadId]);

  const patch = (next: Partial<HandoffFormDraft>): void => setDraft((prev) => ({ ...prev, ...next }));

  const handleSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const objective = draft.objective.trim();
    if (!draft.fromPartnerId || !draft.toPartnerId) { setErrorMsg(t('threads.handoffDialog.errSelectPartners')); return; }
    if (!objective) { setErrorMsg(t('threads.handoffDialog.errObjectiveRequired')); return; }
    setSubmitting(true);
    setErrorMsg(null);
    try {
      await daemonStore.createHandoff({
        conversationId: input.conversationId,
        threadId: input.threadId,
        fromPartnerId: draft.fromPartnerId,
        toPartnerId: draft.toPartnerId,
        objective,
        deliveryMode: draft.deliveryMode,
      });
      input.onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t('threads.handoffDialog.errCreateFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  return { draft, patch, submitting, errorMsg, handleSubmit };
}

function HandoffFormBody(props: {
  formId: string;
  threadId: string | null;
  conversationTitle?: string;
  options: readonly PartnerChoice[];
  draft: HandoffFormDraft;
  errorMsg: string | null;
  onPatch: (next: Partial<HandoffFormDraft>) => void;
  onSubmit: (event: FormEvent) => void;
}) {
  const { t } = useTranslation('chat');
  const objectiveId = useId();
  const deliveryOptions: readonly { value: MessageDeliveryMode; label: string }[] = [
    { value: 'queue', label: t('threads.handoffDialog.deliveryQueue') },
    { value: 'steer', label: t('threads.handoffDialog.deliverySteer') },
  ];
  return (
    <form id={props.formId} className="mbot-handoff-form" onSubmit={props.onSubmit}>
      <div className="mbot-handoff-form__scope">
        <Badge tone={props.threadId ? 'info' : 'outline'} size="xs">{props.threadId ? t('threads.handoffDialog.scopeThread') : t('threads.handoffDialog.scopeMain')}</Badge>
        {props.conversationTitle ? <Badge tone="neutral" size="xs">{props.conversationTitle}</Badge> : null}
      </div>
      <div className="mbot-handoff-form__row">
        <PartnerSelectField label={t('threads.handoffDialog.fromPartner')} value={props.draft.fromPartnerId} options={props.options} onChange={(fromPartnerId) => props.onPatch({ fromPartnerId })} />
        <PartnerSelectField label={t('threads.handoffDialog.toPartner')} value={props.draft.toPartnerId} options={props.options} onChange={(toPartnerId) => props.onPatch({ toPartnerId })} />
      </div>
      <div className="mbot-handoff-form__field">
        <span className="mbot-handoff-form__label">{t('threads.handoffDialog.deliveryModeLabel')}</span>
        <SegmentedControl fullWidth size="sm" ariaLabel={t('threads.handoffDialog.deliveryModeAria')} options={deliveryOptions} value={props.draft.deliveryMode} onChange={(deliveryMode) => props.onPatch({ deliveryMode })} />
      </div>
      <div className="mbot-handoff-form__field">
        <label htmlFor={objectiveId} className="mbot-handoff-form__label">{t('threads.handoffDialog.objectiveLabel')}</label>
        <Textarea id={objectiveId} rows={3} placeholder={t('threads.handoffDialog.objectivePlaceholder')} value={props.draft.objective} onChange={(e) => props.onPatch({ objective: e.target.value })} />
      </div>
      {props.errorMsg ? <div className="mbot-thread-drawer__err">{props.errorMsg}</div> : null}
    </form>
  );
}

export function HandoffCreateDialog({
  open,
  onClose,
  conversationId,
  threadId = null,
}: HandoffCreateDialogProps) {
  const { t } = useTranslation(['chat', 'common']);
  const conversations = useDaemonStore((s) => s.conversations);
  const partners = useDaemonStore((s) => s.partners);
  const conversation = conversations.find((c) => c.id === conversationId);
  const options = buildPartnerOptions(conversation?.members.map((m) => m.partnerId) ?? [], partners);
  const formId = useId();
  const form = useHandoffDialogForm({ open, conversationId, threadId: threadId ?? null, conversation, partners, onClose });

  return (
    <Dialog
      open={open}
      onClose={() => { if (!form.submitting) onClose(); }}
      title={t('chat:threads.handoffDialog.title')}
      description={threadId ? t('chat:threads.handoffDialog.descThread') : t('chat:threads.handoffDialog.descMain')}
      footer={
        <>
          <Button variant="secondary" size="sm" disabled={form.submitting} onClick={onClose}><span>{t('common:cancel')}</span></Button>
          <Button type="submit" form={formId} variant="cta" size="sm" loading={form.submitting} disabled={options.length === 0}>
            <span>{t('chat:threads.handoffDialog.confirmSubmit')}</span>
          </Button>
        </>
      }
    >
      <HandoffFormBody
        formId={formId}
        threadId={threadId ?? null}
        conversationTitle={conversation?.title}
        options={options}
        draft={form.draft}
        errorMsg={form.errorMsg}
        onPatch={form.patch}
        onSubmit={(e) => void form.handleSubmit(e)}
      />
    </Dialog>
  );
}
