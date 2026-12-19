/** Purpose: Shared desktop and mobile side-question history list.
 * Context: The sidebar has one tab. Each parent conversation owns its session selection.
 * Usage: Render BtwSessionList for history and BtwSessionNavigation on the detail toolbar. */
import { useTranslation } from 'react-i18next';
import { ArrowLeft, Check, ChevronRight, List, Plus, Trash2, X } from 'lucide-react';
import { useState } from 'react';
import { createBtwSession, deleteBtwSession, selectBtwSession, showBtwSessions } from './btwStore.ts';
import { MAX_BTW_SESSIONS, newestFirst, type BtwConversationState, type BtwSession } from './btwSessionModel.ts';

interface SessionProps { conversationId: string; state: BtwConversationState }

function NewSessionButton({ conversationId, state }: SessionProps) {
  const { t } = useTranslation('workspace');
  const full = state.sessions.length >= MAX_BTW_SESSIONS;
  return (
    <button className="mbot-btw-nav-btn" type="button" data-testid="btw-new-session" disabled={full}
      title={full ? t('btw.sessionLimit') : t('btw.newSession')} onClick={() => createBtwSession(conversationId)}>
      <Plus size={14} aria-hidden="true" />{t('btw.newSession')}
    </button>
  );
}

export function BtwSessionNavigation(props: SessionProps) {
  const { t } = useTranslation('workspace');
  return (
    <div className="mbot-btw-navigation">
      <button type="button" className="mbot-btw-nav-btn" data-testid="btw-all-sessions" onClick={() => showBtwSessions(props.conversationId, true)}>
        <List size={14} aria-hidden="true" />{t('btw.allSessions', { count: props.state.sessions.length })}
      </button>
      <NewSessionButton {...props} />
    </div>
  );
}

function SessionRow({ session, conversationId, current }: { session: BtwSession; conversationId: string; current: boolean }) {
  const { t, i18n } = useTranslation('workspace');
  const [confirm, setConfirm] = useState(false);
  const title = session.title || t('btw.untitled');
  const time = new Date(session.updatedAt).toLocaleString(i18n.language, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  return (
    <li className="mbot-btw-session" data-current={current}>
      <button type="button" className="mbot-btw-session__open" aria-current={current} onClick={() => selectBtwSession(conversationId, session.id)}>
        <span className="mbot-btw-session__title" title={title}>{title}</span>
        <span className="mbot-btw-session__meta">
          {session.loading ? <span className="mbot-btw-session__dot" role="status" aria-label={t('btw.phaseGenerating')} /> : null}
          {t('btw.itemCount', { count: session.items.length })}<time dateTime={session.updatedAt}>{time}</time>
        </span>
      </button>
      {confirm ? (
        <>
          <button type="button" className="mbot-btw-nav-btn" aria-label={t('btw.confirmDelete')} onClick={() => deleteBtwSession(conversationId, session.id)}><Check size={16} /></button>
          <button type="button" className="mbot-btw-nav-btn" aria-label={t('btw.cancelDelete')} onClick={() => setConfirm(false)}><X size={16} /></button>
        </>
      ) : (
        <button type="button" className="mbot-btw-nav-btn" aria-label={t('btw.deleteSession', { title })} onClick={() => setConfirm(true)}><Trash2 size={14} /></button>
      )}
      <ChevronRight size={14} aria-hidden="true" />
    </li>
  );
}

export function BtwSessionList(props: SessionProps) {
  const { t } = useTranslation('workspace');
  const { conversationId, state } = props;
  return (
    <section className="mbot-btw-panel" data-testid="btw-session-list">
      <div className="mbot-btw-navigation">
        <button className="mbot-btw-nav-btn" type="button" onClick={() => showBtwSessions(conversationId, false)}>
          <ArrowLeft size={14} aria-hidden="true" />{t('btw.backToDetail')}
        </button>
        <NewSessionButton {...props} />
      </div>
      {state.sessions.length >= MAX_BTW_SESSIONS ? <p className="mbot-btw-session-note">{t('btw.sessionLimit')}</p> : null}
      {state.sessions.length === 0 ? <p className="mbot-btw-session-note">{t('btw.emptySessions')}</p> : null}
      <ul className="mbot-btw-session-list">
        {newestFirst(state.sessions).map(session => (
          <SessionRow key={session.id} conversationId={conversationId} session={session} current={session.id === state.activeSessionId} />
        ))}
      </ul>
    </section>
  );
}
