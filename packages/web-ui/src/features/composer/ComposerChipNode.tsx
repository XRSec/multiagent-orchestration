/**
 * Purpose: TipTap inline atomic NodeView for /skill, @partner, and mbot:// deep-link chips inside ComposerRichEditor.
 * Context: Provides Cindy/Claude Desktop parity inline pills with lossless plain-text copy/paste via renderText.
 * Exports/Usage: Export ComposerChipNode from './ComposerChipNode.tsx'.
 * Prerequisites: @tiptap/core, @tiptap/react, lucide-react, ./composerEditorHandle.ts.
 */
import { Node, mergeAttributes } from '@tiptap/core';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { CornerDownRight, MessagesSquare, Sparkles } from 'lucide-react';
import type { ComposerChipAttrs, ComposerChipKind } from './composerEditorHandle.ts';

function readAttrString(el: Element, key: string): string | undefined {
  const val = el.getAttribute(key);
  return val && val.length > 0 ? val : undefined;
}

function makeOptionalAttr(attrName: string) {
  return {
    default: undefined,
    parseHTML: (el: Element) => readAttrString(el, attrName),
    renderHTML: (attrs: Record<string, unknown>, propKey?: string) => {
      const val = propKey ? attrs[propKey] : undefined;
      return typeof val === 'string' && val.length > 0 ? { [attrName]: val } : {};
    },
  };
}

function formatMentionDisplay(attrs: ComposerChipAttrs): string {
  const base = (attrs.label || attrs.id || '').trim();
  if (!base) return '@';
  return base.startsWith('@') ? base : `@${base}`;
}

function resolveChipDisplayText(attrs: ComposerChipAttrs): string {
  if (attrs.kind === 'mention') return formatMentionDisplay(attrs);
  if (attrs.kind === 'link') return attrs.label || attrs.convId || attrs.id;
  return attrs.label || attrs.id;
}

function resolveChipTooltip(attrs: ComposerChipAttrs): string {
  if (attrs.kind === 'quote') return attrs.description || attrs.label || attrs.raw;
  if (attrs.kind === 'skill') {
    const raw = attrs.raw || `/${attrs.id}`;
    return attrs.description ? `${raw} · ${attrs.description}` : raw;
  }
  if (attrs.kind === 'mention') return attrs.raw || `@${attrs.id}`;
  return attrs.href || attrs.raw;
}

function renderChipIcon(attrs: ComposerChipAttrs) {
  if (attrs.kind === 'quote') return <span className="mbot-inline-chip__quote-mark" aria-hidden="true">“</span>;
  if (attrs.kind === 'skill') return <Sparkles size={12} aria-hidden="true" className="mbot-inline-chip__icon" />;
  if (attrs.kind === 'link') {
    return attrs.messageId
      ? <MessagesSquare size={12} aria-hidden="true" className="mbot-inline-chip__icon" />
      : <CornerDownRight size={12} aria-hidden="true" className="mbot-inline-chip__icon" />;
  }
  return null;
}

function ComposerChipNodeView({ node, selected }: NodeViewProps) {
  const attrs = node.attrs as ComposerChipAttrs;
  const kind: ComposerChipKind = attrs.kind || 'skill';
  const displayText = resolveChipDisplayText(attrs);
  const tooltip = resolveChipTooltip(attrs);
  const chipClass = `mbot-inline-chip mbot-inline-chip--${kind}${selected ? ' mbot-inline-chip--selected' : ''}`;

  return (
    <NodeViewWrapper
      as="span"
      className={chipClass}
      contentEditable={false}
      data-composer-chip=""
      data-testid="composer-inline-chip"
      data-chip-kind={kind}
      data-chip-id={attrs.id}
      title={tooltip}
      aria-label={displayText}
    >
      {renderChipIcon(attrs)}
      <span className="mbot-inline-chip__label">{displayText}</span>
      {kind === 'skill' && attrs.sourceLabel ? (
        <span className="mbot-inline-chip__badge">{attrs.sourceLabel}</span>
      ) : null}
    </NodeViewWrapper>
  );
}

export const ComposerChipNode = Node.create({
  name: 'composerChip',
  inline: true,
  group: 'inline',
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      kind: {
        default: 'skill',
        parseHTML: (el) => (el.getAttribute('data-chip-kind') as ComposerChipKind) || 'skill',
        renderHTML: (attrs) => ({ 'data-chip-kind': attrs.kind }),
      },
      raw: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-chip-raw') ?? '',
        renderHTML: (attrs) => ({ 'data-chip-raw': attrs.raw }),
      },
      id: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-chip-id') ?? '',
        renderHTML: (attrs) => ({ 'data-chip-id': attrs.id }),
      },
      label: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-chip-label') ?? '',
        renderHTML: (attrs) => ({ 'data-chip-label': attrs.label }),
      },
      sourceLabel: {
        ...makeOptionalAttr('data-chip-source'),
        renderHTML: (attrs) =>
          typeof attrs.sourceLabel === 'string' && attrs.sourceLabel ? { 'data-chip-source': attrs.sourceLabel } : {},
      },
      description: {
        ...makeOptionalAttr('data-chip-description'),
        renderHTML: (attrs) =>
          typeof attrs.description === 'string' && attrs.description ? { 'data-chip-description': attrs.description } : {},
      },
      href: {
        ...makeOptionalAttr('data-chip-href'),
        renderHTML: (attrs) => (typeof attrs.href === 'string' && attrs.href ? { 'data-chip-href': attrs.href } : {}),
      },
      convId: {
        ...makeOptionalAttr('data-chip-conv-id'),
        renderHTML: (attrs) =>
          typeof attrs.convId === 'string' && attrs.convId ? { 'data-chip-conv-id': attrs.convId } : {},
      },
      messageId: {
        ...makeOptionalAttr('data-chip-msg-id'),
        renderHTML: (attrs) =>
          typeof attrs.messageId === 'string' && attrs.messageId ? { 'data-chip-msg-id': attrs.messageId } : {},
      },
    };
  },

  parseHTML() {
    return [{ tag: 'span[data-composer-chip]' }];
  },

  renderText({ node }) {
    return String(node.attrs.raw ?? '');
  },

  renderHTML({ HTMLAttributes, node }) {
    const attrs = node.attrs as ComposerChipAttrs;
    const kind: ComposerChipKind = attrs.kind || 'skill';
    return [
      'span',
      mergeAttributes(HTMLAttributes, {
        'data-composer-chip': '',
        class: `mbot-inline-chip mbot-inline-chip--${kind}`,
        contenteditable: 'false',
      }),
      resolveChipDisplayText(attrs),
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(ComposerChipNodeView);
  },
});
