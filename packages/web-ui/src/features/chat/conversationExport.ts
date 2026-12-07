/**
 * Purpose: Pure Markdown conversation exporter and safe browser download/clipboard helpers.
 * Context: Consumed by ConversationHeaderBadges export button and ComposerBar `/export` slash command.
 * Exports/Usage: Export formatConversationMarkdown, buildConversationExportFilename, downloadMarkdownFile, and copyMarkdownToClipboard.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ./trajectoryHelpers.ts.
 */
import type {
  ChatMessageRecord,
  ConversationRecord,
  NormalizedToolCall,
  RegisteredPartnerRecord,
} from '../../types/index.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import { parseMessageTrajectoryMeta } from './trajectoryHelpers.ts';

export interface ConversationExportInput {
  readonly conversation: Pick<ConversationRecord, 'id' | 'title' | 'kind' | 'cwd' | 'members'>;
  readonly messages: readonly ChatMessageRecord[];
  readonly partners?: readonly RegisteredPartnerRecord[];
  readonly includeToolCalls?: boolean;
  readonly exportedAt?: string;
}

function formatExportTimestamp(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Date(ts).toISOString().replace('T', ' ').slice(0, 19);
}

function resolveSenderLabel(
  msg: ChatMessageRecord,
  partnerMap: ReadonlyMap<string, RegisteredPartnerRecord>,
): string {
  if (msg.senderKind === 'user') return '用户';
  if (msg.senderKind === 'system') return '系统';
  const partner = partnerMap.get(msg.senderId);
  if (partner && partner.name && partner.name !== msg.senderId) {
    return `${partner.name} (@${msg.senderId})`;
  }
  return `@${msg.senderId}`;
}

function formatToolCallsSummary(toolCalls: readonly NormalizedToolCall[]): string {
  if (toolCalls.length === 0) return '';
  const items = toolCalls.map((tc) => {
    const name = tc.canonicalName || tc.toolName;
    const status = tc.status === 'failed' ? '失败' : tc.status === 'running' ? '进行中' : '完成';
    return `\`${name}\` (${status})`;
  });
  return `> 工具调用 (${toolCalls.length}): ${items.join(', ')}`;
}

function formatConversationHeader(
  input: ConversationExportInput,
  partnerMap: ReadonlyMap<string, RegisteredPartnerRecord>,
): string[] {
  const { conversation, exportedAt } = input;
  const title = conversation.title.trim() || `会话 ${conversation.id}`;
  const kindLabel = conversation.kind === 'group' ? '群组协作' : '单聊协作';
  const lines: string[] = [`# ${title}`, ''];
  lines.push(`- 会话 ID: \`${conversation.id}\``);
  lines.push(`- 类型: ${kindLabel}`);
  if (conversation.cwd) lines.push(`- 工作目录: \`${conversation.cwd}\``);
  if (conversation.members.length > 0) {
    const roster = conversation.members
      .map((m) => `${partnerMap.get(m.partnerId)?.name ?? m.partnerId} (\`${m.partnerId}\`, ${m.harness})`)
      .join('、');
    lines.push(`- 参与伙伴: ${roster}`);
  }
  lines.push(`- 导出时间: ${formatExportTimestamp(exportedAt ?? new Date().toISOString())}`);
  lines.push('', '---', '');
  return lines;
}

function formatSingleMessageBlock(
  msg: ChatMessageRecord,
  partnerMap: ReadonlyMap<string, RegisteredPartnerRecord>,
  includeToolCalls: boolean,
): string | null {
  const sender = resolveSenderLabel(msg, partnerMap);
  const time = formatExportTimestamp(msg.createdAt);
  const body = msg.content.trim();
  const toolSummary = includeToolCalls
    ? formatToolCallsSummary(parseMessageTrajectoryMeta(msg.meta)?.toolCalls ?? [])
    : '';

  if (!body && !toolSummary) return null;
  const parts: string[] = [`### ${sender} · ${time}`, ''];
  if (toolSummary) parts.push(toolSummary, '');
  if (body) parts.push(body, '');
  return parts.join('\n');
}

/** Formats a conversation and its messages into clean, portable Markdown. */
export function formatConversationMarkdown(input: ConversationExportInput): string {
  const partnerMap = new Map((input.partners ?? []).map((p) => [p.partnerId, p]));
  const includeToolCalls = input.includeToolCalls !== false;
  const lines = formatConversationHeader(input, partnerMap);
  const sorted = [...input.messages].sort((a, b) => a.streamSeq - b.streamSeq || a.rowId - b.rowId);

  const blocks: string[] = [];
  for (const msg of sorted) {
    const block = formatSingleMessageBlock(msg, partnerMap, includeToolCalls);
    if (block) blocks.push(block);
  }

  if (blocks.length === 0) {
    lines.push('_暂无消息记录_', '');
  } else {
    lines.push(...blocks);
  }
  return lines.join('\n').trimEnd() + '\n';
}

/** Builds a filesystem-safe `.md` filename for the exported conversation. */
export function buildConversationExportFilename(title: string, conversationId: string): string {
  const sanitized = title
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const stem = sanitized || `conversation-${conversationId.slice(0, 8)}`;
  return `${stem}.md`;
}

/** Triggers a browser download for the generated Markdown string when DOM is available. */
export function downloadMarkdownFile(filename: string, markdown: string): boolean {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof Blob === 'undefined') {
    return false;
  }
  const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
  const href = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(href);
  return true;
}

/** Copies exported Markdown to the browser clipboard if supported. */
export async function copyMarkdownToClipboard(markdown: string): Promise<boolean> {
  return copyTextToClipboard(markdown);
}
