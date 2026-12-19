/** Purpose: Share scoped window observations between session selection and epoch transitions.
 * Context: One instance per session pool, reading current model, provider and profile on demand.
 * Usage: EpochRolloverRuntime.resolve at lease checks, prompt assembly and settlement. */
import { resolveScopedRuntimeConfig } from '../db/thread-runtime-config-store.ts';
import type { HarnessId, SessionLeasePolicy } from '@multiagent/agent-bridge/contracts';
import { buildScopeKey, type DaemonSqliteStore } from '../db/sqlite-store.ts';
import type { EngineService } from '../engines/engine-service.ts';
import { resolveModelOrRouteSelection } from '../engines/model-harness-router.ts';
import type { SmartRouteStore } from '../engines/smart-route-store.ts';
import { resolveEffectiveRoutingModel } from './default-startup-route-helper.ts';
import { positiveWindow, resolveEpochRolloverPolicy, type ClaudeRolloverProfile } from './epoch-rollover-policy.ts';

interface Scope {
  conversationId: string;
  threadId?: string | null;
  partnerId: string;
  harness?: HarnessId;
  modelId?: string;
  providerId?: string;
}
interface RuntimeOptions {
  store: DaemonSqliteStore;
  leasePolicy?: Partial<SessionLeasePolicy>;
  getEngine?: () => EngineService | undefined;
  getSession?: (key: string) => { harness: HarnessId; modelOverride?: string; providerId?: string } | undefined;
  routes?: SmartRouteStore;
  defaultModel?: () => string | null | undefined;
  prewarmTokens?: number;
  rolloverTokens?: number;
  idleRolloverMinTokens?: number;
  claudeRolloverProfile?: ClaudeRolloverProfile;
}

function providerFor(engine: EngineService | undefined, providerId?: string) {
  const config = engine?.configStore?.getConfig?.();
  const id = providerId ?? config?.activeClaudeProviderId;
  if (id) return config?.claudeProviders?.find((p) => p.id === id);
  return engine?.configStore?.getActiveClaudeProvider?.();
}

function declaredWindow(model?: { contextWindow?: number; maxContextTokens?: string | number }) {
  return positiveWindow(model?.contextWindow) ?? positiveWindow(model?.maxContextTokens);
}

function catalogCapacity(engine: EngineService | undefined, harness: HarnessId, modelId?: string, id?: string) {
  return declaredWindow(engine?.getCachedModelsCatalog?.().models.find((m) =>
    m.engine === harness && m.id === modelId && (!id || !m.providerId || m.providerId === id)));
}

function capacity(engine: EngineService | undefined, harness: HarnessId, model?: string, providerId?: string) {
  const provider = harness === 'claude-code' ? providerFor(engine, providerId) : undefined;
  const id = provider?.id ?? providerId;
  const modelId = !model || model === 'inherit' ? provider?.modelSlots?.defaultModel : model;
  const item = provider?.models?.find((m) => m.id === modelId);
  const providerMaxContextTokens = positiveWindow(provider?.modelSlots?.maxContextTokens)
    ?? declaredWindow(item) ?? catalogCapacity(engine, harness, modelId, id);
  return { modelId, providerMaxContextTokens, providerId: id };
}

export class EpochRolloverRuntime {
  readonly #options: RuntimeOptions;
  readonly #windows = new Map<string, { identity: string; window: number }>();
  getProfile?: () => ClaudeRolloverProfile | undefined;

  constructor(options: RuntimeOptions) { this.#options = options; }
  get leasePolicy() { return this.#options.leasePolicy; }

  #fallbackModel(input: Scope, harness: HarnessId) {
    const { store, defaultModel, routes, getEngine } = this.#options;
    const model = resolveEffectiveRoutingModel({
      convModelOverride: resolveScopedRuntimeConfig(store, input.conversationId, input.threadId)?.modelOverride,
      partnerDefaultModel: store.getPartner(input.partnerId)?.defaultModel, defaultStartupModel: defaultModel?.(),
    });
    if (model?.startsWith('route:') && routes) {
      return resolveModelOrRouteSelection(model, routes.listRoutes(), undefined, { explicitHarness: harness, engineService: getEngine?.() })?.modelId;
    }
    return model;
  }

  #target(input: Scope, key: string) {
    const session = this.#options.getSession?.(key);
    const harness = input.harness ?? session?.harness ?? 'agy';
    const current = session?.harness === harness ? session : undefined;
    const model = input.modelId ?? current?.modelOverride ?? this.#fallbackModel(input, harness);
    const source = capacity(this.#options.getEngine?.(), harness, model, input.providerId ?? current?.providerId);
    return { harness, ...source };
  }

  #observe(key: string, identity: string, reported?: number) {
    const window = positiveWindow(reported);
    if (window) {
      this.#windows.delete(key);
      this.#windows.set(key, { identity, window });
      if (this.#windows.size > 4096) this.#windows.delete(this.#windows.keys().next().value!);
    }
    const cached = this.#windows.get(key);
    return cached?.identity === identity ? cached.window : undefined;
  }

  resolve(input: Scope, reported?: number) {
    const key = buildScopeKey(input.conversationId, input.threadId, input.partnerId);
    const target = this.#target(input, key);
    const identity = JSON.stringify([target.harness, target.providerId, target.modelId]);
    const opts = this.#options;
    const policy = resolveEpochRolloverPolicy({ ...target, reportedContextWindow: this.#observe(key, identity, reported),
      rolloverProfile: target.harness === 'claude-code' ? this.getProfile?.() ?? opts.claudeRolloverProfile : undefined,
      idleRolloverMinTokens: opts.idleRolloverMinTokens ?? this.leasePolicy?.idleRolloverMinTokens });
    return { ...policy, hardRolloverTokens: opts.rolloverTokens ?? this.leasePolicy?.tokenWatermark ?? policy.hardRolloverTokens,
      softPrewarmTokens: opts.prewarmTokens ?? policy.softPrewarmTokens };
  }
}
