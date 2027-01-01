/**
 * Purpose: Per-conversation serial FIFO queue and timeout-race helper for CompanionDistillerService.
 * Context: Extracted from ./companion-distiller.ts to keep modules <= 500 lines and support conversation-level cancellation.
 * Exports/Usage: Export CompanionSessionQueue and raceWithTimeout from './companion-session-queue.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly).
 */
interface QueuedTask<T> {
  task: () => Promise<T>;
  readonly coalesceKey?: string;
  readonly resolvers: Array<(value: T) => void>;
  readonly rejecters: Array<(reason: unknown) => void>;
}

interface ConversationLane {
  running: boolean;
  readonly items: Array<QueuedTask<unknown>>;
  readonly idleWaiters: Array<() => void>;
}

export class CompanionSessionQueue {
  private readonly lanes = new Map<string, ConversationLane>();

  private getOrCreateLane(conversationId: string): ConversationLane {
    let lane = this.lanes.get(conversationId);
    if (!lane) {
      lane = { running: false, items: [], idleWaiters: [] };
      this.lanes.set(conversationId, lane);
    }
    return lane;
  }

  enqueue<T>(
    conversationId: string,
    task: () => Promise<T>,
    options?: { readonly coalesceKey?: string },
  ): Promise<T> {
    const lane = this.getOrCreateLane(conversationId);
    return new Promise<T>((resolve, reject) => {
      const tail = lane.items[lane.items.length - 1];
      if (options?.coalesceKey && tail && tail.coalesceKey === options.coalesceKey) {
        tail.task = task as () => Promise<unknown>;
        tail.resolvers.push(resolve as (value: unknown) => void);
        tail.rejecters.push(reject);
        return;
      }
      lane.items.push({
        task: task as () => Promise<unknown>,
        coalesceKey: options?.coalesceKey,
        resolvers: [resolve as (value: unknown) => void],
        rejecters: [reject],
      });
      if (!lane.running) void this.pumpLane(conversationId, lane);
    });
  }

  clearConversation(conversationId: string): number {
    const lane = this.lanes.get(conversationId);
    if (!lane) return 0;
    const dropped = lane.items.splice(0, lane.items.length);
    for (const item of dropped) {
      for (const resolve of item.resolvers) resolve(null);
    }
    if (!lane.running) this.notifyIdle(conversationId, lane);
    return dropped.length;
  }

  private async pumpLane(conversationId: string, lane: ConversationLane): Promise<void> {
    lane.running = true;
    try {
      while (lane.items.length > 0) {
        const next = lane.items.shift();
        if (!next) continue;
        await this.executeQueuedTask(next);
      }
    } finally {
      lane.running = false;
      this.notifyIdle(conversationId, lane);
    }
  }

  private async executeQueuedTask(item: QueuedTask<unknown>): Promise<void> {
    try {
      const result = await item.task();
      for (const resolve of item.resolvers) resolve(result);
    } catch (error) {
      for (const reject of item.rejecters) reject(error);
    }
  }

  private notifyIdle(conversationId: string, lane: ConversationLane): void {
    while (lane.idleWaiters.length > 0) {
      const wake = lane.idleWaiters.shift();
      wake?.();
    }
    if (lane.items.length === 0 && !lane.running) {
      this.lanes.delete(conversationId);
    }
  }

  drain(conversationId: string): Promise<void> {
    const lane = this.lanes.get(conversationId);
    if (!lane || (!lane.running && lane.items.length === 0)) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      lane.idleWaiters.push(resolve);
    });
  }

  getPendingCount(conversationId: string): number {
    return this.lanes.get(conversationId)?.items.length ?? 0;
  }
}

export async function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout?: () => void,
): Promise<{ timedOut: boolean; value?: T }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then((value) => ({ timedOut: false, value })),
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => {
          onTimeout?.();
          resolve({ timedOut: true });
        }, Math.max(1, timeoutMs));
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
