/**
 * Purpose: Modal Dialog for creating a partner-to-partner Task Handoff inside a conversation or thread scope.
 * Context: Invoked by ConversationInlineCards; submits directly to daemonStore.createHandoff with anti-wrap pill controls.
 * Exports/Usage: Export HandoffCreateDialog and HandoffCreateDialogProps from './HandoffCreateDialog.tsx'.
 * Prerequisites: React 19, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./threadsCardsModel.ts.
 */
import { useEffect, useId, useState, type FormEvent } from 'react';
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

const DELIVERY_OPTIONS: readonly { value: MessageDeliveryMode; label: string }[] = [
  { value: 'queue', label: '排队 (queue)' },
  { value: 'steer', label: '插话 (steer)' },
];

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
    const name = byId.get(id);
    result.push({ partnerId: id, label: name ? `${name} (@${id})` : id });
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
    if (!draft.fromPartnerId || !draft.toPartnerId) { setErrorMsg('请选择发起方与接收方伙伴'); return; }
    if (!objective) { setErrorMsg('请输入委派目标说明'); return; }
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
      setErrorMsg(err instanceof Error ? err.message : '发起委派失败');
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
  const objectiveId = useId();
  return (
    <form id={props.formId} className="mbot-handoff-form" onSubmit={props.onSubmit}>
      <div className="mbot-handoff-form__scope">
        <Badge tone={props.threadId ? 'info' : 'outline'} size="xs">{props.threadId ? '话题内委派' : '主会话委派'}</Badge>
        {props.conversationTitle ? <Badge tone="neutral" size="xs">{props.conversationTitle}</Badge> : null}
      </div>
      <div className="mbot-handoff-form__row">
        <PartnerSelectField label="发起伙伴" value={props.draft.fromPartnerId} options={props.options} onChange={(fromPartnerId) => props.onPatch({ fromPartnerId })} />
        <PartnerSelectField label="接收伙伴" value={props.draft.toPartnerId} options={props.options} onChange={(toPartnerId) => props.onPatch({ toPartnerId })} />
      </div>
      <div className="mbot-handoff-form__field">
        <span className="mbot-handoff-form__label">投递模式</span>
        <SegmentedControl fullWidth size="sm" ariaLabel="委派投递模式" options={DELIVERY_OPTIONS} value={props.draft.deliveryMode} onChange={(deliveryMode) => props.onPatch({ deliveryMode })} />
      </div>
      <div className="mbot-handoff-form__field">
        <label htmlFor={objectiveId} className="mbot-handoff-form__label">委派目标</label>
        <Textarea id={objectiveId} rows={3} placeholder="描述需要目标伙伴接手完成的任务、输入上下文或期望交付…" value={props.draft.objective} onChange={(e) => props.onPatch({ objective: e.target.value })} />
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
      title="发起委派 (Handoff)"
      description={threadId ? '在当前话题线程内向目标伙伴指派协同任务' : '在当前会话主群向目标伙伴指派协同任务'}
      footer={
        <>
          <Button variant="secondary" size="sm" disabled={form.submitting} onClick={onClose}><span>取消</span></Button>
          <Button type="submit" form={formId} variant="cta" size="sm" loading={form.submitting} disabled={options.length === 0}>
            <span>确认发起</span>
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
