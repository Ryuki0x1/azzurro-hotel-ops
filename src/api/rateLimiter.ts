import { redactSecrets } from '../config.js';
import type { RateLimiterStats, RequestPriority } from '../types/contracts.js';

export const MAX_RATE_LIMIT_PER_SEC = 3.5;
export const MAX_RATE_LIMIT_BURST = 3;
const ROLLING_WINDOW_MS = 1_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

export interface PriorityRateLimiterOptions {
  maxPerSec?: number;
  burst?: number;
}

export type RateLimiterLike = Pick<
  PriorityRateLimiter,
  'schedule' | 'penalize' | 'recordRetry' | 'recordError' | 'getStats'
>;

interface QueuedTask {
  execute: () => void;
  reject: (err: unknown) => void;
}

const LANE_COUNT = 4;

export class PriorityRateLimiter {
  private readonly maxPerSec: number;
  private readonly burst: number;
  private readonly maxStartsPerWindow: number;
  private readonly lanes: [QueuedTask[], QueuedTask[], QueuedTask[], QueuedTask[]] = [
    [],
    [],
    [],
    [],
  ];

  private tokens: number;
  private lastRefillMs: number;
  private blockedUntilMs = 0;
  private startTimestamps: number[] = [];
  private timer: NodeJS.Timeout | null = null;
  private microtaskScheduled = false;

  private totalExecuted = 0;
  private totalRetries = 0;
  private last429At: string | null = null;
  private lastError: string | null = null;

  constructor(options: PriorityRateLimiterOptions = {}) {
    const maxPerSec = options.maxPerSec ?? MAX_RATE_LIMIT_PER_SEC;
    const burst = options.burst ?? MAX_RATE_LIMIT_BURST;

    if (
      !Number.isFinite(maxPerSec) ||
      maxPerSec <= 0 ||
      maxPerSec > MAX_RATE_LIMIT_PER_SEC
    ) {
      throw new RangeError(
        `Invalid rate limiter maxPerSec: ${String(maxPerSec)} (must be > 0 and <= ${MAX_RATE_LIMIT_PER_SEC})`,
      );
    }
    if (!Number.isFinite(burst) || burst < 1 || burst > MAX_RATE_LIMIT_BURST) {
      throw new RangeError(
        `Invalid rate limiter burst: ${String(burst)} (must be >= 1 and <= ${MAX_RATE_LIMIT_BURST})`,
      );
    }

    this.maxPerSec = maxPerSec;
    this.burst = burst;
    // Cap starts per rolling 1000ms window (<= 4 at default 3.5/s) so the first
    // second under continuous demand never fires 5-6 starts.
    this.maxStartsPerWindow = Math.max(1, Math.min(5, Math.ceil(maxPerSec)));
    this.tokens = burst;
    this.lastRefillMs = Date.now();
  }

  schedule<T>(fn: () => Promise<T>, priority: RequestPriority = 2): Promise<T> {
    const laneIndex = this.normalizePriority(priority);
    return new Promise<T>((resolve, reject) => {
      const task: QueuedTask = {
        execute: () => {
          this.totalExecuted += 1;
          try {
            Promise.resolve(fn()).then(resolve, reject);
          } catch (err) {
            reject(err);
          }
        },
        reject,
      };
      this.lanes[laneIndex].push(task);
      this.schedulePump();
    });
  }

  penalize(delayMs: number): void {
    const now = Date.now();
    const safeDelay = Number.isFinite(delayMs) ? Math.max(0, delayMs) : 0;
    this.blockedUntilMs = Math.max(this.blockedUntilMs, now + safeDelay);
    this.tokens = 0;
    this.lastRefillMs = now;
    this.last429At = new Date(now).toISOString();

    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.getQueuedCount() > 0) {
      this.scheduleTimer(this.computeWaitMs(now));
    }
  }

  recordRetry(): void {
    this.totalRetries += 1;
  }

  recordError(msg: string): void {
    this.lastError = redactSecrets(msg, []);
  }

  getStats(): RateLimiterStats {
    const now = Date.now();
    this.refill(now);
    this.pruneWindow(now);
    return {
      maxPerSec: this.maxPerSec,
      availableTokens: Math.max(0, Math.min(this.burst, this.tokens)),
      queuedCount: this.getQueuedCount(),
      totalExecuted: this.totalExecuted,
      totalRetries: this.totalRetries,
      last429At: this.last429At,
      lastError: this.lastError,
    };
  }

  clear(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.microtaskScheduled = false;

    const err = new Error('PriorityRateLimiter cleared');
    for (const lane of this.lanes) {
      while (lane.length > 0) {
        const task = lane.shift();
        task?.reject(err);
      }
    }
  }

  private normalizePriority(priority: RequestPriority): 0 | 1 | 2 | 3 {
    if (priority === 0 || priority === 1 || priority === 2 || priority === 3) {
      return priority;
    }
    return 2;
  }

  private getQueuedCount(): number {
    return (
      this.lanes[0].length +
      this.lanes[1].length +
      this.lanes[2].length +
      this.lanes[3].length
    );
  }

  private dequeueNext(): QueuedTask | undefined {
    for (let i = 0; i < LANE_COUNT; i++) {
      const lane = this.lanes[i];
      if (lane && lane.length > 0) {
        return lane.shift();
      }
    }
    return undefined;
  }

  private pruneWindow(now: number): void {
    const cutoff = now - ROLLING_WINDOW_MS;
    while (this.startTimestamps.length > 0 && this.startTimestamps[0]! <= cutoff) {
      this.startTimestamps.shift();
    }
  }

  private refill(now: number): void {
    if (now < this.blockedUntilMs) {
      this.lastRefillMs = now;
      return;
    }
    if (this.lastRefillMs < this.blockedUntilMs) {
      this.lastRefillMs = this.blockedUntilMs;
    }
    const elapsedSec = Math.max(0, (now - this.lastRefillMs) / 1000);
    if (elapsedSec > 0) {
      this.tokens = Math.min(this.burst, this.tokens + elapsedSec * this.maxPerSec);
      this.lastRefillMs = now;
    }
  }

  private computeWaitMs(now: number): number {
    const penaltyWaitMs = Math.max(0, this.blockedUntilMs - now);
    const tokenDeficit = Math.max(0, 1 - this.tokens);
    const tokenWaitMs = (tokenDeficit / this.maxPerSec) * 1000;
    const tokenRefillWaitMs = penaltyWaitMs + tokenWaitMs;
    const windowWaitMs =
      this.startTimestamps.length >= this.maxStartsPerWindow
        ? Math.max(0, this.startTimestamps[0]! + ROLLING_WINDOW_MS - now)
        : 0;
    return Math.max(1, Math.ceil(Math.max(tokenRefillWaitMs, windowWaitMs)));
  }

  private schedulePump(): void {
    if (this.timer !== null || this.microtaskScheduled) {
      return;
    }
    this.microtaskScheduled = true;
    queueMicrotask(() => {
      this.microtaskScheduled = false;
      this.pump();
    });
  }

  private scheduleTimer(waitMs: number): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
    }
    const clampedWait = Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.ceil(waitMs)));
    this.timer = setTimeout(() => {
      this.timer = null;
      this.pump();
    }, clampedWait);
  }

  private pump(): void {
    while (this.getQueuedCount() > 0) {
      const now = Date.now();
      this.refill(now);
      this.pruneWindow(now);

      if (
        now < this.blockedUntilMs ||
        this.tokens < 1 ||
        this.startTimestamps.length >= this.maxStartsPerWindow
      ) {
        this.scheduleTimer(this.computeWaitMs(now));
        return;
      }

      const task = this.dequeueNext();
      if (!task) {
        return;
      }

      this.tokens = Math.max(0, this.tokens - 1);
      this.startTimestamps.push(now);
      task.execute();
    }
  }
}
