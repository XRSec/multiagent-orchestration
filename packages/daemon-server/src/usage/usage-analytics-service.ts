/**
 * Purpose: High-level Token Usage Analytics service coordinating multi-source discovery, incremental cache, and aggregation.
 * Context: Instantiated lazily by usage-analytics-routes.ts so daemon-http-server.ts and orchestrator/index.ts stay under 500L.
 * Exports/Usage: Export UsageAnalyticsService and UsageAnalyticsServiceOptions from './usage-analytics-service.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ./agy-usage-reader.ts, ./claude-usage-reader.ts, ./usage-scan-cache.ts, ./usage-aggregator.ts.
 */
import { discoverAgyUsageFiles } from './agy-usage-reader.ts';
import { discoverClaudeUsageFiles } from './claude-usage-reader.ts';
import type { UsageSourceRoots, UsageSummaryQuery, UsageSummarySnapshot } from './types.ts';
import { aggregateUsageSummary } from './usage-aggregator.ts';
import { buildPartnerAttributionIndex } from './usage-partner-attribution.ts';
import { UsageScanCache } from './usage-scan-cache.ts';

export interface UsageAnalyticsServiceOptions {
  readonly roots?: UsageSourceRoots;
}

export class UsageAnalyticsService {
  readonly #roots: UsageSourceRoots | undefined;
  readonly #cache: UsageScanCache;

  constructor(options?: UsageAnalyticsServiceOptions) {
    this.#roots = options?.roots;
    this.#cache = new UsageScanCache({
      stateDir: options?.roots?.stateDir,
      disableDiskCache: options?.roots?.disableDiskCache,
    });
  }

  getSummary(query: UsageSummaryQuery): UsageSummarySnapshot {
    const files = [
      ...discoverAgyUsageFiles(this.#roots),
      ...discoverClaudeUsageFiles(this.#roots),
    ];
    const scanResult = this.#cache.scan(files, { forceRescan: query.refresh });
    const attribution = buildPartnerAttributionIndex(this.#roots);
    return aggregateUsageSummary(scanResult.records, query, scanResult.stats, attribution);
  }
}
