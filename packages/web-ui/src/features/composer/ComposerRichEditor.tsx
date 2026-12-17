/**
 * Purpose: Modular TipTap v3 rich composer with inline atomic chips, CJK IME safety, and imperative ComposerEditorHandle.
 * Context: Replaces raw <textarea> in ComposerBar and HeroComposer while preserving draft/picker/keyboard/paste contracts.
 * Exports/Usage: Export ComposerRichEditor from './ComposerRichEditor.tsx'.
 * Prerequisites: React 19, @tiptap/react, @tiptap/pm/state, modular @tiptap/extension-* packages, ./ComposerChipNode.tsx, ./composerTokenCodec.ts.
 */
import {
  forwardRef, useEffect, useImperativeHandle, useMemo, useRef,
  type ClipboardEvent as ReactClipboardEvent, type CompositionEvent as ReactCompositionEvent,
  type ForwardedRef, type KeyboardEvent as ReactKeyboardEvent, type MutableRefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import '../../i18n/index.ts';
import Document from '@tiptap/extension-document';
import HardBreak from '@tiptap/extension-hard-break';
import History from '@tiptap/extension-history';
import Paragraph from '@tiptap/extension-paragraph';
import Placeholder from '@tiptap/extension-placeholder';
import Text from '@tiptap/extension-text';
import { TextSelection, type Selection } from '@tiptap/pm/state';
import { EditorContent, useEditor, type Content, type Editor } from '@tiptap/react';
import { ComposerChipNode } from './ComposerChipNode.tsx';
import type { ComposerChipContext, ComposerEditorHandle, ComposerRichEditorProps } from './composerEditorHandle.ts';
import {
  plainOffsetToPmPos, plainTextToTipTapDoc, pmPosToPlainOffset, tipTapDocToPlainText, type ComposerTipTapDoc,
} from './composerTokenCodec.ts';
import './composerRichEditor.css';

interface PendingSelection { readonly start: number; readonly end: number; }

interface EditorBridgeRefs {
  readonly propsRef: MutableRefObject<ComposerRichEditorProps>;
  readonly chipCtxRef: MutableRefObject<ComposerChipContext>;
  readonly editorRef: MutableRefObject<Editor | null>;
  readonly lastEmittedRef: MutableRefObject<string>;
  readonly isComposingRef: MutableRefObject<boolean>;
  readonly suppressUpdateRef: MutableRefObject<boolean>;
  readonly pendingSelectionRef: MutableRefObject<PendingSelection | null>;
}

function buildRootClassName(props: ComposerRichEditorProps): string {
  return ['mbot-composer-rich-editor', props.compact ? 'mbot-composer-rich-editor--compact' : '', props.disabled ? 'mbot-composer-rich-editor--disabled' : '', props.className ?? '']
    .filter(Boolean).join(' ');
}

function getContentArray(node: unknown): readonly unknown[] {
  if (!node || typeof node !== 'object') return [];
  const c = (node as { content?: unknown }).content;
  if (Array.isArray(c)) return c;
  const inner = c && typeof c === 'object' ? (c as { content?: unknown }).content : undefined;
  return Array.isArray(inner) ? inner : [];
}

function readChipNodeSig(child: unknown): string {
  const t = (child as { type?: unknown }).type;
  const name = typeof t === 'string' ? t : (t && typeof t === 'object' ? (t as { name?: string }).name : '');
  if (name !== 'composerChip') return '';
  const attrs = (child as { attrs?: Record<string, unknown> }).attrs ?? {};
  return ['kind', 'raw', 'id', 'label', 'sourceLabel'].map((k) => String(attrs[k] ?? '')).join(':');
}

function collectChipSignature(doc: unknown): string {
  const parts: string[] = [];
  for (const block of getContentArray(doc)) {
    for (const child of getContentArray(block)) {
      const sig = readChipNodeSig(child);
      if (sig) parts.push(sig);
    }
  }
  return parts.join('|');
}

function createClampedSelection(doc: Editor['state']['doc'], fromPos: number, toPos: number): Selection {
  const maxPos = doc.content.size;
  const safeFrom = Math.max(0, Math.min(fromPos, maxPos));
  const safeTo = Math.max(0, Math.min(toPos, maxPos));
  return safeFrom === safeTo
    ? TextSelection.near(doc.resolve(safeFrom), 1)
    : TextSelection.create(doc, safeFrom, safeTo);
}

function applyDocToEditor(
  editor: Editor,
  nextDoc: ComposerTipTapDoc,
  plainStart: number,
  plainEnd: number,
  suppressRef: MutableRefObject<boolean>,
): void {
  if (editor.isDestroyed) return;
  const parsed = editor.schema.nodeFromJSON(nextDoc);
  const tr = editor.state.tr.replaceWith(0, editor.state.doc.content.size, parsed.content);
  tr.setSelection(createClampedSelection(tr.doc, plainOffsetToPmPos(parsed, plainStart), plainOffsetToPmPos(parsed, plainEnd)));
  suppressRef.current = true;
  try { editor.view.dispatch(tr); } finally { suppressRef.current = false; }
}

function bridgePreventableEvent<T>(domEvent: Event & { defaultPrevented: boolean }, domTarget: HTMLElement, extra: Record<string, unknown>) {
  let prevented = domEvent.defaultPrevented;
  const event = {
    ...extra, nativeEvent: domEvent, currentTarget: domTarget,
    target: (domEvent.target as HTMLElement | null) ?? domTarget,
    get defaultPrevented() { return prevented; },
    isDefaultPrevented() { return prevented; },
    preventDefault() { prevented = true; domEvent.preventDefault(); },
    stopPropagation() { domEvent.stopPropagation(); },
  } as unknown as T;
  return { event, isPrevented: () => prevented };
}

function bridgeKeyboardEvent(domEvent: globalThis.KeyboardEvent, domTarget: HTMLElement) {
  return bridgePreventableEvent<ReactKeyboardEvent<HTMLElement>>(domEvent, domTarget, {
    key: domEvent.key, code: domEvent.code, keyCode: domEvent.keyCode, which: domEvent.which,
    shiftKey: domEvent.shiftKey, ctrlKey: domEvent.ctrlKey, altKey: domEvent.altKey, metaKey: domEvent.metaKey, repeat: domEvent.repeat,
  });
}

function bridgeClipboardEvent(domEvent: globalThis.ClipboardEvent, domTarget: HTMLElement) {
  return bridgePreventableEvent<ReactClipboardEvent<HTMLElement>>(domEvent, domTarget, { clipboardData: domEvent.clipboardData });
}

function bridgeCompositionEvent(domEvent: globalThis.CompositionEvent, domTarget: HTMLElement): ReactCompositionEvent<HTMLElement> {
  return {
    data: domEvent.data, nativeEvent: domEvent, currentTarget: domTarget,
    target: (domEvent.target as HTMLElement | null) ?? domTarget,
  } as unknown as ReactCompositionEvent<HTMLElement>;
}

function reconcileAndEmitUpdate(editor: Editor, refs: EditorBridgeRefs): void {
  const plain = tipTapDocToPlainText(editor.state.doc);
  const cursor = pmPosToPlainOffset(editor.state.doc, editor.state.selection.from);
  if (!refs.isComposingRef.current) {
    const expected = plainTextToTipTapDoc(plain, refs.chipCtxRef.current, { activeCursorOffset: cursor });
    if (collectChipSignature(editor.state.doc) !== collectChipSignature(expected)) {
      applyDocToEditor(editor, expected, cursor, cursor, refs.suppressUpdateRef);
    }
  }
  refs.lastEmittedRef.current = plain;
  refs.propsRef.current.onChange(plain, cursor);
}

function buildEditorProps(props: ComposerRichEditorProps, refs: EditorBridgeRefs, defaultAriaLabel: string) {
  return {
    attributes: {
      role: 'textbox', 'aria-multiline': 'true',
      'aria-label': props.ariaLabel ?? defaultAriaLabel,
      ...(props.enterKeyHint ? { enterkeyhint: props.enterKeyHint } : {}),
    },
    handleKeyDown(view: { dom: HTMLElement }, domEvent: globalThis.KeyboardEvent) {
      const handler = refs.propsRef.current.onKeyDown;
      if (!handler) return false;
      const bridged = bridgeKeyboardEvent(domEvent, view.dom);
      handler(bridged.event);
      return bridged.isPrevented();
    },
    handlePaste(view: { dom: HTMLElement }, domEvent: globalThis.ClipboardEvent) {
      const handler = refs.propsRef.current.onPaste;
      if (!handler) return false;
      const bridged = bridgeClipboardEvent(domEvent, view.dom);
      handler(bridged.event);
      return bridged.isPrevented();
    },
    handleDOMEvents: {
      compositionstart(view: { dom: HTMLElement }, domEvent: globalThis.CompositionEvent) {
        refs.isComposingRef.current = true;
        refs.propsRef.current.onCompositionStart?.(bridgeCompositionEvent(domEvent, view.dom));
        return false;
      },
      compositionend(view: { dom: HTMLElement }, domEvent: globalThis.CompositionEvent) {
        refs.isComposingRef.current = false;
        refs.propsRef.current.onCompositionEnd?.(bridgeCompositionEvent(domEvent, view.dom));
        queueMicrotask(() => {
          const ed = refs.editorRef.current;
          if (ed && !ed.isDestroyed && !refs.isComposingRef.current) reconcileAndEmitUpdate(ed, refs);
        });
        return false;
      },
    },
  };
}

function useRichEditorSync(editor: Editor | null, props: ComposerRichEditorProps, chipCtx: ComposerChipContext, refs: EditorBridgeRefs): void {
  useEffect(() => {
    if (editor && !editor.isDestroyed) editor.setEditable(!props.disabled);
  }, [editor, props.disabled]);

  useEffect(() => {
    if (!editor || editor.isDestroyed || props.value === refs.lastEmittedRef.current) return;
    refs.lastEmittedRef.current = props.value;
    const pending = refs.pendingSelectionRef.current;
    refs.pendingSelectionRef.current = null;
    const cursor = pending ? pending.start : props.value.length;
    const nextDoc = plainTextToTipTapDoc(props.value, refs.chipCtxRef.current, { activeCursorOffset: cursor });
    applyDocToEditor(editor, nextDoc, cursor, pending?.end ?? cursor, refs.suppressUpdateRef);
  }, [editor, props.value, refs]);

  useEffect(() => {
    if (!editor || editor.isDestroyed || refs.isComposingRef.current) return;
    const plain = tipTapDocToPlainText(editor.state.doc);
    const from = pmPosToPlainOffset(editor.state.doc, editor.state.selection.from);
    const to = pmPosToPlainOffset(editor.state.doc, editor.state.selection.to);
    const expected = plainTextToTipTapDoc(plain, chipCtx, { activeCursorOffset: from });
    if (collectChipSignature(editor.state.doc) !== collectChipSignature(expected)) {
      applyDocToEditor(editor, expected, from, to, refs.suppressUpdateRef);
    }
  }, [editor, chipCtx, refs]);
}

function readEditorOffset(editor: Editor | null, which: 'from' | 'to', fallback: number): number {
  if (!editor || editor.isDestroyed) return fallback;
  return pmPosToPlainOffset(editor.state.doc, which === 'from' ? editor.state.selection.from : editor.state.selection.to);
}

function useRichEditorHandle(ref: ForwardedRef<ComposerEditorHandle>, editor: Editor | null, refs: EditorBridgeRefs): void {
  useImperativeHandle(ref, () => ({
    get value() {
      return editor && !editor.isDestroyed ? tipTapDocToPlainText(editor.state.doc) : refs.propsRef.current.value;
    },
    get selectionStart() { return readEditorOffset(editor, 'from', refs.propsRef.current.value.length); },
    get selectionEnd() { return readEditorOffset(editor, 'to', refs.propsRef.current.value.length); },
    focus() { editor?.commands.focus(); },
    setSelectionRange(start: number, end: number) {
      if (!editor || editor.isDestroyed || refs.lastEmittedRef.current !== refs.propsRef.current.value) {
        refs.pendingSelectionRef.current = { start, end };
        return;
      }
      const pmFrom = plainOffsetToPmPos(editor.state.doc, start);
      const pmTo = plainOffsetToPmPos(editor.state.doc, end);
      editor.view.dispatch(editor.state.tr.setSelection(createClampedSelection(editor.state.doc, pmFrom, pmTo)));
    },
    getSelectionStart() { return readEditorOffset(editor, 'from', refs.propsRef.current.value.length); },
  }), [editor, refs]);
}

const ComposerRichEditorSsr = forwardRef<ComposerEditorHandle, ComposerRichEditorProps>(
  function ComposerRichEditorSsr(props, ref) {
    const { t } = useTranslation('composer');
    useImperativeHandle(ref, () => ({
      get value() { return props.value; },
      get selectionStart() { return props.value.length; },
      get selectionEnd() { return props.value.length; },
      focus() { /* SSR no-op. */ },
      setSelectionRange() { /* SSR no-op. */ },
      getSelectionStart() { return props.value.length; },
    }), [props.value]);

    return (
      <div
        className={buildRootClassName(props)}
        role="textbox"
        aria-multiline="true"
        aria-label={props.ariaLabel ?? t('input.ariaLabel')}
        aria-disabled={props.disabled || undefined}
        enterKeyHint={props.enterKeyHint}
        data-testid="composer-rich-editor-ssr"
        data-placeholder={props.placeholder}
      >
        {props.value}
      </div>
    );
  },
);

const ComposerRichEditorClient = forwardRef<ComposerEditorHandle, ComposerRichEditorProps>(
  function ComposerRichEditorClient(props, ref) {
    const { t } = useTranslation('composer');
    const propsRef = useRef(props);
    propsRef.current = props;
    const placeholderRef = useRef(props.placeholder);
    placeholderRef.current = props.placeholder;
    const chipCtx = useMemo<ComposerChipContext>(() => ({
      skills: props.skills, mentionCandidates: props.mentionCandidates, conversations: props.conversations,
    }), [props.skills, props.mentionCandidates, props.conversations]);
    const chipCtxRef = useRef(chipCtx);
    chipCtxRef.current = chipCtx;

    const refs = useRef<EditorBridgeRefs | null>(null);
    if (!refs.current) {
      refs.current = {
        propsRef, chipCtxRef, editorRef: { current: null }, lastEmittedRef: { current: props.value },
        isComposingRef: { current: false }, suppressUpdateRef: { current: false }, pendingSelectionRef: { current: null },
      };
    }
    const bridge = refs.current;
    const initialDoc = useMemo(() => plainTextToTipTapDoc(props.value, chipCtx), []);
    const editor = useEditor({
      extensions: [
        Document, Paragraph, Text, HardBreak, History,
        Placeholder.configure({ placeholder: () => placeholderRef.current }),
        ComposerChipNode,
      ],
      content: initialDoc as Content,
      editable: !props.disabled,
      immediatelyRender: false,
      editorProps: buildEditorProps(props, bridge, t('input.ariaLabel')),
      onUpdate({ editor: ed }) { if (!bridge.suppressUpdateRef.current) reconcileAndEmitUpdate(ed, bridge); },
      onSelectionUpdate({ editor: ed }) {
        if (bridge.suppressUpdateRef.current || bridge.isComposingRef.current) return;
        bridge.propsRef.current.onCursorChange?.(pmPosToPlainOffset(ed.state.doc, ed.state.selection.from));
      },
    });
    bridge.editorRef.current = editor;
    useRichEditorSync(editor, props, chipCtx, bridge);
    useRichEditorHandle(ref, editor, bridge);
    return <EditorContent editor={editor} className={buildRootClassName(props)} />;
  },
);

export const ComposerRichEditor = forwardRef<ComposerEditorHandle, ComposerRichEditorProps>(
  function ComposerRichEditor(props, ref) {
    return typeof window === 'undefined' || typeof document === 'undefined'
      ? <ComposerRichEditorSsr ref={ref} {...props} />
      : <ComposerRichEditorClient ref={ref} {...props} />;
  },
);
