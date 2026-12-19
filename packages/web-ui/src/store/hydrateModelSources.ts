/** Purpose: Hydrate model availability and effort data before chat selection.
 * Context: Bootstrap and reconnect share stale-generation protection.
 * Exports: hydrateModelSources. */
import type { StoreRuntime } from './daemonSse.ts';

export async function hydrateModelSources(rt: StoreRuntime, isStale: () => boolean): Promise<void> {
  const client = rt.getClient();
  await Promise.allSettled([
    async () => {
      const snap = await client.listClaudeProviders?.();
      if (!snap || isStale()) return;
      rt.setState((prev) => ({ ...prev, claudeProviders: snap.providers, activeClaudeProviderId: snap.activeProviderId }));
    },
    async () => {
      const snap = await client.listAgyApiProviders?.();
      if (snap && !isStale()) rt.setState((prev) => ({ ...prev, agyApiProviders: snap.providers }));
    },
    async () => {
      const modelsCatalog = await client.getModelsCatalog?.(false);
      if (modelsCatalog && !isStale()) rt.setState((prev) => ({ ...prev, modelsCatalog }));
    },
  ].map((load) => load()));
}
