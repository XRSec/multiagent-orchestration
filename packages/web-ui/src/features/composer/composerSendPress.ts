/** Purpose: Bind send modes to the shared hold gesture and desktop context menu.
 * Context: Native touch callouts must never bypass the hold threshold.
 * Usage: useComposerSendPress supplies the primary button props and the portal state. */
import { useRef, type MouseEvent, type PointerEvent } from 'react';
import { useHapticMenu } from '../../components/ui/HapticMenu.tsx';

export function canOpenSendContext(enabled: boolean, pointerType: string) {
  return enabled && pointerType !== 'touch';
}

export function useComposerSendPress(enabled: boolean) {
  const menu = useHapticMenu(enabled);
  const pointerType = useRef('');
  const onPointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    pointerType.current = event.pointerType;
    menu.bind.onPointerDown(event);
  };
  const onContextMenu = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    const native = event.nativeEvent;
    const source = 'pointerType' in native && native.pointerType ? String(native.pointerType) : pointerType.current;
    if (canOpenSendContext(enabled, source)) menu.openAt(event.currentTarget);
  };
  return { menu, buttonProps: {
    ...menu.bind, onPointerDown, onContextMenu,
    'aria-haspopup': enabled ? 'menu' as const : undefined,
    'aria-expanded': enabled ? menu.state.open : undefined,
  } };
}
