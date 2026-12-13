/**
 * Purpose: Crisp Cindy-style RegisteredPartnerRecord card with avatar, resolved model/smart-route badge, concise capability counts, and dedicated chat launch.
 * Context: Rendered inside PartnersView responsive grid; keeps Epoch diagnostics tucked inside PartnerSoulDrawer and PartnerEditorDrawer.
 * Exports/Usage: Export PartnerCard and PartnerCardProps from './PartnerCard.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../../types/index.ts.
 */
import { BookOpen, CopyPlus, MessageSquare, Plug, Settings2, Sparkles, Trash2, Wrench } from 'lucide-react';
import { Badge, Button, Tooltip } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import {
  extractSmartRouteId,
  type CatalogModelEntry,
  type RegisteredPartnerRecord,
  type SmartRouteRecord,
} from '../../types/index.ts';
import { getPartnerDisplayName } from '../sidebar/sidebarSelectors.ts';
import { EntityAvatar } from '../avatar/index.ts';
import { isCustomDeletablePartner, isDefaultPartnerId } from './partnerEditorModel.ts';
import { resolvePartnerLaunchSpec } from './partnerSoulMarkdown.ts';

export interface PartnerCardProps {
  partner: RegisteredPartnerRecord;
  startingChat: boolean;
  actionError: string | null;
  onStartDm: (partner: RegisteredPartnerRecord) => void;
  onOpenSoul?: (partner: RegisteredPartnerRecord) => void;
  onEditPartner?: (partner: RegisteredPartnerRecord) => void;
  onDeletePartner?: (partner: RegisteredPartnerRecord) => void;
  onClone?: () => void;
}

interface PartnerModelDisplay {
  readonly label: string;
  readonly isRoute: boolean;
  readonly isInherit: boolean;
  readonly tooltip: string;
}

function resolvePartnerModelDisplay(
  partner: RegisteredPartnerRecord,
  smartRoutes: readonly SmartRouteRecord[],
  modelsCatalog: readonly CatalogModelEntry[],
): PartnerModelDisplay {
  const rawModel = (partner.defaultModel ?? partner.model ?? '').trim();
  if (rawModel) {
    const routeId = extractSmartRouteId(rawModel);
    if (routeId) {
      const route = smartRoutes.find((r) => r.id === routeId);
      const routeName = route?.name.trim() || routeId;
      const sourceCount = route?.sources.length ?? 0;
      const tooltip = route
        ? `智能路由 · ${routeName}（${sourceCount} 个按序来源）`
        : `智能路由 · ${routeName}`;
      return { label: `✨ ${routeName}`, isRoute: true, isInherit: false, tooltip };
    }
    const matched = modelsCatalog.find((m) => m.id === rawModel);
    const modelLabel = matched?.name.trim() || rawModel;
    return { label: modelLabel, isRoute: false, isInherit: false, tooltip: `绑定模型 · ${rawModel}` };
  }
  const spec = resolvePartnerLaunchSpec(partner);
  if (partner.modelTier && partner.modelTier !== 'inherit') {
    return {
      label: `跟随会话 · ${spec.modelTierLabel}`,
      isRoute: false,
      isInherit: true,
      tooltip: `未绑定固定模型，默认档位 ${spec.modelTierLabel}`,
    };
  }
  return { label: '跟随会话模型', isRoute: false, isInherit: true, tooltip: '未绑定固定模型，跟随当前会话选择' };
}

function CapabilityCountPill({
  icon,
  label,
  items,
}: {
  icon: 'skills' | 'mcp' | 'tools';
  label: string;
  items: readonly string[];
}) {
  const Icon = icon === 'skills' ? Sparkles : icon === 'mcp' ? Plug : Wrench;
  const tip = items.length > 0 ? `${label}: ${items.join(', ')}` : `${label}: 暂未挂载`;
  return (
    <Tooltip content={tip}>
      <span className="mbot-partner-card__cap-pill" aria-label={`${label} ${items.length}`}>
        <Icon size={11} aria-hidden="true" />
        <span>{label} {items.length}</span>
      </span>
    </Tooltip>
  );
}

function PartnerCardHeader({
  partner,
  displayName,
  displayId,
  isDefaultAgent,
}: {
  partner: RegisteredPartnerRecord;
  displayName: string;
  displayId: string;
  isDefaultAgent: boolean;
}) {
  return (
    <header className="mbot-partner-card__head">
      <div className="mbot-partner-card__identity-row">
        <EntityAvatar
          id={partner.partnerId}
          name={displayName}
          avatar={partner.avatar}
          avatarColor={partner.avatarColor}
          size="lg"
          className={isDefaultAgent ? 'mbot-partner-card__avatar--default' : undefined}
        />
        <div className="mbot-partner-card__identity">
          <div className="mbot-partner-card__title-line">
            <h3 className="mbot-partner-card__name">{displayName}</h3>
            {isDefaultAgent ? (
              <Badge tone="accent" size="xs">默认</Badge>
            ) : partner.guideOnly ? (
              <Badge tone="outline" size="xs">参考模板 · 不可选用</Badge>
            ) : partner.readOnly ? (
              <Badge tone="outline" size="xs">内置</Badge>
            ) : null}
          </div>
          <span className="mbot-partner-card__id">@{displayId}</span>
        </div>
      </div>
    </header>
  );
}

function PartnerCardActions({ partner, isReadOnly, startingChat, onStartDm, onEditPartner, onClone }: {
  partner: RegisteredPartnerRecord;
  isReadOnly: boolean;
  startingChat: boolean;
  onStartDm: (partner: RegisteredPartnerRecord) => void;
  onEditPartner?: (partner: RegisteredPartnerRecord) => void;
  onClone?: () => void;
}) {
  return (
    <div className="mbot-partner-card__actions">
      {onEditPartner ? (
        <Button variant="secondary" size="sm" onClick={() => onEditPartner(partner)}>
          <Settings2 size={13} />
          <span>{isReadOnly ? '查看' : '配置'}</span>
        </Button>
      ) : null}
      {!partner.guideOnly ? (
        <Button variant="cta" size="sm" loading={startingChat} onClick={() => onStartDm(partner)}>
          <MessageSquare size={13} />
          <span>对话</span>
        </Button>
      ) : onClone ? (
        <Button variant="primary" size="sm" onClick={onClone}>
          <CopyPlus size={13} />
          <span>克隆为可用伙伴</span>
        </Button>
      ) : null}
    </div>
  );
}

function PartnerCardFooter(props: Omit<PartnerCardProps, 'actionError'> & { displayName: string }) {
  const { partner, displayName, startingChat, onStartDm, onOpenSoul, onEditPartner, onDeletePartner, onClone } = props;
  const isReadOnly = Boolean(partner.readOnly || partner.guideOnly);
  const canDelete = !partner.guideOnly && isCustomDeletablePartner(partner);

  return (
    <footer className="mbot-partner-card__footer">
      <div className="mbot-partner-card__footer-meta">
        {onOpenSoul ? (
          <Tooltip content="查看 SOUL.md 宪章与运行时信息">
            <Button variant="ghost" size="xs" onClick={() => onOpenSoul(partner)}>
              <BookOpen size={13} />
              <span>SOUL.md</span>
            </Button>
          </Tooltip>
        ) : null}
        {canDelete && onDeletePartner ? (
          <Tooltip content={`删除伙伴 ${displayName}`}>
            <Button variant="ghost" size="xs" iconOnly className="mbot-partner-card__delete-btn" aria-label={`删除伙伴 ${displayName}`} onClick={() => onDeletePartner(partner)}>
              <Trash2 size={13} />
            </Button>
          </Tooltip>
        ) : null}
      </div>
      <PartnerCardActions partner={partner} isReadOnly={isReadOnly} startingChat={startingChat} onStartDm={onStartDm} onEditPartner={onEditPartner} onClone={onClone} />
    </footer>
  );
}

export function PartnerCard(props: PartnerCardProps) {
  const { partner, actionError } = props;
  const smartRoutes = useDaemonStore((s) => s.smartRoutes);
  const modelsCatalog = useDaemonStore((s) => s.modelsCatalog.models);
  const spec = resolvePartnerLaunchSpec(partner);
  const displayName = getPartnerDisplayName(partner.partnerId, [partner]);
  const displayId = isDefaultPartnerId(partner.partnerId) ? 'default' : partner.partnerId;
  const modelDisplay = resolvePartnerModelDisplay(partner, smartRoutes, modelsCatalog);

  return (
    <article className="mbot-partner-card" data-partner-id={partner.partnerId}>
      <PartnerCardHeader
        partner={partner}
        displayName={displayName}
        displayId={displayId}
        isDefaultAgent={spec.isDefaultAgent}
      />

      <p className="mbot-partner-card__desc">{partner.description || '暂无伙伴职责描述。'}</p>

      <div className="mbot-partner-card__meta-row">
        <Tooltip content={modelDisplay.tooltip}>
          <Badge
            tone={modelDisplay.isRoute ? 'info' : modelDisplay.isInherit ? 'outline' : 'neutral'}
            size="sm"
          >
            {modelDisplay.label}
          </Badge>
        </Tooltip>
        <div className="mbot-partner-card__caps">
          <CapabilityCountPill icon="skills" label="Skills" items={partner.skills} />
          <CapabilityCountPill icon="mcp" label="MCP" items={partner.mcpServers} />
          {partner.allowedTools.length > 0 ? (
            <CapabilityCountPill icon="tools" label="工具" items={partner.allowedTools} />
          ) : null}
        </div>
      </div>

      {actionError ? (
        <Badge tone="danger" size="sm">
          {actionError}
        </Badge>
      ) : null}
      <PartnerCardFooter {...props} displayName={displayName} />
    </article>
  );
}
