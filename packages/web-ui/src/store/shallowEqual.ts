/**
 * Purpose: Zero-allocation shallow equality, patch no-op detection, and memoized React useSyncExternalStore selector helpers.
 * Context: Prevents redundant store subscriber notifications and unnecessary React re-renders across @multiagent/web-ui stores.
 * Exports/Usage: Export shallowEqual, isShallowPatchNoOp, createShallowSliceSelector, getStaticStoreActions, and useShallowSelector.
 * Prerequisites: React 19 (useRef, useCallback, useSyncExternalStore), Node >= 22.18.0 (erasableSyntaxOnly: true).
 */
import { useCallback, useRef, useSyncExternalStore } from 'react';

const ownProp = Object.prototype.hasOwnProperty;

function hasOwn(target: object, key: string): boolean {
  return ownProp.call(target, key);
}

function shallowEqualArrays(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

function shallowEqualObjects(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  let countA = 0;
  for (const key in a) {
    if (!hasOwn(a, key)) continue;
    countA += 1;
    if (!hasOwn(b, key) || !Object.is(a[key], b[key])) return false;
  }
  let countB = 0;
  for (const key in b) {
    if (!hasOwn(b, key)) continue;
    countB += 1;
    if (countB > countA) return false;
  }
  return countA === countB;
}

export function shallowEqual<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && shallowEqualArrays(a, b);
  }
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && Object.is(a.getTime(), b.getTime());
  }
  return shallowEqualObjects(a as Record<string, unknown>, b as Record<string, unknown>);
}

export function isShallowPatchNoOp<S extends Record<string, unknown>>(prev: S, patch: Partial<S>): boolean {
  if (Object.is(prev, patch)) return true;
  for (const key in patch) {
    if (!hasOwn(patch, key)) continue;
    if (!hasOwn(prev, key) || !Object.is(prev[key], patch[key])) return false;
  }
  return true;
}

export function createShallowSliceSelector<S, T>(selector: (state: S) => T): (state: S) => T {
  let hasValue = false;
  let cachedSlice: T;
  return (state: S): T => {
    const nextSlice = selector(state);
    if (hasValue && shallowEqual(cachedSlice, nextSlice)) {
      return cachedSlice;
    }
    hasValue = true;
    cachedSlice = nextSlice;
    return nextSlice;
  };
}

export function useShallowSelector<S, T>(
  subscribe: (listener: () => void) => () => void,
  getSnapshot: () => S,
  selector: (state: S) => T,
): T {
  const cacheRef = useRef<{ hasValue: boolean; slice: T | undefined }>({
    hasValue: false,
    slice: undefined,
  });
  const selectorRef = useRef(selector);
  selectorRef.current = selector;

  const getSelectedSnapshot = useCallback((): T => {
    const nextSlice = selectorRef.current(getSnapshot());
    const cache = cacheRef.current;
    if (cache.hasValue && shallowEqual(cache.slice as T, nextSlice)) {
      return cache.slice as T;
    }
    cache.hasValue = true;
    cache.slice = nextSlice;
    return nextSlice;
  }, [getSnapshot]);

  return useSyncExternalStore(subscribe, getSelectedSnapshot, getSelectedSnapshot);
}

const staticActionsCache = new WeakMap<object, unknown>();

export function getStaticStoreActions<T extends object, K extends keyof T = never>(
  store: T,
  omitKeys: readonly K[] = [],
): Omit<T, K> {
  const cached = staticActionsCache.get(store);
  if (cached) return cached as Omit<T, K>;
  const omitted = new Set<string>(omitKeys as readonly string[]);
  const actions: Record<string, unknown> = {};
  for (const key in store) {
    if (!hasOwn(store, key) || omitted.has(key)) continue;
    const value = (store as Record<string, unknown>)[key];
    actions[key] = typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(store) : value;
  }
  const frozen = Object.freeze(actions) as Omit<T, K>;
  staticActionsCache.set(store, frozen);
  return frozen;
}
