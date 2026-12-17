/**
 * Purpose: Global top-right ToastContainer with opacity/slide transition and FLIP vertical stack animation.
 * Context: Subscribes to toastStore via useSyncExternalStore and renders active Toast notifications above modals.
 * Exports/Usage: Export ToastContainer from './ToastContainer.tsx' or './index.ts' and mount once in App.tsx.
 * Prerequisites: React 19, ./Toast.tsx, and ./toast.css.
 */
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '../../i18n/index.ts';
import { registerNotificationToastSink } from '../../utils/notificationDispatcher.ts';
import { Toast, getToastSnapshot, showToast, subscribeToastStore, type ToastItem } from './Toast.tsx';
import './toast.css';

function ToastFadeWrapper({ item, children }: { item: ToastItem; children: ReactNode }) {
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    const frameId = requestAnimationFrame(() => setMounted(true));
    return () => cancelAnimationFrame(frameId);
  }, []);

  const visible = mounted && !item.exiting;
  const innerClass = visible ? 'mbot-toast-fade__inner mbot-toast-fade__inner--visible' : 'mbot-toast-fade__inner';

  return (
    <div className="mbot-toast-fade" data-toast-id={item.id} data-exiting={item.exiting ? 'true' : undefined}>
      <div className={innerClass}>{children}</div>
    </div>
  );
}

function applyFlipStackAnimation(container: HTMLElement, prevTops: Map<string, number>): Map<string, number> {
  const wrappers = container.querySelectorAll<HTMLElement>('[data-toast-id]');
  for (const el of wrappers) {
    el.style.transform = '';
    el.style.transition = 'none';
  }
  const naturalTops = new Map<string, number>();
  for (const el of wrappers) {
    const id = el.dataset.toastId;
    if (id) naturalTops.set(id, el.getBoundingClientRect().top);
  }
  for (const el of wrappers) {
    const id = el.dataset.toastId;
    if (!id || el.dataset.exiting === 'true') continue;
    const prevTop = prevTops.get(id);
    if (prevTop === undefined) continue;
    const newTop = naturalTops.get(id) ?? prevTop;
    const deltaY = prevTop - newTop;
    if (Math.abs(deltaY) < 1) continue;
    el.style.transform = `translateY(${deltaY}px)`;
    requestAnimationFrame(() => {
      el.style.transition = 'transform 200ms cubic-bezier(0.16, 1, 0.3, 1)';
      el.style.transform = '';
    });
  }
  return naturalTops;
}

export function ToastContainer() {
  const { t } = useTranslation('common');
  const items = useSyncExternalStore(subscribeToastStore, getToastSnapshot, getToastSnapshot);
  const containerRef = useRef<HTMLDivElement>(null);
  const prevTopsRef = useRef<Map<string, number>>(new Map());

  useEffect(() => registerNotificationToastSink(showToast), []);

  useLayoutEffect(() => {
    if (!containerRef.current) return;
    prevTopsRef.current = applyFlipStackAnimation(containerRef.current, prevTopsRef.current);
  });

  return (
    <div ref={containerRef} className="mbot-toast-container" aria-label={t('toast.systemNotifications')}>
      {items.map((item) => (
        <ToastFadeWrapper key={item.id} item={item}>
          <Toast item={item} />
        </ToastFadeWrapper>
      ))}
    </div>
  );
}
