/**
 * Purpose: Right-side slide-over SOUL.md reader and runtime manifest inspector for a RegisteredPartnerRecord.
 * Context: Loads partnerSoulCache via daemonStore.loadPartnerSoul on open; provides graceful fallback for built-in default-agy.
 * Exports/Usage: Export PartnerSoulDrawer and PartnerSoulDrawerProps from './PartnerSoulDrawer.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./partnerSoulMarkdown.ts.
 */
import { useEffect, useMemo, useState } from 'react';
import { Check, Copy, Cpu, FileText, MessageSquarePlus, ShieldCheck } from 'lucide-react';
import { Badge, Button, Drawer, Tooltip, type BadgeTone } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import type { RegisteredPartnerRecord } from '../../types/index.ts';
import { getPartnerDisplayName } from '../sidebar/sidebarSelectors.ts';
import { isDefaultPartnerId } from './partnerEditorModel.ts';
import {
  parseSoulMarkdown,
  resolvePartnerLaunchSpec,
  tokenizeSoulInline,
  type SoulBlock,
} from './partnerSoulMarkdown.ts';
import './partnerSoul.css';

export interface PartnerSoulDrawerProps {
  partner: RegisteredPartnerRecord | null;
  open: boolean;
  startingChat?: boolean;
  onClose: () => void;
  onStartDm?: (partner: RegisteredPartnerRecord) => void;
}

function InlineMarkdownText({ text }: { text: string }) {
  const tokens = tokenizeSoulInline(text);
  return (
    <>
      {tokens.map((tok, idx) => {
        if (tok.kind === 'code') {
          return (
            <code key={idx} className="mbot-soul-prose__inline-code">
              {tok.value}
            </code>
          );
        }
        return tok.kind === 'strong' ? <strong key={idx}>{tok.value}</strong> : <span key={idx}>{tok.value}</span>;
      })}
    </>
  );
}

function SoulBlockView({ block }: { block: SoulBlock }) {
  if (block.kind === 'hr') return <hr className="mbot-soul-prose__hr" />;
  if (block.kind === 'heading') {
    return (
      <h3 className={`mbot-soul-prose__h mbot-soul-prose__h${block.level}`}>
        <InlineMarkdownText text={block.text} />
      </h3>
    );
  }
  if (block.kind === 'code') {
    return (
      <div className="mbot-soul-prose__code-wrap">
        {block.lang ? <div className="mbot-soul-prose__code-head">{block.lang}</div> : null}
        <pre className="mbot-soul-prose__pre">
          <code>{block.code}</code>
        </pre>
      </div>
    );
  }
  if (block.kind === 'quote') {
    return (
      <blockquote className="mbot-soul-prose__quote">
        {block.lines.map((line, i) => (
          <p key={i}>
            <InlineMarkdownText text={line} />
          </p>
        ))}
      </blockquote>
    );
  }
  if (block.kind === 'ul' || block.kind === 'ol') {
    const ListTag = block.kind;
    return (
      <ListTag className="mbot-soul-prose__list">
        {block.items.map((item, i) => (
          <li key={i}>
            <InlineMarkdownText text={item} />
          </li>
        ))}
      </ListTag>
    );
  }
  return (
    <p className="mbot-soul-prose__p">
      <InlineMarkdownText text={block.text} />
    </p>
  );
}

function EpochShaRow({ sha256 }: { sha256: string }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const copySha = async (): Promise<void> => {
    if (!sha256) return;
    const ok = await copyTextToClipboard(sha256);
    setCopied(ok);
  };

  return (
    <div className="mbot-soul-meta__row">
      <span className="mbot-soul-meta__label">
        <ShieldCheck size={13} aria-hidden="true" />
        <span>Epoch SHA-256</span>
      </span>
      <div className="mbot-soul-meta__sha">
        <code className="mbot-soul-meta__hash" title={sha256}>
          {sha256 || '—'}
        </code>
        <Tooltip content={copied ? '已复制完整指纹' : '复制完整 SHA-256'}>
          <Button
            variant="ghost"
            size="xs"
            iconOnly
            aria-label="复制完整 Epoch SHA-256"
            disabled={!sha256}
            onClick={() => void copySha()}
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
          </Button>
        </Tooltip>
      </div>
    </div>
  );
}

function SoulInspectorMeta({ partner }: { partner: RegisteredPartnerRecord }) {
  const spec = resolvePartnerLaunchSpec(partner);
  return (
    <section className="mbot-soul-meta" aria-label="启动规格与运行时指纹">
      <div className="mbot-soul-meta__row">
        <span className="mbot-soul-meta__label">
          <Cpu size={13} aria-hidden="true" />
          <span>启动规格</span>
        </span>
        <div className="mbot-soul-meta__pills">
          <Badge tone={spec.isDefaultAgent ? 'accent' : 'info'} size="sm" mono>
            {spec.modeLabel}
          </Badge>
          <Badge tone={spec.modelTierTone} size="sm" mono>
            {spec.modelTierLabel}
          </Badge>
          {spec.modelName ? (
            <Badge tone="neutral" size="xs" mono>
              {spec.modelName}
            </Badge>
          ) : null}
        </div>
      </div>
      <EpochShaRow sha256={partner.runtimeEpochSha256} />
    </section>
  );
}

function SoulCapabilityPills({ partner }: { partner: RegisteredPartnerRecord }) {
  const groups: ReadonlyArray<{ label: string; items: readonly string[]; tone: BadgeTone }> = [
    { label: 'Allowed Tools', items: partner.allowedTools, tone: 'neutral' },
    { label: 'Skills', items: partner.skills, tone: 'info' },
    { label: 'MCP Servers', items: partner.mcpServers, tone: 'ok' },
  ];
  return (
    <section className="mbot-soul-caps" aria-label="权限与能力白名单">
      {groups.map((group) => (
        <div key={group.label} className="mbot-soul-caps__group">
          <span className="mbot-soul-caps__title">
            {group.label} ({group.items.length})
          </span>
          {group.items.length > 0 ? (
            <div className="mbot-soul-caps__pills">
              {group.items.map((item) => (
                <Badge key={item} tone={group.tone} size="xs" mono>
                  {item}
                </Badge>
              ))}
            </div>
          ) : (
            <span className="mbot-partner-card__empty-cap">未授权</span>
          )}
        </div>
      ))}
    </section>
  );
}

function SoulFallbackManifest({ partner }: { partner: RegisteredPartnerRecord }) {
  const spec = resolvePartnerLaunchSpec(partner);
  return (
    <div className="mbot-soul-fallback">
      <p className="mbot-soul-fallback__desc">
        {partner.description || '内置默认智能体伙伴 MBot，跨引擎提供统一协作能力。'}
      </p>
      <div className="mbot-soul-fallback__note">
        {spec.isDefaultAgent
          ? '该伙伴为内置默认伙伴 MBot (@default)，可在编辑配置中自定义 SOUL.md 角色宪章，未配置时直接继承宿主默认系统指令与工具上下文。'
          : '当前伙伴尚未挂载外部 SOUL.md 正文，以下为已注册 Manifest 摘要：'}
      </div>
      <dl className="mbot-soul-fallback__dl">
        <div>
          <dt>伙伴标识</dt>
          <dd>@{isDefaultPartnerId(partner.partnerId) ? 'default' : partner.partnerId}</dd>
        </div>
        <div>
          <dt>启动模式</dt>
          <dd>{spec.detailLabel}</dd>
        </div>
        <div>
          <dt>模型档位</dt>
          <dd>{spec.modelTierLabel}</dd>
        </div>
        <div>
          <dt>授权能力统计</dt>
          <dd>
            Tools {partner.allowedTools.length} · Skills {partner.skills.length} · MCP {partner.mcpServers.length}
          </dd>
        </div>
      </dl>
    </div>
  );
}

function SoulDocumentSection({
  partner,
  blocks,
  isInitialLoading,
}: {
  partner: RegisteredPartnerRecord;
  blocks: readonly SoulBlock[];
  isInitialLoading: boolean;
}) {
  const statusLabel = isInitialLoading ? '加载中…' : blocks.length > 0 ? '已加载宪章' : 'Manifest 摘要';
  return (
    <section className="mbot-soul-doc" aria-label="SOUL.md 正文">
      <header className="mbot-soul-doc__head">
        <span className="mbot-soul-doc__label">
          <FileText size={13} aria-hidden="true" />
          <span>SOUL.md</span>
        </span>
        <Badge tone={blocks.length > 0 ? 'ok' : 'neutral'} size="xs">
          {statusLabel}
        </Badge>
      </header>
      {isInitialLoading && blocks.length === 0 ? (
        <div className="mbot-soul-doc__loading">
          <span className="mbot-spinner" aria-hidden="true" />
          <span>正在读取伙伴 SOUL.md…</span>
        </div>
      ) : blocks.length > 0 ? (
        <div className="mbot-soul-prose chat-content-text">
          {blocks.map((block, idx) => (
            <SoulBlockView key={idx} block={block} />
          ))}
        </div>
      ) : (
        <SoulFallbackManifest partner={partner} />
      )}
    </section>
  );
}

function usePartnerSoulState(open: boolean, partner: RegisteredPartnerRecord | null) {
  const partnerId = partner?.partnerId ?? '';
  const cachedSoul = useDaemonStore((s) => (partnerId ? s.partnerSoulCache[partnerId] : undefined));
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open || !partnerId) return;
    let active = true;
    if (cachedSoul === undefined) setLoading(true);
    void daemonStore.loadPartnerSoul(partnerId).finally(() => {
      if (active) setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [open, partnerId, cachedSoul]);

  const effectiveMarkdown = (cachedSoul ?? partner?.soulMarkdown ?? '').trim();
  const blocks = useMemo(() => parseSoulMarkdown(effectiveMarkdown), [effectiveMarkdown]);
  return { blocks, isInitialLoading: loading && cachedSoul === undefined };
}

export function PartnerSoulDrawer({
  partner,
  open,
  startingChat = false,
  onClose,
  onStartDm,
}: PartnerSoulDrawerProps) {
  const { blocks, isInitialLoading } = usePartnerSoulState(open, partner);
  if (!partner) return null;

  const displayName = getPartnerDisplayName(partner.partnerId, [partner]);
  const displayId = isDefaultPartnerId(partner.partnerId) ? 'default' : partner.partnerId;

  return (
    <Drawer
      open={open}
      onClose={onClose}
      side="right"
      width={500}
      title={
        <span className="mbot-soul-drawer__title">
          <span>{displayName}</span>
          <Badge tone="outline" size="xs" mono>@{displayId}</Badge>
          {partner.guideOnly ? <Badge tone="outline" size="xs">参考模板 · 不可选用</Badge> : null}
        </span>
      }
      subtitle="SOUL.md 角色宪章与运行契约"
      footer={
        <>
          <Button variant="secondary" size="sm" onClick={onClose}>关闭</Button>
          {onStartDm && !partner.guideOnly ? (
            <Button variant="cta" size="sm" loading={startingChat} onClick={() => onStartDm(partner)}>
              <MessageSquarePlus size={14} />
              <span>发起单聊</span>
            </Button>
          ) : null}
        </>
      }
    >
      <div className="mbot-soul-drawer__content">
        <SoulInspectorMeta partner={partner} />
        <SoulCapabilityPills partner={partner} />
        <SoulDocumentSection partner={partner} blocks={blocks} isInitialLoading={isInitialLoading} />
      </div>
    </Drawer>
  );
}
