/**
 * Purpose: Workspace-linked sub-pages ('记忆', '关联项目', '自动化', '搜索伙伴历史') for Cindy Partner Settings.
 * Context: Connects Partner detail view to file-viewer, Group Blackboard digests, conversations, and routines in daemonStore.
 * Exports/Usage: Export PartnerMemorySubpage, PartnerProjectsSubpage, PartnerAutomationsSubpage, and PartnerHistorySubpage.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../file-viewer/fileViewerStore.ts, ./partnerSettingsModel.ts.
 */
import { useMemo, useState } from 'react';
import { ArrowUpRight, Brain, Clock3, FileText, FolderOpen, Search, X } from 'lucide-react';
import { Badge, Button, Input, Switch } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { BlackboardDigestRecord, ConversationRecord, PartnerDetailRecord } from '../../types/index.ts';
import { openFileViewer } from '../file-viewer/fileViewerStore.ts';
import {
  conversationInvolvesPartner,
  filterPartnerRoutines,
  groupPartnerProjects,
  searchPartnerHistory,
} from './partnerSettingsModel.ts';

function joinPartnerFile(baseDir: string, fileName: string): string {
  const clean = baseDir.replace(/[\\/]+$/, '');
  return clean ? `${clean}/${fileName}` : fileName;
}

function formatScheduleLabel(intervalMs?: number, cronExpr?: string): string {
  if (cronExpr) return `Cron: ${cronExpr}`;
  if (typeof intervalMs === 'number' && intervalMs > 0) {
    const mins = Math.round(intervalMs / 60_000);
    return mins >= 60 ? `每 ${Math.round(mins / 60)} 小时` : `每 ${Math.max(1, mins)} 分钟`;
  }
  return '周期触发';
}

function openConversationFromSettings(convId: string): void {
  void daemonStore.selectConversation(convId);
  daemonStore.closeSettings();
}

function PartnerMemoryFilesCard({ baseDir, defaultCwd }: { readonly baseDir: string; readonly defaultCwd: string }) {
  const files = ['SOUL.md', 'manifest.json', 'mcp.json'];
  return (
    <div className="mbot-pedit-section">
      <div className="mbot-pedit-section__head">
        <span className="mbot-pedit-section__title">伙伴记忆目录与文件</span>
        <Badge tone="outline" size="xs" mono>{baseDir}</Badge>
      </div>
      <div className="mbot-cindy-list">
        {files.map((name) => (
          <button
            key={name}
            type="button"
            className="mbot-cindy-list-row"
            onClick={() => openFileViewer({ filePath: joinPartnerFile(baseDir, name), cwd: defaultCwd || undefined })}
          >
            <FileText size={14} aria-hidden="true" />
            <span className="mbot-cindy-list-row__main">{name}</span>
            <span className="mbot-cindy-list-row__meta">在文件预览器打开</span>
            <ArrowUpRight size={13} aria-hidden="true" />
          </button>
        ))}
      </div>
    </div>
  );
}

function PartnerBlackboardCard({ partnerId }: { readonly partnerId: string }) {
  const conversations = useDaemonStore((s) => s.conversations);
  const blackboardByConv = useDaemonStore((s) => s.blackboardByConv);

  const relatedDigests = useMemo(() => {
    const items: Array<{ conv: ConversationRecord; digest: BlackboardDigestRecord }> = [];
    for (const conv of conversations) {
      if (!conversationInvolvesPartner(conv, partnerId)) continue;
      const snap = blackboardByConv[conv.id];
      if (!snap) continue;
      for (const digest of snap.digests) {
        if (digest.status === 'active') items.push({ conv, digest });
      }
    }
    return items;
  }, [conversations, blackboardByConv, partnerId]);

  return (
    <div className="mbot-pedit-section">
      <div className="mbot-pedit-section__head">
        <span className="mbot-pedit-section__title"><Brain size={13} style={{ marginRight: 6, verticalAlign: '-2px' }} />相关群组黑板摘要</span>
        <Badge tone="neutral" size="xs" mono>{relatedDigests.length}</Badge>
      </div>
      {relatedDigests.length === 0 ? (
        <div className="mbot-pedit-hint">当前已加载的对话黑板暂无活跃摘要；进入对话打开黑板面板后将自动同步显示。</div>
      ) : (
        <div className="mbot-cindy-list">
          {relatedDigests.map(({ conv, digest }) => (
            <div key={`${conv.id}-${digest.keyId}`} className="mbot-cindy-digest-item">
              <div className="mbot-cindy-digest-item__head">
                <Badge tone="info" size="xs" mono>{digest.keyId}</Badge>
                <button type="button" className="mbot-cindy-link-btn" onClick={() => openConversationFromSettings(conv.id)}>{conv.title}</button>
              </div>
              <div className="mbot-cindy-digest-item__body">{digest.content}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function PartnerMemorySubpage({ partnerId, detail }: { readonly partnerId: string; readonly detail: PartnerDetailRecord | null }) {
  const defaultCwd = useDaemonStore((s) => s.settings.defaultCwd);
  const baseDir = detail?.sourceDir || `.mbot/partners/${partnerId}`;
  return (
    <div className="mbot-cindy-subpage" data-testid="partner-subpage-memory">
      <PartnerMemoryFilesCard baseDir={baseDir} defaultCwd={defaultCwd} />
      <PartnerBlackboardCard partnerId={partnerId} />
    </div>
  );
}

export function PartnerProjectsSubpage({ partnerId }: { readonly partnerId: string }) {
  const conversations = useDaemonStore((s) => s.conversations);
  const groups = useMemo(() => groupPartnerProjects(conversations, partnerId), [conversations, partnerId]);

  return (
    <div className="mbot-cindy-subpage" data-testid="partner-subpage-projects">
      {groups.length === 0 ? (
        <div className="mbot-pedit-section"><div className="mbot-pedit-hint">该伙伴尚未参与任何工作区项目或对话。</div></div>
      ) : (
        groups.map((group) => (
          <div key={group.cwd} className="mbot-pedit-section">
            <div className="mbot-pedit-section__head">
              <span className="mbot-pedit-section__title"><FolderOpen size={13} style={{ marginRight: 6, verticalAlign: '-2px' }} />{group.label}</span>
              <Badge tone="outline" size="xs" mono>{group.cwd}</Badge>
            </div>
            <div className="mbot-cindy-list">
              {group.conversations.map((conv) => (
                <button key={conv.id} type="button" className="mbot-cindy-list-row" onClick={() => openConversationFromSettings(conv.id)}>
                  <span className="mbot-cindy-list-row__main">{conv.title || '未命名会话'}</span>
                  {conv.dedicatedPartnerId ? <Badge tone="accent" size="xs">专属</Badge> : <Badge tone="neutral" size="xs">群聊</Badge>}
                  <ArrowUpRight size={13} aria-hidden="true" />
                </button>
              ))}
            </div>
          </div>
        ))
      )}
    </div>
  );
}

export function PartnerAutomationsSubpage({ partnerId }: { readonly partnerId: string }) {
  const routines = useDaemonStore((s) => s.routines);
  const [busyId, setBusyId] = useState<string | null>(null);
  const matched = useMemo(() => filterPartnerRoutines(routines, partnerId), [routines, partnerId]);

  const toggleRoutine = async (id: string, nextEnabled: boolean): Promise<void> => {
    setBusyId(id);
    try { await daemonStore.updateRoutine(id, { enabled: nextEnabled }); }
    finally { setBusyId(null); }
  };

  return (
    <div className="mbot-cindy-subpage" data-testid="partner-subpage-automations">
      <div className="mbot-pedit-section">
        <div className="mbot-pedit-section__head">
          <span className="mbot-pedit-section__title"><Clock3 size={13} style={{ marginRight: 6, verticalAlign: '-2px' }} />关联定时任务</span>
          <Button type="button" variant="ghost" size="xs" onClick={() => daemonStore.setActiveSettingsTab('routines')}>前往全部定时任务</Button>
        </div>
        {matched.length === 0 ? (
          <div className="mbot-pedit-hint">暂无绑定到此伙伴的定时任务；可在「定时任务」标签页创建。</div>
        ) : (
          <div className="mbot-cindy-list">
            {matched.map((r) => (
              <div key={r.id} className="mbot-cindy-routine-row">
                <div className="mbot-cindy-routine-row__info">
                  <div className="mbot-cindy-routine-row__name">{r.name}</div>
                  <div className="mbot-pedit-hint">{formatScheduleLabel(r.intervalMs, r.cronExpr)} · {r.lastStatus ?? '待触发'}</div>
                </div>
                <Switch checked={r.enabled} disabled={busyId === r.id} ariaLabel={`启停定时任务 ${r.name}`} onCheckedChange={(v) => void toggleRoutine(r.id, v)} />
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function PartnerHistorySubpage({ partnerId }: { readonly partnerId: string }) {
  const conversations = useDaemonStore((s) => s.conversations);
  const messagesByScope = useDaemonStore((s) => s.messagesByScope);
  const [query, setQuery] = useState('');
  const results = useMemo(() => searchPartnerHistory(conversations, messagesByScope, partnerId, query), [conversations, messagesByScope, partnerId, query]);

  return (
    <div className="mbot-cindy-subpage" data-testid="partner-subpage-history">
      <div className="mbot-pedit-section">
        <Input
          size="sm"
          value={query}
          placeholder="搜索会话标题、目录或近期消息内容…"
          aria-label="搜索伙伴历史记录"
          leading={<Search size={13} style={{ color: 'var(--text-tertiary)' }} />}
          trailing={query ? <Button type="button" variant="ghost" size="xs" iconOnly aria-label="清空历史搜索" onClick={() => setQuery('')}><X size={12} /></Button> : null}
          onChange={(e) => setQuery(e.target.value)}
        />
        {results.length === 0 ? (
          <div className="mbot-pedit-hint">未找到匹配的伙伴历史对话或消息。</div>
        ) : (
          <div className="mbot-cindy-list">
            {results.map((item) => (
              <button key={item.conversation.id} type="button" className="mbot-cindy-history-row" onClick={() => openConversationFromSettings(item.conversation.id)}>
                <div className="mbot-cindy-history-row__top">
                  <span className="mbot-cindy-list-row__main">{item.conversation.title || '未命名会话'}</span>
                  <span className="mbot-cindy-list-row__meta">{item.conversation.cwd}</span>
                </div>
                {item.matchingMessages.length > 0 ? (
                  <div className="mbot-cindy-history-row__excerpt">{item.matchingMessages[item.matchingMessages.length - 1]!.content.slice(0, 140)}</div>
                ) : null}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
