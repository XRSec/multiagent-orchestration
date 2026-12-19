/** Purpose: Isolate side-question sessions and expose a compatible active-session projection.
 * Context: Only durable fields are written by btwPersistence. Drafts and streaming state live in memory.
 * Usage: Construct, select and replace sessions through these immutable helpers. */
import type { ImageAttachment, SideQuestionResult, SideQuestionToolStep } from '../../types/index.ts';

export const MAX_BTW_SESSIONS = 12;
export interface BtwSession {
  readonly id: string;
  readonly title: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly draft: string;
  readonly items: readonly SideQuestionResult[];
  readonly loading: boolean;
  readonly pendingQuestion: string | null;
  readonly pendingAttachments?: readonly ImageAttachment[];
  readonly pendingQuote?: string | null;
  readonly streamingAnswer: string;
  readonly streamingModel: string | null;
  readonly streamingToolSteps: readonly SideQuestionToolStep[];
  readonly startedAtMs: number | null;
  readonly failedQuestion: string | null;
  readonly failedAttachments?: readonly ImageAttachment[];
  readonly selectedModel: string | null;
  readonly readOnlyToolsEnabled: boolean;
  readonly error: string | null;
}

const emptySession: BtwSession = {
  id: '', title: '', createdAt: '', updatedAt: '', draft: '',
  items: [],
  loading: false,
  pendingQuestion: null,
  pendingAttachments: [],
  pendingQuote: null,
  streamingAnswer: '',
  streamingModel: null,
  streamingToolSteps: [],
  startedAtMs: null,
  failedQuestion: null,
  failedAttachments: [],
  selectedModel: null,
  readOnlyToolsEnabled: false,
  error: null,
};

export interface BtwConversationState extends BtwSession {
  readonly sessions: readonly BtwSession[];
  readonly activeSessionId: string | null;
  readonly showSessionList: boolean;
}

export const EMPTY_BTW_CONVERSATION_STATE: BtwConversationState = {
  ...emptySession, sessions: [], activeSessionId: null, showSessionList: false,
};

export function sessionTitle(question: string) {
  const safe = question.replace(/data:image\/[^;\s]+;base64,[a-z0-9+/=]*/gi, '').trim();
  const text = safe.replace(/^>.*$/gm, '').trim() || safe;
  const sentence = text.split(/[。！？!?\n]|\.\s/u)[0] || text;
  return Array.from(sentence.replace(/\s+/g, ' ').trim()).slice(0, 42).join('');
}

export function newSession(now = new Date().toISOString()): BtwSession {
  const id = globalThis.crypto?.randomUUID?.() ?? `btw-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return { ...emptySession, id, createdAt: now, updatedAt: now };
}

export function newestFirst(sessions: readonly BtwSession[]) {
  return [...sessions].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function projectSessions(sessions: readonly BtwSession[], id?: string | null, showSessionList = false): BtwConversationState {
  const active = sessions.find(s => s.id === id) ?? newestFirst(sessions)[0];
  if (!active) return { ...EMPTY_BTW_CONVERSATION_STATE, showSessionList };
  return { ...active, sessions, activeSessionId: active.id, showSessionList };
}

export function replaceSession(state: BtwConversationState, session: BtwSession, reveal = false): BtwConversationState {
  const sessions = [session, ...state.sessions.filter(s => s.id !== session.id)];
  const active = reveal ? session.id : state.activeSessionId ?? session.id;
  return projectSessions(sessions, active, !reveal && state.showSessionList);
}
