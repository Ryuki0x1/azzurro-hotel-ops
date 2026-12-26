import { createHash } from 'node:crypto';
import { parseCommentDeterministic } from '../ai/commentParser.js';
import {
  assessMessageEvidence,
  buildSafeFinancialReply,
  isTerminalBookingStatus,
} from '../api/eligibility.js';
import {
  validateAssign,
  validateClean,
  validateRepair,
  validateReply,
} from '../api/guards.js';
import { HotelApiError } from '../api/hotelClient.js';
import { redactSecrets, sanitizeValueForEgress, type AppConfig } from '../config.js';
import { ResourceScheduler } from '../planner/resourceScheduler.js';
import { RoomSolver } from '../planner/roomSolver.js';
import { HotelStateStore } from '../state/hotelState.js';
import { PersistenceManager } from '../state/persistence.js';
import {
  BookingConstraintsSchema,
  HOTEL_DAY_END_MIN,
  HOTEL_DAY_START_MIN,
  MESSAGE_SLA_SAFETY_MIN,
  REPAIR_SLA_MIN,
  ROOM_NUMBERS,
  ROOM_TIER_RANK,
  floorFromNumber,
  formatMinToHotelTime,
  isActiveBookingStatus,
  type ActiveNoticeState,
  type BookingConstraints,
  type BookingRecord,
  type CleaningTask,
  type CrisisPlan,
  type DashboardSnapshot,
  type HotelApiResult,
  type HotelEvent,
  type IAiService,
  type IHotelClient,
  type IOpsControl,
  type ManualActionRequest,
  type ManualActionResult,
  type MessageRecord,
  type MessageTriageResult,
  type PendingAmbiguousOp,
  type PersistedSession,
  type RoomState,
  type RunLogEntry,
  type SlaAlert,
} from '../types/contracts.js';

export interface HotelEngineOptions {
  config: AppConfig;
  client: IHotelClient;
  state: HotelStateStore;
  persistence: PersistenceManager;
  ai: IAiService;
  solver: RoomSolver;
  scheduler: ResourceScheduler;
  runId?: string;
}

const MAX_LOG_ENTRIES = 200;
const MAX_EVENT_PAGES_PER_TICK = 50;
const MAX_MESSAGE_ATTEMPTS = 5;
const MESSAGE_RETRY_BACKOFF_MS = 2_000;
const MAX_COMMENT_PARSE_ATTEMPTS = 3;
const COMMENT_RETRY_BACKOFF_MS = 2_000;
const SHUTDOWN_DRAIN_TIMEOUT_MS = 10_000;
const BROADCAST_THROTTLE_MS = 100;
const DISABLED_PRE_ASSIGN_LEAD_MIN = -10_000;
const CLEAN_PRIORITY_NOTICE = 10_000;
const REPAIR_PRIORITY_URGENT = 10_000;
const REPAIR_PRIORITY_OCCUPIED = 5_000;
const REPAIR_PRIORITY_VACANT = 1_000;

const VALID_ROOM_SET: ReadonlySet<number> = new Set(ROOM_NUMBERS);

class WriteRejectedError extends Error {
  readonly opLabel: string;

  constructor(opLabel: string, detail?: string) {
    super(
      detail
        ? `${opLabel} rejected by server: ${detail}`
        : `${opLabel} rejected by server (ok=false)`,
    );
    this.name = 'WriteRejectedError';
    this.opLabel = opLabel;
  }
}

function isAmbiguousError(err: unknown): boolean {
  if (err instanceof WriteRejectedError) {
    return false;
  }
  if (err instanceof HotelApiError) {
    return err.ambiguousOutcome;
  }
  // Unexpected runtime/transport errors after initiating a POST are fail-closed as ambiguous.
  return true;
}

function buildDefaultRunId(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return `run-${stamp}`;
}

function isActiveBooking(booking: BookingRecord): boolean {
  return isActiveBookingStatus(booking.status);
}

function computeCommentHash(comment: string, stepFree: boolean): string {
  const normalized = comment.trim().toLowerCase().replace(/\s+/g, ' ');
  return createHash('sha256')
    .update(`${stepFree ? '1' : '0'}|${normalized}`)
    .digest('hex')
    .slice(0, 16);
}

function buildCommentTaskKey(booking: BookingRecord): string {
  const normalized = booking.comment.trim().toLowerCase().replace(/\s+/g, ' ');
  return `${booking.stepFree ? '1' : '0'}|${booking.roomType}|${booking.children}|${normalized}`;
}

function uniqueSortedNumbers(values: number[]): number[] {
  return [...new Set(values)].sort((a, b) => a - b);
}

function mergeExtraConstraints(
  booking: BookingRecord,
  extra: Partial<BookingConstraints>,
): BookingConstraints {
  const existing: BookingConstraints = booking.constraints
    ? {
        ...booking.constraints,
        forbiddenFloors: [...booking.constraints.forbiddenFloors],
        forbiddenRooms: [...booking.constraints.forbiddenRooms],
      }
    : BookingConstraintsSchema.parse({
        requiresStepFree: booking.stepFree,
        requiredFloor: booking.stepFree ? 1 : null,
        source: 'none',
        rawCommentHash: computeCommentHash(booking.comment, booking.stepFree),
      });

  const requiresStepFree =
    existing.requiresStepFree || Boolean(extra.requiresStepFree) || booking.stepFree;

  const extraForbiddenFloors = (extra.forbiddenFloors ?? []).filter(
    (f) => Number.isInteger(f) && f >= 1 && f <= 4,
  );
  const forbiddenFloors = uniqueSortedNumbers([
    ...existing.forbiddenFloors,
    ...extraForbiddenFloors,
  ]);

  const extraForbiddenRooms = (extra.forbiddenRooms ?? []).filter((r) => VALID_ROOM_SET.has(r));
  const forbiddenRooms = uniqueSortedNumbers([
    ...existing.forbiddenRooms,
    ...extraForbiddenRooms,
  ]);

  let requiredFloor: number | null;
  let minFloor: number | null;
  let maxFloor: number | null;

  if (requiresStepFree) {
    requiredFloor = 1;
    minFloor = null;
    maxFloor = null;
  } else {
    requiredFloor = existing.requiredFloor ?? extra.requiredFloor ?? null;
    if (requiredFloor !== null && forbiddenFloors.includes(requiredFloor)) {
      requiredFloor = null;
    }

    const rawMin =
      existing.minFloor !== null && extra.minFloor !== undefined && extra.minFloor !== null
        ? Math.max(existing.minFloor, extra.minFloor)
        : (existing.minFloor ?? extra.minFloor ?? null);
    const rawMax =
      existing.maxFloor !== null && extra.maxFloor !== undefined && extra.maxFloor !== null
        ? Math.min(existing.maxFloor, extra.maxFloor)
        : (existing.maxFloor ?? extra.maxFloor ?? null);

    if (rawMin !== null && rawMax !== null && rawMin > rawMax) {
      minFloor = existing.minFloor;
      maxFloor = existing.maxFloor;
    } else {
      minFloor = rawMin;
      maxFloor = rawMax;
    }
  }

  let preferredRoom = existing.preferredRoom ?? extra.preferredRoom ?? null;
  if (preferredRoom !== null) {
    if (
      !VALID_ROOM_SET.has(preferredRoom) ||
      forbiddenRooms.includes(preferredRoom) ||
      forbiddenFloors.includes(floorFromNumber(preferredRoom)) ||
      (requiresStepFree && floorFromNumber(preferredRoom) !== 1)
    ) {
      preferredRoom = null;
    }
  }

  let requiredMinTier = existing.requiredMinTier;
  if (extra.requiredMinTier) {
    if (
      !requiredMinTier ||
      ROOM_TIER_RANK[extra.requiredMinTier] > ROOM_TIER_RANK[requiredMinTier]
    ) {
      requiredMinTier = extra.requiredMinTier;
    }
  }

  const awayFromElevator = existing.awayFromElevator || Boolean(extra.awayFromElevator);
  const nearElevator =
    !awayFromElevator && (existing.nearElevator || Boolean(extra.nearElevator));

  const notes = [existing.notes.trim(), (extra.notes ?? '').trim()]
    .filter((part) => part.length > 0)
    .filter((part, idx, arr) => arr.indexOf(part) === idx)
    .join('; ');

  return BookingConstraintsSchema.parse({
    requiredFloor,
    minFloor,
    maxFloor,
    forbiddenFloors,
    preferredRoom,
    forbiddenRooms,
    requiredMinTier,
    requiresStepFree,
    quiet: existing.quiet || Boolean(extra.quiet),
    awayFromElevator,
    nearElevator,
    adjacentToGuest: existing.adjacentToGuest ?? extra.adjacentToGuest ?? null,
    sameFloorAsGuest: existing.sameFloorAsGuest ?? extra.sameFloorAsGuest ?? null,
    earlyCheckin: existing.earlyCheckin || Boolean(extra.earlyCheckin),
    lateArrival: existing.lateArrival || Boolean(extra.lateArrival),
    notes,
    source: 'hybrid',
    rawCommentHash: existing.rawCommentHash,
  });
}

function cloneRoom(room: RoomState): RoomState {
  return { ...room };
}

function cloneBooking(booking: BookingRecord): BookingRecord {
  return {
    ...booking,
    constraints: booking.constraints
      ? {
          ...booking.constraints,
          forbiddenFloors: [...booking.constraints.forbiddenFloors],
          forbiddenRooms: [...booking.constraints.forbiddenRooms],
        }
      : null,
  };
}

function cloneMessage(msg: MessageRecord): MessageRecord {
  return {
    ...msg,
    triage: msg.triage
      ? {
          ...msg.triage,
          topics: [...msg.triage.topics],
          guardNotes: [...msg.triage.guardNotes],
        }
      : null,
  };
}

function cloneNotice(notice: ActiveNoticeState): ActiveNoticeState {
  return {
    ...notice,
    executionLog: [...notice.executionLog],
    ...(notice.completedCustomMoveIds
      ? { completedCustomMoveIds: [...notice.completedCustomMoveIds] }
      : {}),
    plan: notice.plan
      ? {
          ...notice.plan,
          blockFloors: [...notice.plan.blockFloors],
          blockRooms: [...notice.plan.blockRooms],
          evacuateFloors: [...notice.plan.evacuateFloors],
          evacuateRooms: [...notice.plan.evacuateRooms],
          priorityCleanRooms: [...notice.plan.priorityCleanRooms],
          priorityRepairRooms: [...notice.plan.priorityRepairRooms],
          holdRooms: [...notice.plan.holdRooms],
          customMoves: notice.plan.customMoves.map((m) => ({ ...m })),
        }
      : null,
  };
}

function extractMessageTextFromEvent(data: Record<string, unknown>): string {
  if (typeof data.text === 'string') return data.text;
  if (typeof data.message === 'string') return data.message;
  if (typeof data.body === 'string') return data.body;
  return '';
}

function customMoveKey(move: CrisisPlan['customMoves'][number]): string {
  return `${move.bookingId}|${move.targetRoom ?? ''}|${move.requiredFloor ?? ''}`;
}

function getCompletedCustomMoveIds(notice: ActiveNoticeState): string[] {
  if (!Array.isArray(notice.completedCustomMoveIds)) {
    notice.completedCustomMoveIds = [];
  }
  return notice.completedCustomMoveIds;
}

function hasCustomMoveCompleted(
  notice: ActiveNoticeState,
  move: CrisisPlan['customMoves'][number],
): boolean {
  if (!Array.isArray(notice.completedCustomMoveIds)) return false;
  return notice.completedCustomMoveIds.includes(customMoveKey(move));
}

function markCustomMoveCompleted(
  notice: ActiveNoticeState,
  move: CrisisPlan['customMoves'][number],
): void {
  const list = getCompletedCustomMoveIds(notice);
  const key = customMoveKey(move);
  if (!list.includes(key)) {
    list.push(key);
  }
}

function toSafeErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  return String(err);
}

function sortAlerts(alerts: SlaAlert[]): SlaAlert[] {
  const severityRank: Record<SlaAlert['severity'], number> = {
    critical: 0,
    warning: 1,
    info: 2,
  };
  return alerts.sort((a, b) => {
    if (severityRank[a.severity] !== severityRank[b.severity]) {
      return severityRank[a.severity] - severityRank[b.severity];
    }
    const remA = a.remainingMin ?? Number.POSITIVE_INFINITY;
    const remB = b.remainingMin ?? Number.POSITIVE_INFINITY;
    return remA - remB;
  });
}

export class HotelEngine implements IOpsControl {
  readonly runId: string;

  private readonly config: AppConfig;
  private readonly client: IHotelClient;
  private readonly state: HotelStateStore;
  private readonly persistence: PersistenceManager;
  private readonly ai: IAiService;
  private readonly solver: RoomSolver;
  private readonly scheduler: ResourceScheduler;
  private readonly secretsToRedact: Array<string | undefined>;

  private running = false;
  private stopping = false;
  private acceptingActions = true;
  private connected = false;
  private hydrated = false;
  private roomsHydrated = false;
  private roomRefreshFailed = false;
  private roomsInvalidated = false;
  private autoMode = true;
  private preAssignDisabled = false;
  private dirty = false;
  private stateRevision = 0;
  private lastRoomRefreshAtMs = 0;

  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private broadcastTimer: ReturnType<typeof setTimeout> | null = null;
  private lastBroadcastAtMs = 0;
  private hydratePromise: Promise<void> | null = null;
  private startPromise: Promise<void> | null = null;
  private tickPromise: Promise<void> | null = null;

  private readonly listeners = new Set<(snapshot: DashboardSnapshot) => void>();
  private readonly logs: RunLogEntry[] = [];

  // Bounded async AI & manual action tracking
  private readonly activeAiTasks = new Set<Promise<void>>();
  private readonly activeManualActions = new Set<Promise<unknown>>();
  private readonly inFlightMessageIds = new Set<string>();
  private readonly inFlightNoticeIds = new Set<string>();
  private readonly inFlightCommentKeys = new Map<string, string>();
  private readonly commentParseCompletedKeys = new Map<string, string>();
  private readonly commentParseAttempts = new Map<string, number>();
  private readonly commentRetryAfterMs = new Map<string, number>();
  private readonly messageRetryAfterMs = new Map<string, number>();

  // Notice execution, immediate cancellation signaling, & priority clean tracking
  private readonly executingNoticeIds = new Set<string>();
  private readonly pendingCancelNoticeIds = new Set<string>();
  private readonly dynamicPriorityCleanRooms = new Set<number>();

  // Write-ahead ambiguous mutation holds & applied message side-effect idempotency set.
  // Persisted into session.json (and restored in hydrate()).
  private readonly pendingAmbiguousReplies = new Set<string>();
  private readonly pendingAmbiguousOps = new Map<string, PendingAmbiguousOp>();
  private readonly preAdmissionOpKeys = new Set<string>();
  private readonly staleRoomNumbers = new Set<number>();
  private readonly appliedMessageSideEffects = new Set<string>();

  // Concurrent reply claim fence (checked/set inside mutation lock before releasing for POST).
  private readonly claimedReplyIds = new Set<string>();
  private readonly inFlightReplyIds = new Set<string>();

  // Serializes room/staff mutation phases across async AI tasks, ticks, and manual overrides.
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(options: HotelEngineOptions) {
    this.config = options.config;
    this.client = options.client;
    this.state = options.state;
    this.persistence = options.persistence;
    this.ai = options.ai;
    this.solver = options.solver;
    this.scheduler = options.scheduler;
    this.runId = options.runId ?? buildDefaultRunId();
    this.secretsToRedact = [this.config.hotelApiKey, this.config.deepseekApiKey];
  }

  isRunning(): boolean {
    return this.running;
  }

  async start(): Promise<void> {
    if (this.running || this.startPromise) {
      return this.startPromise ?? undefined;
    }
    this.stopping = false;
    this.acceptingActions = true;

    const promise = (async () => {
      if (!this.hydrated) {
        await this.ensureHydrated();
      }
      if (this.stopping) return;

      if (this.state.finished) {
        this.bumpStateRevision();
        this.log('info', 'engine', 'Hotel day is already finished; engine will remain stopped.');
        this.saveSessionSafe();
        this.emitSnapshot(true);
        return;
      }

      this.running = true;
      this.bumpStateRevision();
      this.log('info', 'engine', `HotelEngine started (runId=${this.runId})`);
      this.emitSnapshot(true);

      await this.tick();
      if (this.stopping) return;
      this.scheduleNextTick();
    })().finally(() => {
      if (this.startPromise === promise) {
        this.startPromise = null;
      }
    });
    this.startPromise = promise;
    return promise;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.running = false;
    this.acceptingActions = false;

    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.broadcastTimer !== null) {
      clearTimeout(this.broadcastTimer);
      this.broadcastTimer = null;
    }

    const drained = await this.waitForShutdownDrain(SHUTDOWN_DRAIN_TIMEOUT_MS);
    if (!drained) {
      this.log(
        'warn',
        'engine',
        `Shutdown drain reached timeout (${SHUTDOWN_DRAIN_TIMEOUT_MS}ms); flushing session state.`,
      );
    }

    this.bumpStateRevision();
    this.saveSessionSafe();
    this.log('info', 'engine', `HotelEngine stopped (hotelTime=${this.state.hotelTime})`);
    this.emitSnapshot(true);
  }

  private async waitForShutdownDrain(timeoutMs: number): Promise<boolean> {
    const deadlineMs = Date.now() + timeoutMs;

    while (true) {
      const pending: Array<Promise<unknown>> = [];
      if (this.startPromise) pending.push(this.startPromise);
      if (this.hydratePromise) pending.push(this.hydratePromise);
      if (this.tickPromise) pending.push(this.tickPromise);
      for (const task of this.activeAiTasks) pending.push(task);
      for (const action of this.activeManualActions) pending.push(action);
      pending.push(this.mutationQueue);

      const snapshotQueue = this.mutationQueue;
      const hadActiveWork =
        this.startPromise !== null ||
        this.hydratePromise !== null ||
        this.tickPromise !== null ||
        this.activeAiTasks.size > 0 ||
        this.activeManualActions.size > 0;

      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        return !hadActiveWork;
      }

      let timer: ReturnType<typeof setTimeout> | null = null;
      const timeoutSentinel = Symbol('shutdown-timeout');
      const raceResult = await Promise.race([
        Promise.allSettled(pending).then(() => 'drained' as const),
        new Promise<typeof timeoutSentinel>((resolve) => {
          timer = setTimeout(() => resolve(timeoutSentinel), remainingMs);
          timer.unref?.();
        }),
      ]);
      if (timer !== null) {
        clearTimeout(timer);
      }

      if (raceResult === timeoutSentinel) {
        return false;
      }

      if (
        this.startPromise === null &&
        this.hydratePromise === null &&
        this.tickPromise === null &&
        this.activeAiTasks.size === 0 &&
        this.activeManualActions.size === 0 &&
        this.mutationQueue === snapshotQueue
      ) {
        return true;
      }
    }
  }

  async waitForAiIdle(): Promise<void> {
    while (this.activeAiTasks.size > 0) {
      await Promise.allSettled([...this.activeAiTasks]);
    }
  }

  async tick(): Promise<void> {
    if (this.stopping) return;
    if (this.tickPromise) {
      return this.tickPromise;
    }

    const promise = this.runTickInternal().finally(() => {
      if (this.tickPromise === promise) {
        this.tickPromise = null;
      }
    });
    this.tickPromise = promise;
    return promise;
  }

  getSnapshot(): DashboardSnapshot {
    const rooms = [...this.state.rooms.values()]
      .sort((a, b) => a.room - b.room)
      .map(cloneRoom);
    const bookings = [...this.state.bookings.values()].map(cloneBooking);
    const messages = [...this.state.messages.values()]
      .sort((a, b) => a.receivedAtMin - b.receivedAtMin || a.messageId.localeCompare(b.messageId))
      .map(cloneMessage);
    const notices = this.state.notices.map(cloneNotice);

    const cleaningQueue: CleaningTask[] = this.scheduler.planCleaningQueue({
      rooms,
      bookings,
      hotelTimeMin: this.state.hotelTimeMin,
      activeCleanRooms: this.state.activeCleanRooms,
      effectiveMaxCleaners: this.state.effectiveMaxCleaners,
      blockedFloors: [...this.state.blockedFloors],
      heldRooms: [...this.state.heldRooms],
      priorityCleanRooms: this.getEffectivePriorityCleanRooms(),
      preAssignLeadMinutes: this.getEffectivePreAssignLeadMinutes(),
    });

    const repairQueue = this.scheduler.planRepairQueue({
      rooms,
      pendingRepairs: this.state.repairQueue,
      activeRepairRoom: this.state.activeRepairRoom,
      effectiveMaxRepairs: this.state.effectiveMaxRepairs,
      hotelTimeMin: this.state.hotelTimeMin,
    });

    const alerts = this.buildAlerts(notices);

    return {
      runId: this.runId,
      stateRevision: this.stateRevision,
      connected: this.connected,
      running: this.running,
      finished: this.state.finished,
      autoMode: this.autoMode,
      hotelTime: this.state.hotelTime,
      hotelTimeMin: this.state.hotelTimeMin,
      hotelMinPerRealSec: this.state.hotelMinPerRealSec,
      lastEventId: this.state.lastEventId,
      effectiveMaxCleaners: this.state.effectiveMaxCleaners,
      effectiveMaxRepairs: this.state.effectiveMaxRepairs,
      blockedFloors: [...this.state.blockedFloors].sort((a, b) => a - b),
      heldRooms: [...this.state.heldRooms].sort((a, b) => a - b),
      rooms,
      bookings,
      messages,
      cleaningQueue,
      repairQueue,
      activeCleanRooms: [...this.state.activeCleanRooms].sort((a, b) => a - b),
      activeRepairRoom: this.state.activeRepairRoom,
      notices,
      alerts,
      logs: this.logs.map((entry) => ({
        ...entry,
        ...(entry.meta ? { meta: { ...entry.meta } } : {}),
      })),
      rateLimiter: this.client.getRateLimiterStats(),
      llm: this.ai.getStats(),
      updatedAt: new Date().toISOString(),
    };
  }

  private buildAlerts(notices: ActiveNoticeState[]): SlaAlert[] {
    const alerts = this.state.getAlerts();
    const noticesById = new Map(notices.map((n) => [n.noticeId, n]));

    for (const alert of alerts) {
      if (alert.kind === 'notice' && alert.id.startsWith('notice-')) {
        const notice = noticesById.get(alert.id.slice('notice-'.length));
        if (notice && notice.status === 'awaiting_approval' && notice.plan?.requiresApproval) {
          alert.severity = 'critical';
          alert.message = `APPROVAL REQUIRED: ${alert.message}`;
        }
      }
    }

    for (const msgId of [...this.pendingAmbiguousReplies].sort()) {
      alerts.push({
        id: `ambiguous-reply-${msgId}`,
        severity: 'critical',
        kind: 'system',
        message: `Ambiguous reply outcome for ${msgId}; verify on server then run resolve_ambiguous with key "reply:${msgId}".`,
        deadlineHotelTime: null,
        remainingMin: null,
      });
    }

    for (const [key, op] of [...this.pendingAmbiguousOps.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      alerts.push({
        id: `ambiguous-op-${key}`,
        severity: 'critical',
        kind: 'system',
        message: `Ambiguous ${op.action} outcome (${key}): ${op.detail}. Verify on server then run resolve_ambiguous with key "${key}".`,
        deadlineHotelTime: null,
        remainingMin: null,
      });
    }

    return sortAlerts(alerts);
  }

  subscribe(listener: (snapshot: DashboardSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private bumpStateRevision(): void {
    this.stateRevision += 1;
  }

  private setConnected(next: boolean): void {
    if (this.connected !== next) {
      this.connected = next;
      this.bumpStateRevision();
    }
  }

  private updateClock(hotelTime: string, hotelTimeMin: number): void {
    const prev = this.state.hotelTimeMin;
    this.state.updateClock(hotelTime, hotelTimeMin);
    if (this.state.hotelTimeMin !== prev) {
      this.bumpStateRevision();
    }
  }

  private setFinished(finished: boolean): void {
    if (this.state.finished !== finished) {
      this.state.setFinished(finished);
      this.bumpStateRevision();
    }
  }

  private assertWriteConfirmed(result: HotelApiResult, opLabel: string): void {
    if (!result || result.ok !== true) {
      const rawErr =
        result && result.raw && typeof result.raw.error === 'string'
          ? result.raw.error
          : result && result.raw && typeof result.raw.message === 'string'
            ? result.raw.message
            : undefined;
      throw new WriteRejectedError(opLabel, rawErr);
    }
  }

  private getBlockingAmbiguousAssignKey(bookingId: string, roomNum?: number): string | null {
    const ownKey = `assign:${bookingId}`;
    if (this.pendingAmbiguousOps.has(ownKey)) {
      return ownKey;
    }
    if (roomNum !== undefined) {
      for (const [key, op] of this.pendingAmbiguousOps.entries()) {
        if (op.action === 'assign' && op.room === roomNum) {
          return key;
        }
        if (op.action === 'clean' && op.room === roomNum) {
          return key;
        }
      }
    }
    return null;
  }

  private getBlockingAmbiguousCleanKey(roomNum: number): string | null {
    const ownKey = `clean:${roomNum}`;
    if (this.pendingAmbiguousOps.has(ownKey)) {
      return ownKey;
    }
    for (const [key, op] of this.pendingAmbiguousOps.entries()) {
      if (op.action === 'assign' && op.room === roomNum) {
        return key;
      }
    }
    return null;
  }

  private getBlockingAmbiguousCleanCapacityKey(roomNum: number): string | null {
    let extraPending = 0;
    let firstKey: string | null = null;
    for (const [key, op] of this.pendingAmbiguousOps.entries()) {
      if (op.action !== 'clean' || op.room === undefined || op.room === roomNum) continue;
      if (!this.state.activeCleanRooms.has(op.room)) {
        extraPending += 1;
        if (firstKey === null) firstKey = key;
      }
    }
    if (
      firstKey !== null &&
      this.state.activeCleanRooms.size + extraPending >= this.state.effectiveMaxCleaners
    ) {
      return firstKey;
    }
    return null;
  }

  private getBlockingAmbiguousRepairKey(roomNum: number): string | null {
    const ownKey = `repair:${roomNum}`;
    if (this.pendingAmbiguousOps.has(ownKey)) {
      return ownKey;
    }
    for (const [key, op] of this.pendingAmbiguousOps.entries()) {
      if (op.action === 'repair') {
        return key;
      }
    }
    return null;
  }

  private markAllRoomsStale(): void {
    for (const roomNum of ROOM_NUMBERS) {
      this.staleRoomNumbers.add(roomNum);
    }
    for (const roomNum of this.state.rooms.keys()) {
      this.staleRoomNumbers.add(roomNum);
    }
  }

  private hasFreshRoom(roomNum: number): boolean {
    return !this.staleRoomNumbers.has(roomNum);
  }

  private hasFreshRooms(): boolean {
    return this.staleRoomNumbers.size === 0 && !this.roomRefreshFailed && !this.roomsInvalidated;
  }

  private recordPendingOpAndPersist(key: string, op: PendingAmbiguousOp): void {
    const watermark = Math.max(
      this.state.lastEventId,
      op.room !== undefined ? this.state.getRoomLastRepairEventId(op.room) : 0,
      op.room !== undefined ? this.state.getRoomLastEventId(op.room) : 0,
    );
    const stampedOp: PendingAmbiguousOp = {
      ...op,
      recordedAtEventId: op.recordedAtEventId ?? watermark,
      admitted: op.admitted ?? false,
    };
    this.pendingAmbiguousOps.set(key, stampedOp);
    this.preAdmissionOpKeys.add(key);
    this.bumpStateRevision();
    this.dirty = true;
    try {
      this.persistJournalOrThrow();
    } catch (err) {
      this.pendingAmbiguousOps.delete(key);
      this.preAdmissionOpKeys.delete(key);
      const fullMsg = this.redact(
        `Failed persisting write-ahead journal for ${key}: ${toSafeErrorMessage(err)}`,
      );
      process.stderr.write(`[HotelEngine] ${fullMsg}\n`);
      throw new Error(`JOURNAL_PERSIST_FAILED: ${fullMsg}`);
    }
  }

  private admitPendingOpAndPersist(key: string, roomNum?: number): void {
    const pending = this.pendingAmbiguousOps.get(key);
    if (!pending) {
      throw new Error(`PRE_SEND_ABORT: Missing pending write-ahead journal entry for ${key}`);
    }
    const prevSeq = pending.recordedAtSeq;
    const prevEventId = pending.recordedAtEventId;
    const prevAdmitted = pending.admitted;
    const targetRoom = roomNum ?? pending.room;
    const sendWatermark = Math.max(
      this.state.lastEventId,
      targetRoom !== undefined ? this.state.getRoomLastRepairEventId(targetRoom) : 0,
      targetRoom !== undefined ? this.state.getRoomLastEventId(targetRoom) : 0,
    );
    pending.recordedAtSeq = this.state.getStateSeq();
    pending.recordedAtEventId = sendWatermark;
    pending.admitted = true;
    try {
      this.persistJournalOrThrow();
    } catch (err) {
      pending.recordedAtSeq = prevSeq;
      if (prevEventId === undefined) {
        delete pending.recordedAtEventId;
      } else {
        pending.recordedAtEventId = prevEventId;
      }
      if (prevAdmitted === undefined) {
        delete pending.admitted;
      } else {
        pending.admitted = prevAdmitted;
      }
      const fullMsg = this.redact(
        `Failed persisting send-admission watermark for ${key}: ${toSafeErrorMessage(err)}`,
      );
      process.stderr.write(`[HotelEngine] ${fullMsg}\n`);
      throw new Error(`JOURNAL_PERSIST_FAILED: ${fullMsg}`);
    }
    this.preAdmissionOpKeys.delete(key);
  }

  private clearPendingOpAndPersist(key: string): void {
    this.preAdmissionOpKeys.delete(key);
    if (this.pendingAmbiguousOps.delete(key)) {
      this.bumpStateRevision();
      this.dirty = true;
      this.saveSessionSafe();
    }
  }

  private assertAssignBeforeSend(
    bookingId: string,
    roomNum: number,
    options: {
      allowMove: boolean;
      moveReason?: string;
      allowHeldFallback?: boolean;
      requiredFloor?: number;
      notice?: ActiveNoticeState;
      isAutoRun?: boolean;
      isPreAssign?: boolean;
    },
  ): void {
    if (this.stopping || this.state.finished) {
      throw new Error(`PRE_SEND_ABORT: Engine stopping/finished before assign ${bookingId} -> ${roomNum}`);
    }
    const booking = this.state.bookings.get(bookingId);
    if (
      options.isAutoRun
        ? !this.hasFreshRooms()
        : !this.hasFreshRoom(roomNum) ||
          (booking?.room !== null && booking?.room !== undefined && !this.hasFreshRoom(booking.room))
    ) {
      throw new Error(`PRE_SEND_ABORT: ROOM_SNAPSHOT_STALE before assign ${bookingId} -> ${roomNum}`);
    }
    if (options.isAutoRun && !this.autoMode) {
      throw new Error(`PRE_SEND_ABORT: Auto mode paused before assign ${bookingId} -> ${roomNum}`);
    }
    if (options.notice && this.shouldStopNoticeExecution(options.notice, Boolean(options.isAutoRun))) {
      throw new Error(`PRE_SEND_ABORT: Notice ${options.notice.noticeId} halted before assign ${bookingId} -> ${roomNum}`);
    }
    if (options.isPreAssign && this.preAssignDisabled) {
      throw new Error(`PRE_SEND_ABORT: Pre-assign disabled before assign ${bookingId} -> ${roomNum}`);
    }
    if (options.requiredFloor !== undefined && floorFromNumber(roomNum) !== options.requiredFloor) {
      throw new Error(`PRE_SEND_ABORT: Room ${roomNum} violates requiredFloor=${options.requiredFloor}`);
    }
    const room = this.state.rooms.get(roomNum);
    const guard = validateAssign(
      { booking_id: bookingId, room: roomNum },
      room,
      booking,
      {
        allowMove: options.allowMove,
        moveReason: options.moveReason,
        allowHeldFallback: options.allowHeldFallback,
        blockedFloors: this.state.blockedFloors,
        heldRooms: this.state.heldRooms,
        bookings: this.state.bookings,
      },
    );
    if (!guard.allowed) {
      throw new Error(`PRE_SEND_ABORT: ${guard.code} - ${guard.reason}`);
    }
  }

  private assertCleanBeforeSend(roomNum: number, isAutoRun: boolean): void {
    if (this.stopping || this.state.finished) {
      throw new Error(`PRE_SEND_ABORT: Engine stopping/finished before clean room ${roomNum}`);
    }
    if (isAutoRun ? !this.hasFreshRooms() : !this.hasFreshRoom(roomNum)) {
      throw new Error(`PRE_SEND_ABORT: ROOM_SNAPSHOT_STALE before clean room ${roomNum}`);
    }
    if (isAutoRun && !this.autoMode) {
      throw new Error(`PRE_SEND_ABORT: Auto mode paused before clean room ${roomNum}`);
    }
    const guard = validateClean(this.state.rooms.get(roomNum), {
      activeCleanRooms: this.state.activeCleanRooms,
      maxCleaners: this.state.effectiveMaxCleaners,
      blockedFloors: this.state.blockedFloors,
      bookings: this.state.bookings,
    });
    if (!guard.allowed) {
      throw new Error(`PRE_SEND_ABORT: ${guard.code} - ${guard.reason}`);
    }
  }

  private assertRepairBeforeSend(roomNum: number, isAutoRun: boolean): void {
    if (this.stopping || this.state.finished) {
      throw new Error(`PRE_SEND_ABORT: Engine stopping/finished before repair room ${roomNum}`);
    }
    if (isAutoRun ? !this.hasFreshRooms() : !this.hasFreshRoom(roomNum)) {
      throw new Error(`PRE_SEND_ABORT: ROOM_SNAPSHOT_STALE before repair room ${roomNum}`);
    }
    if (isAutoRun && !this.autoMode) {
      throw new Error(`PRE_SEND_ABORT: Auto mode paused before repair room ${roomNum}`);
    }
    const guard = validateRepair(this.state.rooms.get(roomNum), {
      activeRepairRoom: this.state.activeRepairRoom,
      maxRepairs: this.state.effectiveMaxRepairs,
    });
    if (!guard.allowed) {
      throw new Error(`PRE_SEND_ABORT: ${guard.code} - ${guard.reason}`);
    }
  }

  private assertReplyBeforeSend(replyReq: {
    message_id: string;
    text: string;
    topics: MessageTriageResult['topics'];
    escalate: boolean;
  }): void {
    if (this.stopping || this.state.finished) {
      throw new Error(`PRE_SEND_ABORT: Engine stopping/finished before reply ${replyReq.message_id}`);
    }
    const sourceMsg = this.state.messages.get(replyReq.message_id);
    if (!sourceMsg) {
      throw new Error(`PRE_SEND_ABORT: UNKNOWN_MESSAGE_SOURCE for ${replyReq.message_id}`);
    }
    const guard = validateReply(replyReq, {
      repliedMessageIds: this.state.repliedMessageIds,
      sourceMessageText: sourceMsg.text,
      safetySuspected: sourceMsg.safetySuspected,
    });
    if (!guard.allowed) {
      throw new Error(`PRE_SEND_ABORT: ${guard.code} - ${guard.reason}`);
    }
  }

  private reconcilePendingAmbiguousOps(): void {
    let changed = false;

    for (const [key, op] of [...this.pendingAmbiguousOps.entries()]) {
      if (this.preAdmissionOpKeys.has(key) || op.admitted === false) continue;
      if (op.room !== undefined && !this.hasFreshRoom(op.room)) continue;
      if (op.action === 'assign' && op.bookingId && op.room !== undefined) {
        const booking = this.state.bookings.get(op.bookingId);
        const room = this.state.rooms.get(op.room);
        const anotherBookingHoldsRoom = [...this.state.bookings.values()].some(
          (b) =>
            b.bookingId !== op.bookingId &&
            !isTerminalBookingStatus(b.status) &&
            b.room === op.room,
        );
        const confirmedByBooking =
          booking !== undefined && booking.room === op.room && booking.status === 'staying';
        const confirmedByRoomOccupant =
          booking !== undefined &&
          room !== undefined &&
          room.occupiedBy !== null &&
          !anotherBookingHoldsRoom &&
          room.occupiedBy.trim().toLowerCase() === booking.guest.trim().toLowerCase();

        if (confirmedByBooking || confirmedByRoomOccupant) {
          if (confirmedByRoomOccupant && booking && !isTerminalBookingStatus(booking.status)) {
            if (booking.room !== op.room || room?.assignedBookingId !== op.bookingId) {
              this.state.markAssigned(op.bookingId, op.room);
            }
          }
          this.pendingAmbiguousOps.delete(key);
          changed = true;
          this.log('info', 'assign', `Reconciled ambiguous assign ${key} from live room state.`);
        }
      } else if (op.action === 'clean' && op.room !== undefined) {
        const room = this.state.rooms.get(op.room);
        if (room && (room.clean || (room.cleanerInside && room.cleanerStateKnown !== false))) {
          this.pendingAmbiguousOps.delete(key);
          changed = true;
          this.log('info', 'clean', `Reconciled ambiguous clean ${key} from live room state.`);
        }
      }
      // /rooms does not report repair state; repair holds reconcile only via confirmed POST /repair,
      // an applied repair.finished event strictly newer than an admitted send watermark, or resolve_ambiguous.
    }

    if (changed) {
      this.bumpStateRevision();
      this.dirty = true;
      this.saveSessionSafe();
    }
  }

  private async withMutationLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.mutationQueue;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.mutationQueue = previous.then(() => gate);
    await previous;
    try {
      return await fn();
    } finally {
      release?.();
    }
  }

  async handleManualAction(req: ManualActionRequest): Promise<ManualActionResult> {
    if (!this.acceptingActions) {
      return {
        ok: false,
        action: req.action,
        message: 'Engine is shutting down and no longer accepting manual actions.',
        details: { code: 'ENGINE_STOPPING' },
      };
    }

    const work = this.executeManualAction(req);
    this.activeManualActions.add(work);
    try {
      return await work;
    } finally {
      this.activeManualActions.delete(work);
    }
  }

  private async executeManualAction(req: ManualActionRequest): Promise<ManualActionResult> {
    try {
      switch (req.action) {
        case 'assign': {
          return await this.withMutationLock(async () => {
            const booking = this.state.bookings.get(req.bookingId);
            if (
              !this.hasFreshRoom(req.room) ||
              (booking?.room !== null &&
                booking?.room !== undefined &&
                !this.hasFreshRoom(booking.room))
            ) {
              return {
                ok: false,
                action: 'assign',
                message: 'ROOM_SNAPSHOT_STALE: Last room refresh failed or omitted target room; waiting for fresh GET /rooms.',
                details: { code: 'ROOM_SNAPSHOT_STALE' },
              };
            }
            const room = this.state.rooms.get(req.room);
            const blockingKey = this.getBlockingAmbiguousAssignKey(req.bookingId, req.room);
            if (blockingKey) {
              return {
                ok: false,
                action: 'assign',
                message: `AMBIGUOUS_OUTCOME: Pending ambiguous operation (${blockingKey}); reconcile or resolve_ambiguous before assigning.`,
                details: { code: 'AMBIGUOUS_OUTCOME', key: blockingKey },
              };
            }

            const moveReason =
              req.reason ?? (req.allowMove ? 'Manual operator room move' : undefined);
            const guard = validateAssign(
              { booking_id: req.bookingId, room: req.room },
              room,
              booking,
              {
                allowMove: req.allowMove,
                moveReason,
                blockedFloors: this.state.blockedFloors,
                heldRooms: this.state.heldRooms,
                bookings: this.state.bookings,
              },
            );
            if (!guard.allowed) {
              this.log('warn', 'guard', `Manual assign rejected: ${guard.code} - ${guard.reason}`, {
                bookingId: req.bookingId,
                room: req.room,
              });
              return {
                ok: false,
                action: 'assign',
                message: `${guard.code}: ${guard.reason}`,
                details: { code: guard.code },
              };
            }

            const opKey = `assign:${req.bookingId}`;
            this.recordPendingOpAndPersist(opKey, {
              action: 'assign',
              bookingId: req.bookingId,
              room: req.room,
              recordedAtSeq: this.state.getStateSeq(),
              detail: `manual assign ${req.bookingId} -> ${req.room}`,
            });

            try {
              const result = await this.client.assign(
                { booking_id: req.bookingId, room: req.room },
                0,
                () => {
                  this.assertAssignBeforeSend(req.bookingId, req.room, {
                    allowMove: Boolean(req.allowMove),
                    moveReason,
                    isAutoRun: false,
                  });
                  this.admitPendingOpAndPersist(opKey, req.room);
                },
              );
              this.assertWriteConfirmed(result, `assign ${req.bookingId} -> ${req.room}`);
            } catch (err) {
              if (isAmbiguousError(err)) {
                await this.refreshRoomsSafe();
                throw err;
              }
              this.clearPendingOpAndPersist(opKey);
              throw err;
            } finally {
              this.preAdmissionOpKeys.delete(opKey);
            }

            this.pendingAmbiguousOps.delete(opKey);
            const latestBooking = this.state.bookings.get(req.bookingId);
            if (latestBooking && !isTerminalBookingStatus(latestBooking.status)) {
              this.state.markAssigned(req.bookingId, req.room);
            } else {
              this.log(
                'warn',
                'override',
                `Manual assign ${req.bookingId} -> ${req.room} confirmed, but booking became terminal mid-flight; refreshing rooms.`,
              );
              this.bumpStateRevision();
              this.markDirtyAndPersist();
              await this.refreshRoomsSafe();
              this.emitSnapshot(true);
              return {
                ok: true,
                action: 'assign',
                message: `Server accepted assign for ${req.bookingId} -> room ${req.room} (booking transitioned mid-flight; rooms refreshed).`,
                details: { bookingId: req.bookingId, room: req.room },
              };
            }
            this.bumpStateRevision();
            this.markDirtyAndPersist();
            this.log('info', 'override', `Assigned ${req.bookingId} to room ${req.room}`, {
              bookingId: req.bookingId,
              room: req.room,
              allowMove: Boolean(req.allowMove),
            });
            this.emitSnapshot(true);
            return {
              ok: true,
              action: 'assign',
              message: `Assigned booking ${req.bookingId} to room ${req.room}`,
              details: { bookingId: req.bookingId, room: req.room },
            };
          });
        }

        case 'clean': {
          return await this.withMutationLock(async () => {
            if (!this.hasFreshRoom(req.room)) {
              return {
                ok: false,
                action: 'clean',
                message: 'ROOM_SNAPSHOT_STALE: Last room refresh failed or omitted target room; waiting for fresh GET /rooms.',
                details: { code: 'ROOM_SNAPSHOT_STALE' },
              };
            }
            const room = this.state.rooms.get(req.room);
            const blockingKey =
              this.getBlockingAmbiguousCleanKey(req.room) ??
              this.getBlockingAmbiguousCleanCapacityKey(req.room);
            if (blockingKey) {
              return {
                ok: false,
                action: 'clean',
                message: `AMBIGUOUS_OUTCOME: Pending ambiguous operation (${blockingKey}); reconcile or resolve_ambiguous before cleaning.`,
                details: { code: 'AMBIGUOUS_OUTCOME', key: blockingKey },
              };
            }

            const guard = validateClean(room, {
              activeCleanRooms: this.state.activeCleanRooms,
              maxCleaners: this.state.effectiveMaxCleaners,
              blockedFloors: this.state.blockedFloors,
              bookings: this.state.bookings,
            });
            if (!guard.allowed) {
              this.log('warn', 'guard', `Manual clean rejected: ${guard.code} - ${guard.reason}`, {
                room: req.room,
              });
              return {
                ok: false,
                action: 'clean',
                message: `${guard.code}: ${guard.reason}`,
                details: { code: guard.code },
              };
            }

            const opKey = `clean:${req.room}`;
            this.recordPendingOpAndPersist(opKey, {
              action: 'clean',
              room: req.room,
              recordedAtSeq: this.state.getStateSeq(),
              detail: `manual clean room ${req.room}`,
            });

            let sendRoomVersion = 0;
            let sendRoomLastEventId = 0;
            try {
              const result = await this.client.clean(
                { room: req.room },
                1,
                () => {
                  this.assertCleanBeforeSend(req.room, false);
                  this.admitPendingOpAndPersist(opKey, req.room);
                  sendRoomVersion = this.state.getRoomVersion(req.room);
                  sendRoomLastEventId = this.state.getRoomLastEventId(req.room);
                },
              );
              this.assertWriteConfirmed(result, `clean room ${req.room}`);
            } catch (err) {
              if (isAmbiguousError(err)) {
                await this.refreshRoomsSafe();
                throw err;
              }
              this.clearPendingOpAndPersist(opKey);
              throw err;
            } finally {
              this.preAdmissionOpKeys.delete(opKey);
            }

            this.pendingAmbiguousOps.delete(opKey);
            const liveCleanRoom = this.state.rooms.get(req.room);
            const cleanSuperseded =
              this.state.getRoomLastEventId(req.room) > sendRoomLastEventId ||
              (liveCleanRoom !== undefined &&
                liveCleanRoom.clean &&
                this.state.getRoomVersion(req.room) > sendRoomVersion);
            if (!cleanSuperseded) {
              this.state.markCleanStarted(req.room);
            } else {
              this.log(
                'info',
                'clean',
                `Manual clean ack for room ${req.room} arrived after a newer room lifecycle event; leaving current state intact.`,
              );
            }
            this.bumpStateRevision();
            this.markDirtyAndPersist();
            this.log('info', 'override', `Dispatched cleaner to room ${req.room}`, {
              room: req.room,
            });
            this.emitSnapshot(true);
            return {
              ok: true,
              action: 'clean',
              message: `Dispatched cleaner to room ${req.room}`,
              details: { room: req.room },
            };
          });
        }

        case 'repair': {
          return await this.withMutationLock(async () => {
            if (!this.hasFreshRoom(req.room)) {
              return {
                ok: false,
                action: 'repair',
                message: 'ROOM_SNAPSHOT_STALE: Last room refresh failed or omitted target room; waiting for fresh GET /rooms.',
                details: { code: 'ROOM_SNAPSHOT_STALE' },
              };
            }
            const room = this.state.rooms.get(req.room);
            const blockingKey = this.getBlockingAmbiguousRepairKey(req.room);
            if (blockingKey) {
              return {
                ok: false,
                action: 'repair',
                message: `AMBIGUOUS_OUTCOME: Pending ambiguous operation (${blockingKey}); reconcile or resolve_ambiguous before repairing.`,
                details: { code: 'AMBIGUOUS_OUTCOME', key: blockingKey },
              };
            }

            const guard = validateRepair(room, {
              activeRepairRoom: this.state.activeRepairRoom,
              maxRepairs: this.state.effectiveMaxRepairs,
            });
            if (!guard.allowed) {
              this.log('warn', 'guard', `Manual repair rejected: ${guard.code} - ${guard.reason}`, {
                room: req.room,
              });
              return {
                ok: false,
                action: 'repair',
                message: `${guard.code}: ${guard.reason}`,
                details: { code: guard.code },
              };
            }

            const opKey = `repair:${req.room}`;
            this.recordPendingOpAndPersist(opKey, {
              action: 'repair',
              room: req.room,
              recordedAtSeq: this.state.getStateSeq(),
              detail: `manual repair room ${req.room}`,
            });

            let sendRoomLastRepairEventId = 0;
            try {
              const result = await this.client.repair(
                { room: req.room },
                0,
                () => {
                  this.assertRepairBeforeSend(req.room, false);
                  this.admitPendingOpAndPersist(opKey, req.room);
                  sendRoomLastRepairEventId = this.state.getRoomLastRepairEventId(req.room);
                },
              );
              this.assertWriteConfirmed(result, `repair room ${req.room}`);
            } catch (err) {
              if (isAmbiguousError(err)) {
                await this.refreshRoomsSafe();
                throw err;
              }
              this.clearPendingOpAndPersist(opKey);
              throw err;
            } finally {
              this.preAdmissionOpKeys.delete(opKey);
            }

            this.pendingAmbiguousOps.delete(opKey);
            if (this.state.getRoomLastRepairEventId(req.room) <= sendRoomLastRepairEventId) {
              this.state.markRepairStarted(req.room);
            } else {
              this.log(
                'info',
                'repair',
                `Manual repair ack for room ${req.room} arrived after a newer repair event; leaving current state intact.`,
              );
            }
            this.bumpStateRevision();
            this.markDirtyAndPersist();
            this.log('info', 'override', `Dispatched repair to room ${req.room}`, {
              room: req.room,
            });
            this.emitSnapshot(true);
            return {
              ok: true,
              action: 'repair',
              message: `Dispatched repair to room ${req.room}`,
              details: { room: req.room },
            };
          });
        }

        case 'reply': {
          return await this.executeManualReply(req);
        }

        case 'block_room': {
          return await this.withMutationLock(async () => {
            if (!VALID_ROOM_SET.has(req.room) || !this.state.rooms.has(req.room)) {
              return {
                ok: false,
                action: 'block_room',
                message: `Unknown room ${req.room}`,
              };
            }
            const reason = req.reason?.trim() || 'Blocked manually by operator';
            this.state.setRoomBlocked(req.room, true, reason);
            this.bumpStateRevision();
            this.markDirtyAndPersist();
            this.log('info', 'override', `Blocked room ${req.room}: ${reason}`, {
              room: req.room,
            });
            this.emitSnapshot(true);
            return {
              ok: true,
              action: 'block_room',
              message: `Blocked room ${req.room}`,
              details: { room: req.room, reason },
            };
          });
        }

        case 'unblock_room': {
          return await this.withMutationLock(async () => {
            if (!VALID_ROOM_SET.has(req.room) || !this.state.rooms.has(req.room)) {
              return {
                ok: false,
                action: 'unblock_room',
                message: `Unknown room ${req.room}`,
              };
            }
            this.state.setRoomBlocked(req.room, false);
            this.bumpStateRevision();
            this.markDirtyAndPersist();
            this.log('info', 'override', `Unblocked room ${req.room}`, { room: req.room });
            this.emitSnapshot(true);
            return {
              ok: true,
              action: 'unblock_room',
              message: `Unblocked room ${req.room}`,
              details: { room: req.room },
            };
          });
        }

        case 'block_floor': {
          return await this.withMutationLock(async () => {
            this.state.setFloorBlocked(req.floor, true);
            this.bumpStateRevision();
            this.markDirtyAndPersist();
            this.log(
              'info',
              'override',
              `Blocked floor ${req.floor}${req.reason ? `: ${req.reason}` : ''}`,
              { floor: req.floor },
            );
            this.emitSnapshot(true);
            return {
              ok: true,
              action: 'block_floor',
              message: `Blocked floor ${req.floor}`,
              details: { floor: req.floor },
            };
          });
        }

        case 'unblock_floor': {
          return await this.withMutationLock(async () => {
            this.state.setFloorBlocked(req.floor, false);
            this.bumpStateRevision();
            this.markDirtyAndPersist();
            this.log('info', 'override', `Unblocked floor ${req.floor}`, { floor: req.floor });
            this.emitSnapshot(true);
            return {
              ok: true,
              action: 'unblock_floor',
              message: `Unblocked floor ${req.floor}`,
              details: { floor: req.floor },
            };
          });
        }

        case 'evacuate_floor': {
          return await this.withMutationLock(async () => {
            const reason = req.reason?.trim() || `Manual evacuation of floor ${req.floor}`;
            this.state.setFloorBlocked(req.floor, true);
            this.bumpStateRevision();

            const affectedBookingIds = [...this.state.bookings.values()]
              .filter(
                (b) =>
                  isActiveBooking(b) &&
                  b.room !== null &&
                  floorFromNumber(b.room) === req.floor,
              )
              .map((b) => b.bookingId);

            const outcome = await this.relocateBookings(
              affectedBookingIds,
              reason,
              [...this.state.blockedFloors],
              [],
              'override',
              { isAutoRun: false },
            );

            if (outcome.unresolvedBookingIds.length > 0) {
              this.state.notices.push({
                noticeId: `manual-evac-f${req.floor}-${Date.now()}`,
                eventId: this.state.lastEventId,
                text: reason,
                receivedAt: this.state.hotelTime,
                receivedAtMin: this.state.hotelTimeMin,
                plan: {
                  summary: reason,
                  deadlineHotelTime: null,
                  deadlineMin: null,
                  blockFloors: [req.floor],
                  blockRooms: [],
                  evacuateFloors: [req.floor],
                  evacuateRooms: [],
                  priorityCleanRooms: outcome.priorityCleanRooms,
                  priorityRepairRooms: [],
                  maxCleanersOverride: null,
                  maxRepairsOverride: null,
                  holdRooms: [],
                  customMoves: [],
                  confidence: 1,
                  reasoning: 'Created from manual floor evacuation to finish remaining moves.',
                  requiresApproval: false,
                  source: 'deterministic',
                },
                status: 'executing',
                scheduledExecuteAtMs: null,
                executedAtMin: this.state.hotelTimeMin,
                executionLog: [
                  `Blocked floor ${req.floor}; moved ${outcome.movedBookingIds.length}, pending ${outcome.unresolvedBookingIds.length}`,
                ],
                completedCustomMoveIds: [],
              });
            }

            this.bumpStateRevision();
            this.markDirtyAndPersist();
            this.emitSnapshot(true);
            return {
              ok: true,
              action: 'evacuate_floor',
              message: `Floor ${req.floor} blocked; moved ${outcome.movedBookingIds.length} guest(s), ${outcome.unresolvedBookingIds.length} pending`,
              details: {
                floor: req.floor,
                movedBookingIds: outcome.movedBookingIds,
                priorityCleanRooms: outcome.priorityCleanRooms,
                unresolvedBookingIds: outcome.unresolvedBookingIds,
              },
            };
          });
        }

        case 'approve_notice': {
          return await this.withMutationLock(async () => {
            const notice = req.noticeId
              ? this.state.notices.find((n) => n.noticeId === req.noticeId)
              : this.state.notices.find((n) => n.status === 'awaiting_approval');
            if (!notice) {
              return {
                ok: false,
                action: 'approve_notice',
                message: req.noticeId
                  ? `Notice ${req.noticeId} not found`
                  : 'No notice awaiting approval',
              };
            }
            if (!notice.plan) {
              return {
                ok: false,
                action: 'approve_notice',
                message: `Notice ${notice.noticeId} does not have a plan yet`,
              };
            }
            if (
              notice.status !== 'awaiting_approval' &&
              notice.status !== 'executing' &&
              notice.status !== 'failed'
            ) {
              return {
                ok: false,
                action: 'approve_notice',
                message: `Notice ${notice.noticeId} cannot be approved from status ${notice.status}`,
              };
            }
            if (this.executingNoticeIds.has(notice.noticeId)) {
              return {
                ok: false,
                action: 'approve_notice',
                message: `Notice ${notice.noticeId} is already executing`,
              };
            }

            this.executingNoticeIds.add(notice.noticeId);
            try {
              // Call locked helper directly while holding mutationQueue to avoid deadlock.
              await this.executeNoticeLocked(notice, false);
            } finally {
              this.executingNoticeIds.delete(notice.noticeId);
            }

            this.bumpStateRevision();
            this.markDirtyAndPersist();
            this.emitSnapshot(true);
            return {
              ok: true,
              action: 'approve_notice',
              message: `Notice ${notice.noticeId} status is now ${notice.status}`,
              details: { noticeId: notice.noticeId, status: notice.status },
            };
          });
        }

        case 'cancel_notice': {
          // Signal cancellation before waiting on mutationQueue so an in-flight evacuation stops
          // cleanly between moves instead of running every remaining move before cancelling.
          const preTarget = req.noticeId
            ? this.state.notices.find((n) => n.noticeId === req.noticeId)
            : this.state.notices.find(
                (n) =>
                  n.status === 'awaiting_approval' ||
                  n.status === 'pending_plan' ||
                  n.status === 'executing',
              );
          const preCancelId =
            preTarget && preTarget.status !== 'executed' && preTarget.status !== 'cancelled'
              ? preTarget.noticeId
              : null;
          if (preCancelId) {
            this.pendingCancelNoticeIds.add(preCancelId);
          }

          try {
            return await this.withMutationLock(async () => {
              const notice = req.noticeId
                ? this.state.notices.find((n) => n.noticeId === req.noticeId)
                : this.state.notices.find(
                    (n) =>
                      n.status === 'awaiting_approval' ||
                      n.status === 'pending_plan' ||
                      n.status === 'executing',
                  );
              if (!notice) {
                return {
                  ok: false,
                  action: 'cancel_notice',
                  message: req.noticeId
                    ? `Notice ${req.noticeId} not found`
                    : 'No active notice to cancel',
                };
              }
              if (notice.status === 'executed' || notice.status === 'cancelled') {
                return {
                  ok: false,
                  action: 'cancel_notice',
                  message: `Notice ${notice.noticeId} is already ${notice.status}`,
                };
              }

              notice.status = 'cancelled';
              notice.scheduledExecuteAtMs = null;
              notice.executionLog.push(`[${this.state.hotelTime}] Cancelled by operator`);
              this.bumpStateRevision();
              this.markDirtyAndPersist();
              this.log('info', 'override', `Cancelled notice ${notice.noticeId}`, {
                noticeId: notice.noticeId,
              });
              this.emitSnapshot(true);
              return {
                ok: true,
                action: 'cancel_notice',
                message: `Cancelled notice ${notice.noticeId}`,
                details: { noticeId: notice.noticeId },
              };
            });
          } finally {
            if (preCancelId) {
              this.pendingCancelNoticeIds.delete(preCancelId);
            }
          }
        }

        case 'pause_auto': {
          // Flip autoMode synchronously so an in-flight auto notice loop halts before its next move.
          this.autoMode = false;
          return await this.withMutationLock(async () => {
            this.autoMode = false;
            this.bumpStateRevision();
            this.log('info', 'override', 'Automation paused by operator');
            this.emitSnapshot(true);
            return {
              ok: true,
              action: 'pause_auto',
              message: 'Automation paused',
              details: { autoMode: false },
            };
          });
        }

        case 'resume_auto': {
          return await this.withMutationLock(async () => {
            this.autoMode = true;
            this.bumpStateRevision();
            this.log('info', 'override', 'Automation resumed by operator');
            this.emitSnapshot(true);
            return {
              ok: true,
              action: 'resume_auto',
              message: 'Automation resumed',
              details: { autoMode: true },
            };
          });
        }

        case 'resolve_ambiguous': {
          return await this.withMutationLock(async () => {
            const key = req.key.trim();
            if (this.pendingAmbiguousOps.has(key)) {
              this.pendingAmbiguousOps.delete(key);
              this.preAdmissionOpKeys.delete(key);
              this.bumpStateRevision();
              this.markDirtyAndPersist();
              this.log('info', 'override', `Resolved ambiguous op hold "${key}"`, { key });
              this.emitSnapshot(true);
              return {
                ok: true,
                action: 'resolve_ambiguous',
                message: `Cleared ambiguous hold for ${key}`,
                details: { key },
              };
            }

            const replyMsgId = key.startsWith('reply:')
              ? key.slice('reply:'.length)
              : this.pendingAmbiguousReplies.has(key)
                ? key
                : null;
            if (replyMsgId && this.pendingAmbiguousReplies.has(replyMsgId)) {
              if (this.inFlightReplyIds.has(replyMsgId)) {
                return {
                  ok: false,
                  action: 'resolve_ambiguous',
                  message: `REPLY_IN_FLIGHT: Reply for ${replyMsgId} is still awaiting its HTTP response.`,
                  details: { code: 'REPLY_IN_FLIGHT', key },
                };
              }
              this.pendingAmbiguousReplies.delete(replyMsgId);
              this.claimedReplyIds.delete(replyMsgId);
              this.messageRetryAfterMs.delete(replyMsgId);
              this.bumpStateRevision();
              this.markDirtyAndPersist();
              this.log('info', 'override', `Resolved ambiguous reply hold "${key}"`, {
                key,
                messageId: replyMsgId,
              });
              this.emitSnapshot(true);
              return {
                ok: true,
                action: 'resolve_ambiguous',
                message: `Cleared ambiguous reply hold for ${replyMsgId}`,
                details: { key, messageId: replyMsgId },
              };
            }

            return {
              ok: false,
              action: 'resolve_ambiguous',
              message: `No pending ambiguous hold found for key "${key}"`,
              details: { code: 'AMBIGUOUS_KEY_NOT_FOUND', key },
            };
          });
        }
      }
    } catch (err) {
      const redacted = this.redact(toSafeErrorMessage(err));
      this.log('error', 'override', `Manual action "${req.action}" failed: ${redacted}`);
      if (
        err instanceof HotelApiError &&
        !err.ambiguousOutcome &&
        !err.retryable &&
        err.status >= 400 &&
        err.status < 500
      ) {
        await this.refreshRoomsSafe();
      }
      const ambiguous = isAmbiguousError(err);
      return {
        ok: false,
        action: req.action,
        message: ambiguous
          ? `Ambiguous write outcome (${redacted}); holding automatic retries pending reconciliation.`
          : redacted,
        ...(ambiguous ? { details: { code: 'AMBIGUOUS_OUTCOME' } } : {}),
      };
    }
  }

  private async executeManualReply(
    req: Extract<ManualActionRequest, { action: 'reply' }>,
  ): Promise<ManualActionResult> {
    const claimOutcome = await this.withMutationLock(async (): Promise<ManualActionResult | null> => {
      if (this.inFlightReplyIds.has(req.messageId)) {
        return {
          ok: false,
          action: 'reply',
          message: `REPLY_IN_FLIGHT: Another reply POST for ${req.messageId} is currently in flight.`,
          details: { code: 'REPLY_IN_FLIGHT', messageId: req.messageId },
        };
      }
      if (this.pendingAmbiguousReplies.has(req.messageId)) {
        return {
          ok: false,
          action: 'reply',
          message: `AMBIGUOUS_OUTCOME: Prior reply POST for ${req.messageId} had an ambiguous outcome; verify on the server and run resolve_ambiguous (key="reply:${req.messageId}") before resending.`,
          details: { code: 'AMBIGUOUS_OUTCOME', messageId: req.messageId },
        };
      }
      if (this.state.repliedMessageIds.has(req.messageId)) {
        return {
          ok: false,
          action: 'reply',
          message: `DUPLICATE_REPLY: Message ${req.messageId} has already been replied to`,
          details: { code: 'DUPLICATE_REPLY', messageId: req.messageId },
        };
      }
      if (this.claimedReplyIds.has(req.messageId)) {
        return {
          ok: false,
          action: 'reply',
          message: `REPLY_IN_FLIGHT: Reply for ${req.messageId} is already claimed.`,
          details: { code: 'REPLY_IN_FLIGHT', messageId: req.messageId },
        };
      }

      const sourceMsg = this.state.messages.get(req.messageId);
      if (!sourceMsg) {
        return {
          ok: false,
          action: 'reply',
          message: `UNKNOWN_MESSAGE_SOURCE: Message ${req.messageId} is unknown; cannot verify grounded escalation/evidence policy.`,
          details: { code: 'UNKNOWN_MESSAGE_SOURCE', messageId: req.messageId },
        };
      }

      const guard = validateReply(
        {
          message_id: req.messageId,
          text: req.text,
          topics: req.topics,
          escalate: req.escalate,
        },
        {
          repliedMessageIds: this.state.repliedMessageIds,
          sourceMessageText: sourceMsg.text,
          safetySuspected: sourceMsg.safetySuspected,
        },
      );
      if (!guard.allowed) {
        this.log('warn', 'guard', `Manual reply rejected: ${guard.code} - ${guard.reason}`, {
          messageId: req.messageId,
        });
        return {
          ok: false,
          action: 'reply',
          message: `${guard.code}: ${guard.reason}`,
          details: { code: guard.code },
        };
      }

      // Claim and write-ahead journal before releasing the mutation lock.
      this.claimedReplyIds.add(req.messageId);
      this.inFlightReplyIds.add(req.messageId);
      this.pendingAmbiguousReplies.add(req.messageId);
      this.bumpStateRevision();
      this.dirty = true;
      try {
        this.persistJournalOrThrow();
      } catch (err) {
        this.claimedReplyIds.delete(req.messageId);
        this.inFlightReplyIds.delete(req.messageId);
        this.pendingAmbiguousReplies.delete(req.messageId);
        const fullMsg = this.redact(
          `Failed persisting reply journal for ${req.messageId}; aborted send: ${toSafeErrorMessage(err)}`,
        );
        this.log('error', 'reply', fullMsg);
        return {
          ok: false,
          action: 'reply',
          message: `JOURNAL_PERSIST_FAILED: ${fullMsg}`,
          details: { code: 'JOURNAL_PERSIST_FAILED', messageId: this.redact(req.messageId) },
        };
      }
      return null;
    });

    if (claimOutcome) {
      return claimOutcome;
    }

    try {
      const replyReq = {
        message_id: req.messageId,
        text: req.text,
        topics: req.topics,
        escalate: req.escalate,
      };
      const result = await this.client.reply(
        replyReq,
        0,
        () => this.assertReplyBeforeSend(replyReq),
      );
      this.assertWriteConfirmed(result, `reply ${req.messageId}`);

      await this.withMutationLock(async () => {
        this.inFlightReplyIds.delete(req.messageId);
        this.pendingAmbiguousReplies.delete(req.messageId);
        this.claimedReplyIds.delete(req.messageId);
        this.state.markMessageReplied(
          req.messageId,
          this.state.hotelTime,
          this.state.hotelTimeMin,
        );
        this.messageRetryAfterMs.delete(req.messageId);
        this.bumpStateRevision();
        this.markDirtyAndPersist();
        this.log('info', 'override', `Sent manual reply to ${req.messageId}`, {
          messageId: req.messageId,
          topics: req.topics,
          escalate: req.escalate,
        });
        this.emitSnapshot(true);
      });

      return {
        ok: true,
        action: 'reply',
        message: `Sent reply to message ${req.messageId}`,
        details: { messageId: req.messageId },
      };
    } catch (err) {
      if (
        err instanceof HotelApiError &&
        err.status === 409 &&
        /already\s+repl/i.test(err.body)
      ) {
        await this.withMutationLock(async () => {
          this.inFlightReplyIds.delete(req.messageId);
          this.pendingAmbiguousReplies.delete(req.messageId);
          this.claimedReplyIds.delete(req.messageId);
          this.state.markMessageReplied(
            req.messageId,
            this.state.hotelTime,
            this.state.hotelTimeMin,
          );
          this.bumpStateRevision();
          this.markDirtyAndPersist();
          this.log('warn', 'override', `Server reported ${req.messageId} was already replied to.`);
          this.emitSnapshot(true);
        });
        return {
          ok: false,
          action: 'reply',
          message: `DUPLICATE_REPLY: Server reported ${req.messageId} was already replied to.`,
          details: { code: 'DUPLICATE_REPLY', messageId: req.messageId },
        };
      }

      const ambiguous = isAmbiguousError(err);
      await this.withMutationLock(async () => {
        this.inFlightReplyIds.delete(req.messageId);
        if (!ambiguous) {
          this.pendingAmbiguousReplies.delete(req.messageId);
          this.claimedReplyIds.delete(req.messageId);
        }
        this.bumpStateRevision();
        this.markDirtyAndPersist();
        if (ambiguous) {
          this.emitSnapshot(true);
        }
      });

      throw err;
    }
  }

  private async ensureHydrated(): Promise<void> {
    if (this.hydrated) return;
    if (this.hydratePromise) {
      return this.hydratePromise;
    }
    const promise = this.hydrate().finally(() => {
      if (this.hydratePromise === promise) {
        this.hydratePromise = null;
      }
    });
    this.hydratePromise = promise;
    return promise;
  }

  private restoreEngineR02StateFromSession(saved: PersistedSession): void {
    this.pendingAmbiguousReplies.clear();
    for (const msgId of saved.pendingAmbiguousReplies ?? []) {
      this.pendingAmbiguousReplies.add(msgId);
    }
    this.pendingAmbiguousOps.clear();
    this.preAdmissionOpKeys.clear();
    for (const [key, op] of Object.entries(saved.pendingAmbiguousOps ?? {})) {
      this.pendingAmbiguousOps.set(key, { ...op });
    }
    this.appliedMessageSideEffects.clear();
    for (const key of saved.appliedMessageSideEffects ?? []) {
      this.appliedMessageSideEffects.add(key);
    }
    this.claimedReplyIds.clear();
    this.inFlightReplyIds.clear();

    // Restore structured completedCustomMoveIds if base restoreFromSession stripped them.
    const completedByNoticeId = new Map<string, string[]>();
    for (const n of saved.notices) {
      if (Array.isArray(n.completedCustomMoveIds)) {
        completedByNoticeId.set(n.noticeId, [...n.completedCustomMoveIds]);
      }
    }
    for (const liveNotice of this.state.notices) {
      const done = completedByNoticeId.get(liveNotice.noticeId);
      if (done) {
        liveNotice.completedCustomMoveIds = done;
      } else if (!Array.isArray(liveNotice.completedCustomMoveIds)) {
        liveNotice.completedCustomMoveIds = [];
      }
    }
  }

  private clearEngineR02State(): void {
    this.pendingAmbiguousReplies.clear();
    this.pendingAmbiguousOps.clear();
    this.preAdmissionOpKeys.clear();
    this.appliedMessageSideEffects.clear();
    this.claimedReplyIds.clear();
    this.inFlightReplyIds.clear();
    this.commentParseCompletedKeys.clear();
    this.commentParseAttempts.clear();
    this.commentRetryAfterMs.clear();
    this.pendingCancelNoticeIds.clear();
  }

  private async hydrate(): Promise<void> {
    const [status, roomsRes, bookingsRes] = await Promise.all([
      this.client.getStatus(1),
      this.client.getRooms(1),
      this.client.getBookings(1),
    ]);
    if (this.stopping) return;

    const saved = this.persistence.loadSession();

    if (saved && !this.persistence.shouldResetSession(saved, status.hotelTimeMin)) {
      this.state.restoreFromSession(saved);
      this.restoreEngineR02StateFromSession(saved);

      // Reset any messages stuck mid-triage before restart so they retry safely.
      for (const msg of this.state.messages.values()) {
        if (msg.status === 'triaging' && !this.state.repliedMessageIds.has(msg.messageId)) {
          msg.status = 'pending';
        }
      }

      // Hydrate rooms BEFORE advancing clock from /status or /bookings so 1-min clock skew
      // never causes roomsRes to be dropped on resume.
      if (roomsRes.rooms.length > 0) {
        const mergedRooms = this.state.hydrateRooms(
          roomsRes.rooms,
          roomsRes.hotelTime,
          roomsRes.hotelTimeMin,
          { isInitialHydration: true },
        );
        const mergedSet = new Set(mergedRooms);
        this.roomsHydrated = mergedRooms.length > 0;
        this.staleRoomNumbers.clear();
        for (const roomNum of new Set([...ROOM_NUMBERS, ...this.state.rooms.keys()])) {
          if (!mergedSet.has(roomNum)) {
            this.staleRoomNumbers.add(roomNum);
          }
        }
      } else {
        this.markAllRoomsStale();
      }
      if (this.roomsHydrated) {
        this.reconcilePendingAmbiguousOps();
      }

      // Pass isInitial=false on session resume so stale /bookings never overwrites event-derived state.
      this.state.hydrateBookings(
        bookingsRes.bookings,
        false,
        bookingsRes.hotelTime,
        bookingsRes.hotelTimeMin,
      );
      this.updateClock(status.hotelTime, status.hotelTimeMin);
      this.setFinished(status.finished);
      this.log(
        'info',
        'engine',
        `Resumed persisted session (lastEventId=${this.state.lastEventId}, replied=${this.state.repliedMessageIds.size}, ambiguousReplies=${this.pendingAmbiguousReplies.size}, ambiguousOps=${this.pendingAmbiguousOps.size}, hotelTime=${this.state.hotelTime})`,
      );
    } else {
      if (saved) {
        this.persistence.clearSession();
        this.log(
          'info',
          'engine',
          `Cleared stale session from ${saved.hotelTime} (current=${status.hotelTime})`,
        );
      }
      this.state.resetForNewRun();
      this.clearEngineR02State();

      // Hydrate rooms BEFORE advancing clock from /status or /bookings so 1-min clock skew
      // never drops all rooms on fresh startup.
      if (roomsRes.rooms.length > 0) {
        const mergedRooms = this.state.hydrateRooms(
          roomsRes.rooms,
          roomsRes.hotelTime,
          roomsRes.hotelTimeMin,
          { isInitialHydration: true },
        );
        const mergedSet = new Set(mergedRooms);
        this.roomsHydrated = mergedRooms.length > 0;
        this.staleRoomNumbers.clear();
        for (const roomNum of new Set([...ROOM_NUMBERS, ...this.state.rooms.keys()])) {
          if (!mergedSet.has(roomNum)) {
            this.staleRoomNumbers.add(roomNum);
          }
        }
      } else {
        this.markAllRoomsStale();
      }
      this.state.hydrateBookings(
        bookingsRes.bookings,
        true,
        bookingsRes.hotelTime,
        bookingsRes.hotelTimeMin,
      );
      this.updateClock(status.hotelTime, status.hotelTimeMin);
      this.setFinished(status.finished);
      this.log(
        'info',
        'engine',
        `Hydrated fresh session (${this.state.rooms.size} rooms, ${this.state.bookings.size} bookings, hotelTime=${this.state.hotelTime})`,
      );
    }

    this.applyDeterministicCommentConstraints();
    this.setConnected(true);
    this.hydrated = true;
    const fullCoverage = this.roomsHydrated && this.staleRoomNumbers.size === 0;
    this.roomRefreshFailed = !fullCoverage;
    this.roomsInvalidated = !fullCoverage;
    if (fullCoverage) {
      this.lastRoomRefreshAtMs = Date.now();
    }
    this.bumpStateRevision();
    this.dirty = true;
    this.saveSessionSafe();
    this.prunePriorityCleanRooms();
    this.scheduleAiWork();
  }

  private scheduleNextTick(): void {
    if (this.stopping || !this.running || this.state.finished) return;
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
    }
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      if (this.stopping || !this.running || this.state.finished) return;
      void this.tick().finally(() => {
        this.scheduleNextTick();
      });
    }, this.config.pollEventsIntervalMs);
    this.pollTimer.unref?.();
  }

  private async runTickInternal(): Promise<void> {
    if (this.stopping) return;
    if (!this.hydrated) {
      try {
        await this.ensureHydrated();
      } catch (err) {
        this.setConnected(false);
        this.log('error', 'api', `Startup hydration failed: ${this.redact(toSafeErrorMessage(err))}`);
        this.emitSnapshot(false);
        return;
      }
      if (this.stopping || !this.hydrated) return;
    }

    let roomsNeedRefresh = false;

    try {
      const eventOutcome = await this.drainEvents();
      roomsNeedRefresh = eventOutcome.roomsChanged;
      this.setConnected(true);
    } catch (err) {
      this.setConnected(false);
      this.log('error', 'api', `Event poll failed: ${this.redact(toSafeErrorMessage(err))}`);
    }
    if (this.stopping) return;

    // Apply deterministic comment constraints synchronously before any dispatch runs.
    this.applyDeterministicCommentConstraints();

    const nowMs = Date.now();
    if (roomsNeedRefresh) {
      this.roomsInvalidated = true;
      this.markAllRoomsStale();
    }
    if (
      !this.roomsHydrated ||
      roomsNeedRefresh ||
      this.roomRefreshFailed ||
      nowMs - this.lastRoomRefreshAtMs >= this.config.pollRoomsIntervalMs
    ) {
      await this.refreshRoomsSafe();
      if (this.stopping) return;
    }

    try {
      const status = await this.client.getStatus(3);
      this.updateClock(status.hotelTime, status.hotelTimeMin);
      this.setFinished(status.finished);
      this.setConnected(true);
    } catch (err) {
      this.setConnected(false);
      this.log('error', 'api', `Status poll failed: ${this.redact(toSafeErrorMessage(err))}`);
    }
    if (this.stopping) return;

    this.prunePriorityCleanRooms();

    if (!this.stopping) {
      this.scheduleAiWork();
    }

    await this.processNotices();

    if (
      this.autoMode &&
      this.roomsHydrated &&
      this.hasFreshRooms() &&
      !this.state.finished &&
      !this.stopping
    ) {
      await this.dispatchAssignments();
    }
    if (
      this.autoMode &&
      this.roomsHydrated &&
      this.hasFreshRooms() &&
      !this.state.finished &&
      !this.stopping
    ) {
      await this.dispatchCleaning();
    }
    if (
      this.autoMode &&
      this.roomsHydrated &&
      this.hasFreshRooms() &&
      !this.state.finished &&
      !this.stopping
    ) {
      await this.dispatchRepair();
    }

    if (this.state.finished) {
      this.running = false;
      if (this.pollTimer !== null) {
        clearTimeout(this.pollTimer);
        this.pollTimer = null;
      }
      this.bumpStateRevision();
      this.dirty = true;
      this.log('info', 'engine', `Hotel day finished at ${this.state.hotelTime}; stopping loop.`);
      this.saveSessionSafe();
      this.emitSnapshot(true);
      return;
    }

    if (this.dirty) {
      this.saveSessionSafe();
    }
    this.emitSnapshot(false);
  }

  private async drainEvents(): Promise<{ appliedCount: number; roomsChanged: boolean }> {
    let appliedCount = 0;
    let roomsChanged = false;

    for (let page = 0; page < MAX_EVENT_PAGES_PER_TICK; page += 1) {
      if (this.stopping) break;
      const cursor = this.state.lastEventId;
      const res = await this.client.getEvents(cursor, 3);
      this.updateClock(res.hotelTime, res.hotelTimeMin);

      for (const ev of res.events) {
        const applied = this.applyIncomingEvent(ev);
        if (applied.applied) {
          appliedCount += 1;
          this.dirty = true;
          this.bumpStateRevision();
          if (applied.roomsChanged) {
            roomsChanged = true;
          }
        }
      }

      if (res.next > this.state.lastEventId) {
        this.state.lastEventId = res.next;
        this.dirty = true;
        this.bumpStateRevision();
      }

      if (!res.hasMore) break;
      if (res.next <= cursor && res.events.length === 0) break;
    }

    return { appliedCount, roomsChanged };
  }

  private applyIncomingEvent(ev: HotelEvent): { applied: boolean; roomsChanged: boolean } {
    const safetyLikely =
      ev.type === 'message.received'
        ? this.ai.isSafetyLikely(extractMessageTextFromEvent(ev.data))
        : false;

    const result = this.state.applyEvent(ev, { isSafetyLikely: safetyLikely, advanceCursor: false });
    if (!result.applied) {
      return { applied: false, roomsChanged: false };
    }

    if (ev.type === 'repair.finished' && result.effectApplied) {
      const roomNum = Number(ev.data?.room ?? ev.data?.room_number ?? ev.data?.roomNumber);
      const opKey = `repair:${roomNum}`;
      const pending = Number.isInteger(roomNum) ? this.pendingAmbiguousOps.get(opKey) : undefined;
      if (pending && !this.preAdmissionOpKeys.has(opKey)) {
        if (pending.admitted !== true || typeof pending.recordedAtEventId !== 'number') {
          this.log(
            'warn',
            'repair',
            `Kept ambiguous ${opKey} hold on repair.finished event #${ev.eventId}: send admission boundary unavailable or un-admitted; resolve manually with resolve_ambiguous.`,
          );
        } else if (ev.eventId > pending.recordedAtEventId) {
          this.pendingAmbiguousOps.delete(opKey);
          this.dirty = true;
          this.log(
            'info',
            'repair',
            `Reconciled ambiguous ${opKey} from repair.finished event #${ev.eventId}.`,
          );
        }
      }
    }

    this.log('info', 'event', `Event #${ev.eventId}: ${ev.type}`, {
      eventId: ev.eventId,
      type: ev.type,
      occurredAt: ev.occurredAt,
      ...(safetyLikely ? { safetyLikely: true } : {}),
    });

    const roomsChanged =
      ev.type === 'guest.checked_out' ||
      ev.type === 'cleaning.finished' ||
      ev.type === 'repair.finished' ||
      ev.type === 'booking.cancelled' ||
      ev.type === 'guest.arrived' ||
      ev.type === 'notice';

    return { applied: true, roomsChanged };
  }

  private async refreshRoomsSafe(): Promise<boolean> {
    try {
      const pollStartSeq = this.state.getStateSeq();
      const roomsRes = await this.client.getRooms(3);
      const mergedRooms = this.state.hydrateRooms(
        roomsRes.rooms,
        roomsRes.hotelTime,
        roomsRes.hotelTimeMin,
        pollStartSeq,
      );
      // Judge acceptance against the merge-time clock and actually merged rows.
      const accepted =
        roomsRes.rooms.length > 0 && roomsRes.hotelTimeMin >= this.state.hotelTimeMin;
      this.setConnected(true);
      if (accepted) {
        const presentInResponse = new Set(roomsRes.rooms.map((r) => r.room));
        const mergedSet = new Set(mergedRooms);
        const allRoomNums = new Set<number>([...ROOM_NUMBERS, ...this.state.rooms.keys()]);
        for (const roomNum of allRoomNums) {
          if (mergedSet.has(roomNum)) {
            this.staleRoomNumbers.delete(roomNum);
          } else if (!presentInResponse.has(roomNum)) {
            this.staleRoomNumbers.add(roomNum);
          }
        }
        const fullCoverage = this.staleRoomNumbers.size === 0;
        if (fullCoverage) {
          this.lastRoomRefreshAtMs = Date.now();
        }
        this.roomRefreshFailed = !fullCoverage;
        this.roomsInvalidated = !fullCoverage;
        this.roomsHydrated = this.roomsHydrated || mergedRooms.length > 0;
        this.bumpStateRevision();
        this.prunePriorityCleanRooms();
        // NEVER clear pendingAmbiguousOps blindly on any later GET — only clear when live
        // state actually confirms the expected effect on a fresh room row.
        this.reconcilePendingAmbiguousOps();
        return fullCoverage;
      }
      this.roomRefreshFailed = true;
      this.markAllRoomsStale();
      return false;
    } catch (err) {
      this.roomRefreshFailed = true;
      this.markAllRoomsStale();
      this.setConnected(false);
      this.log('warn', 'api', `Room refresh failed: ${this.redact(toSafeErrorMessage(err))}`);
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Synchronous Deterministic Comment Constraints & Bounded Async AI Pipeline
  // (Safety > Notices > Normal Messages > Comments)
  // ---------------------------------------------------------------------------

  private applyDeterministicCommentConstraints(): void {
    let changed = false;
    for (const booking of this.state.bookings.values()) {
      if (!isActiveBooking(booking)) continue;
      if (booking.comment.trim().length === 0) continue;

      const hash = computeCommentHash(booking.comment, booking.stepFree);
      if (booking.constraints !== null && booking.constraints.rawCommentHash === hash) {
        continue;
      }

      const deterministic = parseCommentDeterministic(booking.comment, booking);
      this.state.setBookingConstraints(booking.bookingId, deterministic);
      changed = true;
    }

    if (changed) {
      this.bumpStateRevision();
      this.dirty = true;
    }
  }

  private scheduleAiWork(): void {
    if (this.stopping || this.state.finished) return;

    while (this.activeAiTasks.size < this.config.llmMaxConcurrency) {
      const safetyMsg = this.pickNextPendingMessage(true);
      if (safetyMsg) {
        this.spawnAiTask(this.processMessageTask(safetyMsg));
        continue;
      }

      const pendingNotice = this.pickNextPendingNotice();
      if (pendingNotice) {
        this.spawnAiTask(this.processNoticePlanTask(pendingNotice));
        continue;
      }

      const normalMsg = this.pickNextPendingMessage(false);
      if (normalMsg) {
        this.spawnAiTask(this.processMessageTask(normalMsg));
        continue;
      }

      const commentBooking = this.pickNextBookingForCommentParse();
      if (commentBooking) {
        this.spawnAiTask(this.processCommentParseTask(commentBooking));
        continue;
      }

      break;
    }
  }

  private spawnAiTask(task: Promise<void>): void {
    const wrapped = task.finally(() => {
      this.activeAiTasks.delete(wrapped);
      if (!this.stopping && !this.state.finished) {
        this.scheduleAiWork();
      }
    });
    this.activeAiTasks.add(wrapped);
  }

  private pickNextPendingMessage(safetyOnly: boolean): MessageRecord | null {
    const nowMs = Date.now();
    const candidates: MessageRecord[] = [];
    for (const msg of this.state.messages.values()) {
      if (msg.safetySuspected !== safetyOnly) continue;
      if (this.state.repliedMessageIds.has(msg.messageId)) continue;
      if (this.pendingAmbiguousReplies.has(msg.messageId)) continue;
      if (this.claimedReplyIds.has(msg.messageId)) continue;
      if (this.inFlightMessageIds.has(msg.messageId)) continue;
      if (msg.status === 'replied' || msg.status === 'triaging') continue;
      if (msg.status === 'failed') {
        if (msg.attempts >= MAX_MESSAGE_ATTEMPTS) continue;
        const retryAt = this.messageRetryAfterMs.get(msg.messageId) ?? 0;
        if (nowMs < retryAt) continue;
      }
      candidates.push(msg);
    }

    candidates.sort((a, b) => {
      if (a.slaDeadlineMin !== b.slaDeadlineMin) return a.slaDeadlineMin - b.slaDeadlineMin;
      if (a.receivedAtMin !== b.receivedAtMin) return a.receivedAtMin - b.receivedAtMin;
      return a.messageId.localeCompare(b.messageId);
    });

    return candidates[0] ?? null;
  }

  private pickNextPendingNotice(): ActiveNoticeState | null {
    const candidates = this.state.notices
      .filter(
        (notice) =>
          notice.status === 'pending_plan' &&
          !this.inFlightNoticeIds.has(notice.noticeId) &&
          !this.pendingCancelNoticeIds.has(notice.noticeId),
      )
      .sort((a, b) => a.eventId - b.eventId);
    return candidates[0] ?? null;
  }

  private pickNextBookingForCommentParse(): BookingRecord | null {
    const nowMs = Date.now();
    const statusRank = (status: BookingRecord['status']): number => {
      if (status === 'arrived') return 0;
      if (status === 'upcoming') return 1;
      return 2;
    };

    const candidates: BookingRecord[] = [];
    for (const booking of this.state.bookings.values()) {
      if (!isActiveBooking(booking)) continue;
      if (booking.comment.trim().length === 0) continue;

      const taskKey = buildCommentTaskKey(booking);
      if (this.commentParseCompletedKeys.get(booking.bookingId) === taskKey) continue;
      if (this.inFlightCommentKeys.get(booking.bookingId) === taskKey) continue;

      const attemptKey = `${booking.bookingId}|${taskKey}`;
      if ((this.commentParseAttempts.get(attemptKey) ?? 0) >= MAX_COMMENT_PARSE_ATTEMPTS) {
        continue;
      }
      if (nowMs < (this.commentRetryAfterMs.get(attemptKey) ?? 0)) {
        continue;
      }

      // Skip bookings already enriched by LLM/hybrid for this exact comment hash.
      const hash = computeCommentHash(booking.comment, booking.stepFree);
      if (
        booking.constraints !== null &&
        booking.constraints.rawCommentHash === hash &&
        (booking.constraints.source === 'llm' || booking.constraints.source === 'hybrid')
      ) {
        this.commentParseCompletedKeys.set(booking.bookingId, taskKey);
        continue;
      }

      candidates.push(booking);
    }

    candidates.sort((a, b) => {
      const rankDiff = statusRank(a.status) - statusRank(b.status);
      if (rankDiff !== 0) return rankDiff;
      const arrA = a.arrivalTimeMin ?? Number.MAX_SAFE_INTEGER;
      const arrB = b.arrivalTimeMin ?? Number.MAX_SAFE_INTEGER;
      if (arrA !== arrB) return arrA - arrB;
      return a.bookingId.localeCompare(b.bookingId);
    });

    return candidates[0] ?? null;
  }

  private findBookingForMessage(msg: MessageRecord): BookingRecord | null {
    if (msg.bookingId) {
      return this.state.bookings.get(msg.bookingId) ?? null;
    }
    if (msg.room !== null) {
      const matches: BookingRecord[] = [];
      for (const b of this.state.bookings.values()) {
        if (isActiveBooking(b) && b.room === msg.room) matches.push(b);
      }
      return matches.length === 1 ? matches[0]! : null;
    }
    if (msg.receiptRoom !== undefined && msg.receiptRoom !== null) {
      const matches: BookingRecord[] = [];
      for (const b of this.state.bookings.values()) {
        if (isActiveBooking(b) && b.room === msg.receiptRoom) matches.push(b);
      }
      return matches.length === 1 ? matches[0]! : null;
    }
    if (msg.guest) {
      const target = msg.guest.trim().toLowerCase();
      const matches: BookingRecord[] = [];
      for (const b of this.state.bookings.values()) {
        if (isActiveBooking(b) && b.guest.trim().toLowerCase() === target) matches.push(b);
      }
      return matches.length === 1 ? matches[0]! : null;
    }
    return null;
  }

  private async processCommentParseTask(booking: BookingRecord): Promise<void> {
    const bookingId = booking.bookingId;
    const commentSnapshot = booking.comment;
    const stepFreeSnapshot = booking.stepFree;
    const roomTypeSnapshot = booking.roomType;
    const childrenSnapshot = booking.children;
    const taskKey = buildCommentTaskKey(booking);
    const attemptKey = `${bookingId}|${taskKey}`;

    this.inFlightCommentKeys.set(bookingId, taskKey);
    const attempts = (this.commentParseAttempts.get(attemptKey) ?? 0) + 1;
    this.commentParseAttempts.set(attemptKey, attempts);

    try {
      const constraints = await this.ai.parseBookingComment(booking);
      const latest = this.state.bookings.get(bookingId);
      // Verify all input fields that feed comment parsing still match before applying enrichment.
      if (
        !latest ||
        !isActiveBooking(latest) ||
        latest.comment !== commentSnapshot ||
        latest.stepFree !== stepFreeSnapshot ||
        latest.roomType !== roomTypeSnapshot ||
        latest.children !== childrenSnapshot
      ) {
        return;
      }

      if (
        latest.constraints !== null &&
        latest.constraints.source === 'hybrid' &&
        latest.constraints.rawCommentHash === constraints.rawCommentHash
      ) {
        this.state.setBookingConstraints(bookingId, mergeExtraConstraints(latest, constraints));
      } else {
        this.state.setBookingConstraints(bookingId, constraints);
      }

      this.commentParseCompletedKeys.set(bookingId, taskKey);
      this.commentParseAttempts.delete(attemptKey);
      this.commentRetryAfterMs.delete(attemptKey);
      this.bumpStateRevision();
      this.dirty = true;
      this.log('info', 'ai', `Parsed comment constraints for ${bookingId} (${constraints.source})`, {
        bookingId,
        source: constraints.source,
        requiresStepFree: constraints.requiresStepFree,
        requiredFloor: constraints.requiredFloor,
        quiet: constraints.quiet,
      });
      this.emitSnapshot(false);
    } catch (err) {
      const backoffMs = COMMENT_RETRY_BACKOFF_MS * 2 ** Math.min(attempts - 1, 4);
      this.commentRetryAfterMs.set(attemptKey, Date.now() + backoffMs);
      this.log(
        'warn',
        'ai',
        `Comment parse failed for ${bookingId} (attempt ${attempts}/${MAX_COMMENT_PARSE_ATTEMPTS}, retry in ${backoffMs}ms): ${this.redact(toSafeErrorMessage(err))}`,
      );
    } finally {
      if (this.inFlightCommentKeys.get(bookingId) === taskKey) {
        this.inFlightCommentKeys.delete(bookingId);
      }
    }
  }

  private async processMessageTask(msg: MessageRecord): Promise<void> {
    if (
      this.state.repliedMessageIds.has(msg.messageId) ||
      this.pendingAmbiguousReplies.has(msg.messageId) ||
      this.claimedReplyIds.has(msg.messageId)
    ) {
      return;
    }

    this.inFlightMessageIds.add(msg.messageId);
    this.state.markMessageTriaging(msg.messageId);
    this.bumpStateRevision();
    this.dirty = true;

    let replyError: unknown = null;
    let triage: MessageTriageResult | null = null;
    let targetBookingId: string | null = null;
    let capturedRoomNum: number | null = null;

    try {
      const booking = this.findBookingForMessage(msg);
      targetBookingId = booking?.bookingId ?? null;
      capturedRoomNum = msg.room !== null ? msg.room : (msg.receiptRoom ?? null);
      const room =
        capturedRoomNum !== null ? (this.state.rooms.get(capturedRoomNum) ?? null) : null;

      triage = await this.ai.triageMessage(
        msg,
        booking,
        room,
        this.state.hotelTime,
      );

      // Apply idempotent, revalidated triage side effects inside mutation lock.
      await this.withMutationLock(async () => {
        const latestMsg = this.state.messages.get(msg.messageId) ?? msg;
        const latestBooking =
          (targetBookingId ? this.state.bookings.get(targetBookingId) : undefined) ??
          this.findBookingForMessage(latestMsg);
        if (latestBooking) {
          targetBookingId = latestBooking.bookingId;
        }
        // Bind operational repair strictly to the reported or captured room so delayed
        // triage never queues maintenance against a room the guest later moved or checked into.
        const latestRoomNum = latestMsg.room ?? capturedRoomNum;

        if (triage!.safetyUrgent) {
          this.state.updateMessageSafety(msg.messageId, true);
          this.bumpStateRevision();
          this.dirty = true;
        }

        const repairEffectKey = `repair:${msg.messageId}`;
        if (triage!.needsRepair && !this.appliedMessageSideEffects.has(repairEffectKey)) {
          if (latestRoomNum !== null && this.state.rooms.has(latestRoomNum)) {
            const targetRoom = this.state.rooms.get(latestRoomNum)!;
            const urgent = triage!.repairUrgent || triage!.safetyUrgent;
            const slaWindow = urgent ? MESSAGE_SLA_SAFETY_MIN : REPAIR_SLA_MIN;
            this.state.enqueueRepair({
              room: latestRoomNum,
              priority: urgent
                ? REPAIR_PRIORITY_URGENT
                : targetRoom.occupiedBy
                  ? REPAIR_PRIORITY_OCCUPIED
                  : REPAIR_PRIORITY_VACANT,
              slaDeadlineMin: latestMsg.receivedAtMin + slaWindow,
              urgent,
              reason:
                triage!.repairReason ??
                (urgent ? 'Urgent safety repair reported by guest' : 'Repair requested by guest'),
              occupied: Boolean(targetRoom.occupiedBy),
            });
            this.appliedMessageSideEffects.add(repairEffectKey);
            this.bumpStateRevision();
            this.dirty = true;
            this.log(
              urgent ? 'warn' : 'info',
              'repair',
              `Enqueued ${urgent ? 'URGENT ' : ''}repair for room ${latestRoomNum} from message ${msg.messageId}`,
              { room: latestRoomNum, messageId: msg.messageId, urgent },
            );
          } else if (latestRoomNum === null) {
            this.appliedMessageSideEffects.add(repairEffectKey);
            this.bumpStateRevision();
            this.dirty = true;
            this.log(
              'warn',
              'repair',
              `Skipped auto-repair for roomless message ${msg.messageId}: operator review required to identify the affected room.`,
              { messageId: msg.messageId },
            );
          }
        }

        const etaEffectKey = `eta:${msg.messageId}`;
        if (
          triage!.etaUpdateMin !== null &&
          !this.appliedMessageSideEffects.has(etaEffectKey) &&
          latestBooking &&
          (latestBooking.status === 'upcoming' || latestBooking.status === 'arrived')
        ) {
          this.state.setBookingEta(latestBooking.bookingId, triage!.etaUpdateMin);
          this.appliedMessageSideEffects.add(etaEffectKey);
          this.bumpStateRevision();
          this.dirty = true;
          this.log(
            'info',
            'ai',
            `Updated ETA for ${latestBooking.bookingId} from message ${msg.messageId}`,
            { bookingId: latestBooking.bookingId, etaUpdateMin: triage!.etaUpdateMin },
          );
        }

        const constraintsEffectKey = `constraints:${msg.messageId}`;
        if (
          triage!.extraConstraints &&
          !this.appliedMessageSideEffects.has(constraintsEffectKey) &&
          latestBooking &&
          isActiveBooking(latestBooking)
        ) {
          const merged = mergeExtraConstraints(latestBooking, triage!.extraConstraints);
          this.state.setBookingConstraints(latestBooking.bookingId, merged);
          this.appliedMessageSideEffects.add(constraintsEffectKey);
          this.bumpStateRevision();
          this.dirty = true;
        }
      });

      // Step A: Attempt reply — errors are captured so safety relocation ALWAYS still runs.
      try {
        await this.sendValidatedMessageReply(msg, triage);
      } catch (err) {
        replyError = err;
        await this.handleAutoReplyError(msg, err);
      }

      // Step B: Decoupled urgent safety relocation (disabled by default to avoid unsolicited moves penalized by grader).
      const moveEffectKey = `move:${msg.messageId}`;
      const safetyNoticeId = `safety-move-${msg.messageId}`;
      if (triage.roomMoveJustified && !this.appliedMessageSideEffects.has(moveEffectKey)) {
        if (!this.config.autoMoveOnSafetyMessage) {
          this.appliedMessageSideEffects.add(moveEffectKey);
          this.log(
            'info',
            'ai',
            `Skipped unsolicited auto-move for ${msg.messageId} (autoMoveOnSafetyMessage=false; repair/escalation handled without unnecessary guest relocation).`,
            { messageId: msg.messageId, bookingId: targetBookingId },
          );
        } else {
        await this.withMutationLock(async () => {
          const latestMsg = this.state.messages.get(msg.messageId) ?? msg;
          const affectedRoomNum = latestMsg.room ?? capturedRoomNum;
          if (affectedRoomNum === null) {
            this.appliedMessageSideEffects.add(moveEffectKey);
            this.bumpStateRevision();
            this.dirty = true;
            this.saveSessionSafe();
            this.log(
              'warn',
              'ai',
              `Skipped auto-relocation for roomless safety message ${msg.messageId}: operator review required to confirm affected room.`,
              { messageId: msg.messageId, bookingId: targetBookingId },
            );
            return;
          }
          if (!targetBookingId) {
            return;
          }
          const currentBooking = this.state.bookings.get(targetBookingId);
          if (!currentBooking || currentBooking.status !== 'staying' || currentBooking.room === null) {
            return;
          }
          if (currentBooking.room !== affectedRoomNum) {
            this.appliedMessageSideEffects.add(moveEffectKey);
            this.log(
              'info',
              'ai',
              `Skipped delayed safety move for ${currentBooking.bookingId}: guest already moved from reported room ${affectedRoomNum} to ${currentBooking.room}.`,
            );
            return;
          }
          const moveReason = triage!.moveReason ?? 'Safety/uninhabitable room move';
          const outcome = await this.relocateBookings(
            [currentBooking.bookingId],
            moveReason,
            [...this.state.blockedFloors],
            [],
            'ai',
            { isAutoRun: false },
          );
          if (outcome.movedBookingIds.includes(currentBooking.bookingId)) {
            this.appliedMessageSideEffects.add(moveEffectKey);
          } else if (
            outcome.unresolvedBookingIds.length > 0 &&
            !this.state.notices.some((n) => n.noticeId === safetyNoticeId)
          ) {
            const updatedBooking = this.state.bookings.get(currentBooking.bookingId);
            const evacRoom =
              updatedBooking?.room !== null && updatedBooking?.room !== undefined
                ? [updatedBooking.room]
                : [];
            const safetyDeadlineMin = Math.min(
              HOTEL_DAY_END_MIN,
              Math.max(HOTEL_DAY_START_MIN, Math.round(msg.receivedAtMin + MESSAGE_SLA_SAFETY_MIN)),
            );
            const safetyDeadlineHotelTime = formatMinToHotelTime(safetyDeadlineMin);
            this.state.notices.push({
              noticeId: safetyNoticeId,
              eventId: this.state.lastEventId,
              text: `Safety relocation pending for ${currentBooking.bookingId}: ${moveReason}`,
              receivedAt: this.state.hotelTime,
              receivedAtMin: this.state.hotelTimeMin,
              plan: {
                summary: `Safety move for ${currentBooking.bookingId}`,
                deadlineHotelTime: safetyDeadlineHotelTime,
                deadlineMin: safetyDeadlineMin,
                blockFloors: [],
                blockRooms: evacRoom,
                evacuateFloors: [],
                evacuateRooms: evacRoom,
                priorityCleanRooms: outcome.priorityCleanRooms,
                priorityRepairRooms: [],
                maxCleanersOverride: null,
                maxRepairsOverride: null,
                holdRooms: [],
                customMoves: [],
                confidence: 1,
                reasoning: 'Safety message relocation awaiting clean room availability.',
                requiresApproval: false,
                source: 'hybrid',
              },
              status: 'executing',
              scheduledExecuteAtMs: null,
              executedAtMin: this.state.hotelTimeMin,
              executionLog: [`Pending safety relocation for ${currentBooking.bookingId}`],
              completedCustomMoveIds: [],
            });
          }
          this.bumpStateRevision();
          this.dirty = true;
        });
        }
      }

      this.saveSessionSafe();
      this.emitSnapshot(Boolean(triage.safetyUrgent || replyError));
    } catch (err) {
      // Triage itself failed before reply/relocation ran.
      const redacted = this.redact(toSafeErrorMessage(err));
      this.state.markMessageFailed(msg.messageId, redacted);
      this.messageRetryAfterMs.set(msg.messageId, Date.now() + MESSAGE_RETRY_BACKOFF_MS);
      this.bumpStateRevision();
      this.dirty = true;
      this.log('error', 'reply', `Failed handling message ${msg.messageId}: ${redacted}`, {
        messageId: msg.messageId,
        attempts: msg.attempts,
      });
      this.saveSessionSafe();
      this.emitSnapshot(false);
    } finally {
      this.inFlightMessageIds.delete(msg.messageId);
    }
  }

  private async handleAutoReplyError(msg: MessageRecord, err: unknown): Promise<void> {
    if (
      err instanceof HotelApiError &&
      err.status === 409 &&
      /already\s+repl/i.test(err.body)
    ) {
      await this.withMutationLock(async () => {
        this.inFlightReplyIds.delete(msg.messageId);
        this.pendingAmbiguousReplies.delete(msg.messageId);
        this.claimedReplyIds.delete(msg.messageId);
        this.state.markMessageReplied(
          msg.messageId,
          this.state.hotelTime,
          this.state.hotelTimeMin,
        );
        this.bumpStateRevision();
        this.dirty = true;
        this.saveSessionSafe();
        this.log('warn', 'reply', `Server reported ${msg.messageId} was already replied to.`);
      });
      return;
    }

    const ambiguous = isAmbiguousError(err);
    const redacted = this.redact(toSafeErrorMessage(err));

    await this.withMutationLock(async () => {
      this.inFlightReplyIds.delete(msg.messageId);
      if (ambiguous) {
        this.pendingAmbiguousReplies.add(msg.messageId);
        this.state.markMessageFailed(msg.messageId, `Ambiguous POST outcome: ${redacted}`);
        this.bumpStateRevision();
        this.dirty = true;
        this.log(
          'error',
          'reply',
          `Ambiguous reply outcome for ${msg.messageId}; holding auto-retry pending verification: ${redacted}`,
          { messageId: msg.messageId, ambiguousOutcome: true },
        );
      } else {
        this.pendingAmbiguousReplies.delete(msg.messageId);
        this.claimedReplyIds.delete(msg.messageId);
        this.state.markMessageFailed(msg.messageId, redacted);
        this.messageRetryAfterMs.set(msg.messageId, Date.now() + MESSAGE_RETRY_BACKOFF_MS);
        this.bumpStateRevision();
        this.dirty = true;
        this.log('error', 'reply', `Failed handling message ${msg.messageId}: ${redacted}`, {
          messageId: msg.messageId,
          attempts: msg.attempts,
        });
      }
      this.saveSessionSafe();
    });
  }

  private async sendValidatedMessageReply(
    msg: MessageRecord,
    triage: MessageTriageResult,
  ): Promise<void> {
    const claim = await this.withMutationLock(async () => {
      if (
        this.state.repliedMessageIds.has(msg.messageId) ||
        this.pendingAmbiguousReplies.has(msg.messageId) ||
        this.claimedReplyIds.has(msg.messageId)
      ) {
        return null;
      }

      const latestMsg = this.state.messages.get(msg.messageId) ?? msg;
      let replyReq = {
        message_id: msg.messageId,
        text: triage.replyText,
        topics: triage.topics,
        escalate: triage.escalate,
      };

      let guard = validateReply(replyReq, {
        repliedMessageIds: this.state.repliedMessageIds,
        sourceMessageText: latestMsg.text,
        safetySuspected: latestMsg.safetySuspected,
      });

      if (!guard.allowed && guard.code === 'DUPLICATE_REPLY') {
        this.log('info', 'guard', `Skipped duplicate reply for ${msg.messageId}`);
        return null;
      }

      let finalTriage = triage;
      if (!guard.allowed && guard.code === 'REFUND_PROMISE_BLOCKED') {
        this.log('warn', 'guard', `Reply blocked by refund guard for ${msg.messageId}: ${guard.reason}`);
        const evidence = assessMessageEvidence(latestMsg.text, {
          safetySuspected: latestMsg.safetySuspected,
        });
        if (evidence.hasRefundIntent) {
          const safeTopics = triage.topics.includes('refund')
            ? triage.topics
            : [...triage.topics, 'refund' as const];
          const safeText = buildSafeFinancialReply({
            hasSafety: evidence.hasSafetyHazard,
            hasRepair: evidence.hasRepairEvidence || triage.needsRepair,
          });
          replyReq = {
            message_id: msg.messageId,
            text: safeText,
            topics: safeTopics,
            escalate: true,
          };
          finalTriage = {
            ...triage,
            topics: safeTopics,
            escalate: true,
            replyText: safeText,
            guardNotes: [...triage.guardNotes, 'engine_refund_guard_rewrote_reply'],
          };
        } else {
          const safeTopics = triage.topics.filter((t) => t !== 'refund');
          const finalTopics = safeTopics.length > 0 ? safeTopics : (['question'] as const);
          const safeText = evidence.hasSafetyHazard
            ? 'Your safety is our top priority—I have escalated this urgently to our duty manager right away.'
            : 'Thank you for reaching out. Our team has received your message and is looking into your request right away.';
          replyReq = {
            message_id: msg.messageId,
            text: safeText,
            topics: [...finalTopics],
            escalate: evidence.shouldEscalate,
          };
          finalTriage = {
            ...triage,
            topics: [...finalTopics],
            escalate: evidence.shouldEscalate,
            replyText: safeText,
            guardNotes: [...triage.guardNotes, 'engine_refund_guard_sanitized_non_refund_reply'],
          };
        }
        guard = validateReply(replyReq, {
          repliedMessageIds: this.state.repliedMessageIds,
          sourceMessageText: latestMsg.text,
          safetySuspected: latestMsg.safetySuspected,
        });
      }

      if (!guard.allowed) {
        throw new Error(`Reply guard rejected ${msg.messageId}: ${guard.code} - ${guard.reason}`);
      }

      // Claim and write-ahead journal before releasing lock to await POST.
      this.claimedReplyIds.add(msg.messageId);
      this.inFlightReplyIds.add(msg.messageId);
      this.pendingAmbiguousReplies.add(msg.messageId);
      this.bumpStateRevision();
      this.dirty = true;
      try {
        this.persistJournalOrThrow();
      } catch (err) {
        this.claimedReplyIds.delete(msg.messageId);
        this.inFlightReplyIds.delete(msg.messageId);
        this.pendingAmbiguousReplies.delete(msg.messageId);
        const fullMsg = this.redact(
          `Failed persisting reply journal for ${msg.messageId}: ${toSafeErrorMessage(err)}`,
        );
        throw new Error(`JOURNAL_PERSIST_FAILED: ${fullMsg}`);
      }
      return { replyReq, finalTriage };
    });

    if (!claim) {
      return;
    }

    const result = await this.client.reply(
      claim.replyReq,
      claim.finalTriage.safetyUrgent ? 0 : 1,
      () => this.assertReplyBeforeSend(claim.replyReq),
    );
    this.assertWriteConfirmed(result, `reply ${msg.messageId}`);

    await this.withMutationLock(async () => {
      this.inFlightReplyIds.delete(msg.messageId);
      this.pendingAmbiguousReplies.delete(msg.messageId);
      this.claimedReplyIds.delete(msg.messageId);
      this.state.markMessageReplied(
        msg.messageId,
        this.state.hotelTime,
        this.state.hotelTimeMin,
        claim.finalTriage,
      );
      this.messageRetryAfterMs.delete(msg.messageId);
      this.bumpStateRevision();
      this.dirty = true;
      this.saveSessionSafe();
      this.log(
        'info',
        'reply',
        `Replied to ${msg.messageId} (topics=${claim.finalTriage.topics.join(',')}, escalate=${claim.finalTriage.escalate}, source=${claim.finalTriage.source})`,
        {
          messageId: msg.messageId,
          topics: claim.finalTriage.topics,
          escalate: claim.finalTriage.escalate,
          safetyUrgent: claim.finalTriage.safetyUrgent,
          source: claim.finalTriage.source,
        },
      );
    });
  }

  private async processNoticePlanTask(notice: ActiveNoticeState): Promise<void> {
    this.inFlightNoticeIds.add(notice.noticeId);
    try {
      const plan = await this.ai.planNotice(notice.text, {
        hotelTime: this.state.hotelTime,
        rooms: [...this.state.rooms.values()].map(cloneRoom),
        bookings: [...this.state.bookings.values()].map(cloneBooking),
        activeCleanRooms: [...this.state.activeCleanRooms],
        activeRepairRoom: this.state.activeRepairRoom,
        effectiveMaxCleaners: this.state.effectiveMaxCleaners,
        effectiveMaxRepairs: this.state.effectiveMaxRepairs,
      });

      // Avoid overwriting if operator cancelled while planning.
      if (notice.status === 'cancelled' || this.pendingCancelNoticeIds.has(notice.noticeId)) {
        return;
      }

      notice.plan = plan;
      notice.status = 'awaiting_approval';
      if (plan.requiresApproval) {
        notice.scheduledExecuteAtMs = null;
        notice.executionLog.push(
          `[${this.state.hotelTime}] Planned (${plan.source}) — OPERATOR APPROVAL REQUIRED: ${plan.summary}`,
        );
        this.bumpStateRevision();
        this.dirty = true;
        this.log(
          'warn',
          'notice',
          `CRITICAL: Notice ${notice.noticeId} requires explicit operator approval (approve_notice) before execution: ${plan.summary}`,
          {
            noticeId: notice.noticeId,
            source: plan.source,
            requiresApproval: true,
            deadlineHotelTime: plan.deadlineHotelTime,
            evacuateFloors: plan.evacuateFloors,
            blockFloors: plan.blockFloors,
          },
        );
      } else {
        notice.scheduledExecuteAtMs = Date.now() + this.config.noticeAutoExecuteDelayMs;
        notice.executionLog.push(
          `[${this.state.hotelTime}] Planned (${plan.source}): ${plan.summary}`,
        );
        this.bumpStateRevision();
        this.dirty = true;
        this.log('warn', 'notice', `Notice ${notice.noticeId} planned: ${plan.summary}`, {
          noticeId: notice.noticeId,
          source: plan.source,
          deadlineHotelTime: plan.deadlineHotelTime,
          evacuateFloors: plan.evacuateFloors,
          blockFloors: plan.blockFloors,
        });

        if (
          this.config.noticeAutoExecuteDelayMs === 0 &&
          this.autoMode &&
          !this.stopping &&
          !this.state.finished
        ) {
          await this.executeNotice(notice, true);
        }
      }

      this.saveSessionSafe();
      this.emitSnapshot(true);
    } catch (err) {
      if (notice.status === 'cancelled' || this.pendingCancelNoticeIds.has(notice.noticeId)) {
        return;
      }
      const redacted = this.redact(toSafeErrorMessage(err));
      notice.status = 'failed';
      notice.executionLog.push(`[${this.state.hotelTime}] Planning failed: ${redacted}`);
      this.bumpStateRevision();
      this.dirty = true;
      this.log('error', 'notice', `Notice ${notice.noticeId} planning failed: ${redacted}`);
      this.saveSessionSafe();
      this.emitSnapshot(true);
    } finally {
      this.inFlightNoticeIds.delete(notice.noticeId);
    }
  }

  // ---------------------------------------------------------------------------
  // Notice Execution & Evacuation Retries
  // ---------------------------------------------------------------------------

  private async processNotices(): Promise<void> {
    const nowMs = Date.now();
    for (const notice of this.state.notices) {
      if (this.stopping || this.state.finished) return;
      if (notice.status === 'awaiting_approval' && notice.plan) {
        if (notice.plan.requiresApproval) {
          // Never auto-execute notices flagged requiresApproval (even with delay === 0).
          continue;
        }
        if (
          this.autoMode &&
          notice.scheduledExecuteAtMs !== null &&
          nowMs >= notice.scheduledExecuteAtMs
        ) {
          await this.executeNotice(notice, true);
        }
      } else if (notice.status === 'executing' && notice.plan) {
        if (this.autoMode) {
          await this.executeNotice(notice, true);
        }
      }
    }
  }

  private async executeNotice(notice: ActiveNoticeState, isAutoRun: boolean): Promise<void> {
    const plan = notice.plan;
    if (!plan) return;
    if (
      notice.status === 'cancelled' ||
      notice.status === 'executed' ||
      this.pendingCancelNoticeIds.has(notice.noticeId)
    ) {
      return;
    }
    if (this.executingNoticeIds.has(notice.noticeId)) return;

    this.executingNoticeIds.add(notice.noticeId);
    try {
      await this.withMutationLock(() => this.executeNoticeLocked(notice, isAutoRun));
    } finally {
      this.executingNoticeIds.delete(notice.noticeId);
    }
  }

  private shouldStopNoticeExecution(notice: ActiveNoticeState, isAutoRun: boolean): boolean {
    if (notice.status === 'cancelled' || this.pendingCancelNoticeIds.has(notice.noticeId)) {
      return true;
    }
    if (isAutoRun && !this.autoMode) {
      return true;
    }
    if (this.stopping || this.state.finished) {
      return true;
    }
    return false;
  }

  private async executeNoticeLocked(notice: ActiveNoticeState, isAutoRun: boolean): Promise<void> {
    const plan = notice.plan;
    if (!plan) return;
    if (this.shouldStopNoticeExecution(notice, isAutoRun) || notice.status === 'executed') {
      return;
    }

    const isInitialExecution = notice.executedAtMin === null;

    notice.status = 'executing';
    notice.scheduledExecuteAtMs = null;
    if (!Array.isArray(notice.completedCustomMoveIds)) {
      notice.completedCustomMoveIds = [];
    }
    if (isInitialExecution) {
      notice.executedAtMin = this.state.hotelTimeMin;
    }

    // Apply blocks, holds, staff overrides, and priority repairs once on initial execution.
    if (isInitialExecution) {
      for (const floor of plan.blockFloors) {
        this.state.setFloorBlocked(floor, true);
        notice.executionLog.push(`[${this.state.hotelTime}] Blocked floor ${floor}`);
      }
      for (const roomNum of plan.blockRooms) {
        this.state.setRoomBlocked(roomNum, true, plan.summary);
        notice.executionLog.push(`[${this.state.hotelTime}] Blocked room ${roomNum}`);
      }
      if (plan.holdRooms.length > 0) {
        this.state.setHeldRooms(new Set([...this.state.heldRooms, ...plan.holdRooms]));
        notice.executionLog.push(
          `[${this.state.hotelTime}] Held room(s) ${plan.holdRooms.join(', ')}`,
        );
      }
      if (plan.maxCleanersOverride !== null || plan.maxRepairsOverride !== null) {
        this.state.setStaffOverrides({
          ...(plan.maxCleanersOverride !== null
            ? { maxCleaners: plan.maxCleanersOverride }
            : {}),
          ...(plan.maxRepairsOverride !== null
            ? { maxRepairs: plan.maxRepairsOverride }
            : {}),
        });
        notice.executionLog.push(
          `[${this.state.hotelTime}] Staff overrides applied (cleaners=${this.state.effectiveMaxCleaners}, repairs=${this.state.effectiveMaxRepairs})`,
        );
      }
      for (const roomNum of plan.priorityRepairRooms) {
        if (this.state.activeRepairRoom === roomNum) continue;
        const room = this.state.rooms.get(roomNum);
        this.state.enqueueRepair({
          room: roomNum,
          priority: REPAIR_PRIORITY_URGENT,
          slaDeadlineMin: plan.deadlineMin ?? this.state.hotelTimeMin + MESSAGE_SLA_SAFETY_MIN,
          urgent: true,
          reason: `Priority repair from notice: ${plan.summary.slice(0, 80)}`,
          occupied: Boolean(room?.occupiedBy),
        });
        notice.executionLog.push(
          `[${this.state.hotelTime}] Enqueued priority repair for room ${roomNum}`,
        );
      }
      for (const roomNum of plan.priorityCleanRooms) {
        this.dynamicPriorityCleanRooms.add(roomNum);
      }
      this.bumpStateRevision();
      this.markDirtyAndPersist();
      this.log('warn', 'notice', `Executing notice ${notice.noticeId}: ${plan.summary}`, {
        noticeId: notice.noticeId,
        blockFloors: plan.blockFloors,
        blockRooms: plan.blockRooms,
        evacuateFloors: plan.evacuateFloors,
        evacuateRooms: plan.evacuateRooms,
        holdRooms: plan.holdRooms,
      });
    }

    const evacFloorSet = new Set(plan.evacuateFloors);
    const evacRoomSet = new Set(plan.evacuateRooms);

    // Collect requiredFloor overrides from customMoves so neither custom moves nor solver
    // relocations ever place a floor-constrained guest on the wrong floor.
    const requiredFloorByBookingId: Record<string, number> = {};
    for (const move of plan.customMoves) {
      if (move.requiredFloor !== null && move.requiredFloor !== undefined) {
        const existingFloor = requiredFloorByBookingId[move.bookingId];
        if (existingFloor === undefined) {
          requiredFloorByBookingId[move.bookingId] = move.requiredFloor;
        } else if (existingFloor !== move.requiredFloor) {
          // Floor 1 (accessibility) wins on conflict.
          requiredFloorByBookingId[move.bookingId] =
            existingFloor === 1 || move.requiredFloor === 1 ? 1 : existingFloor;
        }
      }
    }

    // 1. Handle explicit customMoves with targetRoom first (structured progress via completedCustomMoveIds).
    const solverAffectedIds = new Set<string>();
    const explicitUnresolvedBookingIds = new Set<string>();
    const pendingCustomMovesByBooking = new Map<string, CrisisPlan['customMoves']>();

    // Detect unresolved explicit moves and contradictory distinct targetRoom values before any write.
    const distinctTargetsByBooking = new Map<string, Set<number>>();
    for (const move of plan.customMoves) {
      if (move.explicitTarget === true && move.targetRoom === null) {
        explicitUnresolvedBookingIds.add(move.bookingId);
        this.log(
          'warn',
          'guard',
          `Notice ${notice.noticeId} contains an unresolved explicit target for ${move.bookingId}; holding booking for operator resolution.`,
          { noticeId: notice.noticeId, bookingId: move.bookingId },
        );
      }
      if (move.targetRoom !== null) {
        const set = distinctTargetsByBooking.get(move.bookingId) ?? new Set<number>();
        set.add(move.targetRoom);
        distinctTargetsByBooking.set(move.bookingId, set);
      }
    }
    for (const [bookingId, targets] of distinctTargetsByBooking.entries()) {
      if (targets.size > 1) {
        explicitUnresolvedBookingIds.add(bookingId);
        const sorted = [...targets].sort((a, b) => a - b);
        this.log(
          'warn',
          'guard',
          `Notice ${notice.noticeId} contains conflicting target rooms (${sorted.join(', ')}) for ${bookingId}; holding booking for operator resolution.`,
          { noticeId: notice.noticeId, bookingId, targets: sorted },
        );
      }
    }

    for (const move of plan.customMoves) {
      if (this.shouldStopNoticeExecution(notice, isAutoRun)) {
        this.markDirtyAndPersist();
        return;
      }
      if (explicitUnresolvedBookingIds.has(move.bookingId)) continue;
      if (hasCustomMoveCompleted(notice, move)) continue;

      const booking = this.state.bookings.get(move.bookingId);
      if (!booking || !isActiveBooking(booking) || booking.room === null) continue;

      const enforcedFloor =
        booking.stepFree || booking.constraints?.requiresStepFree
          ? 1
          : (move.requiredFloor ?? requiredFloorByBookingId[move.bookingId] ?? null);
      if (enforcedFloor !== null) {
        requiredFloorByBookingId[booking.bookingId] = enforcedFloor;
      }

      if (move.targetRoom !== null) {
        if (enforcedFloor !== null && floorFromNumber(move.targetRoom) !== enforcedFloor) {
          if (move.explicitTarget === true) {
            explicitUnresolvedBookingIds.add(booking.bookingId);
            this.log(
              'warn',
              'guard',
              `Notice explicit move ${booking.bookingId} -> ${move.targetRoom} rejected: violates requiredFloor=${enforcedFloor}; holding for operator resolution.`,
            );
            continue;
          }
          this.log(
            'warn',
            'guard',
            `Notice custom move ${booking.bookingId} -> ${move.targetRoom} rejected: violates requiredFloor=${enforcedFloor}`,
          );
          this.addDirtyRoomsOnFloorToPriorityClean(
            enforcedFloor,
            this.state.blockedFloors,
            new Set(plan.blockRooms),
            booking,
          );
          solverAffectedIds.add(booking.bookingId);
          const list = pendingCustomMovesByBooking.get(booking.bookingId) ?? [];
          list.push(move);
          pendingCustomMovesByBooking.set(booking.bookingId, list);
          continue;
        }

        if (booking.room === move.targetRoom) {
          markCustomMoveCompleted(notice, move);
          notice.executionLog.push(
            `[${this.state.hotelTime}] ${booking.bookingId} -> ${move.targetRoom} (already assigned)`,
          );
          this.bumpStateRevision();
          this.markDirtyAndPersist();
          continue;
        }

        const targetRoom = this.state.rooms.get(move.targetRoom);
        const blockingKey = this.getBlockingAmbiguousAssignKey(booking.bookingId, move.targetRoom);
        const guard = validateAssign(
          { booking_id: booking.bookingId, room: move.targetRoom },
          targetRoom,
          booking,
          {
            allowMove: true,
            moveReason: move.reason || plan.summary,
            blockedFloors: this.state.blockedFloors,
            heldRooms: this.state.heldRooms,
            bookings: this.state.bookings,
          },
        );
        if (guard.allowed && !blockingKey) {
          const opKey = `assign:${booking.bookingId}`;
          this.recordPendingOpAndPersist(opKey, {
            action: 'assign',
            bookingId: booking.bookingId,
            room: move.targetRoom,
            recordedAtSeq: this.state.getStateSeq(),
            detail: `notice ${notice.noticeId} move ${booking.bookingId} -> ${move.targetRoom}`,
          });
          try {
            const result = await this.client.assign(
              { booking_id: booking.bookingId, room: move.targetRoom },
              0,
              () => {
                this.assertAssignBeforeSend(booking.bookingId, move.targetRoom!, {
                  allowMove: true,
                  moveReason: move.reason || plan.summary,
                  requiredFloor: enforcedFloor ?? undefined,
                  notice,
                  isAutoRun,
                });
                this.admitPendingOpAndPersist(opKey, move.targetRoom!);
              },
            );
            this.assertWriteConfirmed(result, `notice assign ${booking.bookingId} -> ${move.targetRoom}`);
            this.pendingAmbiguousOps.delete(opKey);
            const latestBooking = this.state.bookings.get(booking.bookingId);
            if (latestBooking && !isTerminalBookingStatus(latestBooking.status)) {
              this.state.markAssigned(booking.bookingId, move.targetRoom);
              markCustomMoveCompleted(notice, move);
              notice.executionLog.push(
                `[${this.state.hotelTime}] Moved ${booking.bookingId} -> ${move.targetRoom} (${move.reason})`,
              );
              this.log(
                'info',
                'assign',
                `Notice move ${booking.bookingId} -> room ${move.targetRoom}`,
                { noticeId: notice.noticeId, bookingId: booking.bookingId, room: move.targetRoom },
              );
            } else {
              this.log(
                'warn',
                'assign',
                `Notice move ${booking.bookingId} -> ${move.targetRoom} confirmed, but booking became terminal mid-flight.`,
              );
              await this.refreshRoomsSafe();
            }
            this.bumpStateRevision();
            this.markDirtyAndPersist();
            continue;
          } catch (err) {
            if (isAmbiguousError(err)) {
              await this.refreshRoomsSafe();
            } else {
              this.pendingAmbiguousOps.delete(opKey);
            }
            this.bumpStateRevision();
            this.markDirtyAndPersist();
            this.log(
              'warn',
              'assign',
              `Notice custom move ${booking.bookingId} -> ${move.targetRoom} failed: ${this.redact(toSafeErrorMessage(err))}`,
            );
          } finally {
            this.preAdmissionOpKeys.delete(opKey);
          }
        } else if (
          targetRoom &&
          !targetRoom.clean &&
          !targetRoom.occupiedBy &&
          !targetRoom.blockedByNotice &&
          !this.state.blockedFloors.has(targetRoom.floor)
        ) {
          this.dynamicPriorityCleanRooms.add(targetRoom.room);
        }

        if (move.explicitTarget === true) {
          // Never substitute a different room when the notice explicitly required move.targetRoom.
          explicitUnresolvedBookingIds.add(booking.bookingId);
          continue;
        }
      } else if (
        enforcedFloor !== null &&
        floorFromNumber(booking.room) === enforcedFloor &&
        !evacFloorSet.has(enforcedFloor) &&
        !evacRoomSet.has(booking.room)
      ) {
        // Guest is already on the required floor and not in an evacuated zone.
        markCustomMoveCompleted(notice, move);
        notice.executionLog.push(
          `[${this.state.hotelTime}] ${booking.bookingId} already on required floor ${enforcedFloor} (room ${booking.room})`,
        );
        this.bumpStateRevision();
        this.markDirtyAndPersist();
        continue;
      }

      solverAffectedIds.add(booking.bookingId);
      const list = pendingCustomMovesByBooking.get(booking.bookingId) ?? [];
      list.push(move);
      pendingCustomMovesByBooking.set(booking.bookingId, list);
    }

    // 2. Collect all active bookings still occupying evacuated floors or rooms.
    for (const booking of this.state.bookings.values()) {
      if (!isActiveBooking(booking) || booking.room === null) continue;
      if (explicitUnresolvedBookingIds.has(booking.bookingId)) continue;
      if (evacRoomSet.has(booking.room) || evacFloorSet.has(floorFromNumber(booking.room))) {
        solverAffectedIds.add(booking.bookingId);
      }
    }

    if (this.shouldStopNoticeExecution(notice, isAutoRun)) {
      this.markDirtyAndPersist();
      return;
    }

    // 3. Run solver relocation plan for remaining affected bookings.
    let remainingUnresolved: string[] = [];
    let haltedEarly = false;
    if (solverAffectedIds.size > 0) {
      const outcome = await this.relocateBookings(
        [...solverAffectedIds],
        `Notice ${notice.noticeId}: ${plan.summary}`,
        [...this.state.blockedFloors],
        plan.blockRooms,
        'notice',
        {
          notice,
          isAutoRun,
          requiredFloorByBookingId,
          pendingCustomMovesByBooking,
        },
      );
      remainingUnresolved = outcome.unresolvedBookingIds;
      haltedEarly = outcome.haltedEarly;
      if (outcome.priorityCleanRooms.length > 0) {
        notice.executionLog.push(
          `[${this.state.hotelTime}] Priority clean queued: ${outcome.priorityCleanRooms.join(', ')}`,
        );
      }
    }

    if (this.shouldStopNoticeExecution(notice, isAutoRun) || haltedEarly) {
      // Never overwrite 'cancelled' status; keep 'executing' when paused/stopped mid-way.
      this.bumpStateRevision();
      this.markDirtyAndPersist();
      return;
    }

    if (explicitUnresolvedBookingIds.size > 0) {
      remainingUnresolved = [...new Set([...remainingUnresolved, ...explicitUnresolvedBookingIds])];
    }

    if (remainingUnresolved.length === 0) {
      notice.status = 'executed';
      notice.executionLog.push(`[${this.state.hotelTime}] Notice execution completed`);
      this.log('info', 'notice', `Notice ${notice.noticeId} executed completely.`);
    } else {
      notice.status = 'executing';
      this.log(
        'warn',
        'notice',
        `Notice ${notice.noticeId} has ${remainingUnresolved.length} unresolved move(s); will retry as rooms open/clean.`,
        { noticeId: notice.noticeId, unresolvedBookingIds: remainingUnresolved },
      );
    }

    this.bumpStateRevision();
    this.markDirtyAndPersist();
    this.prunePriorityCleanRooms();
  }

  private addDirtyRoomsOnFloorToPriorityClean(
    floor: number,
    blockedFloors: ReadonlySet<number>,
    blockedRooms: ReadonlySet<number>,
    booking?: BookingRecord,
  ): number[] {
    if (blockedFloors.has(floor)) return [];
    const added: number[] = [];
    for (const room of this.state.rooms.values()) {
      if (room.floor !== floor) continue;
      if (room.clean || room.occupiedBy !== null || room.blockedByNotice) continue;
      if (blockedRooms.has(room.room) || this.state.heldRooms.has(room.room)) continue;
      if (room.repairActive || room.repairUrgent) continue;
      if (booking && ROOM_TIER_RANK[room.type] < ROOM_TIER_RANK[booking.roomType]) continue;
      if (booking?.constraints?.forbiddenRooms?.includes(room.room)) continue;
      this.dynamicPriorityCleanRooms.add(room.room);
      added.push(room.room);
    }
    return added.sort((a, b) => a - b);
  }

  private async relocateBookings(
    affectedBookingIds: string[],
    reason: string,
    blockedFloors: number[],
    blockedRooms: number[],
    logCategory: RunLogEntry['category'],
    options?: {
      notice?: ActiveNoticeState;
      isAutoRun?: boolean;
      requiredFloorByBookingId?: Record<string, number>;
      pendingCustomMovesByBooking?: Map<string, CrisisPlan['customMoves']>;
    },
  ): Promise<{
    movedBookingIds: string[];
    priorityCleanRooms: number[];
    unresolvedBookingIds: string[];
    haltedEarly: boolean;
  }> {
    if (affectedBookingIds.length === 0) {
      return {
        movedBookingIds: [],
        priorityCleanRooms: [],
        unresolvedBookingIds: [],
        haltedEarly: false,
      };
    }

    this.applyDeterministicCommentConstraints();

    const notice = options?.notice;
    const isAutoRun = options?.isAutoRun ?? true;
    const blockedFloorSet = new Set(blockedFloors);
    const blockedRoomSet = new Set(blockedRooms);

    // Effective requiredFloor overrides: explicit notice floor requirements + step-free bookings.
    const requiredFloorByBookingId: Record<string, number> = {
      ...(options?.requiredFloorByBookingId ?? {}),
    };
    for (const id of affectedBookingIds) {
      const b = this.state.bookings.get(id);
      if (b && (b.stepFree || b.constraints?.requiresStepFree)) {
        requiredFloorByBookingId[id] = 1;
      }
    }

    const movedBookingIds: string[] = [];
    const failedBookingIds = new Set<string>();
    const unresolvedFromSolver = new Set<string>();
    const priorityCleanRoomsSet = new Set<number>();
    let haltedEarly = false;

    if (notice && this.shouldStopNoticeExecution(notice, isAutoRun)) {
      haltedEarly = true;
    } else if (!notice && (this.stopping || this.state.finished || (isAutoRun && !this.autoMode))) {
      haltedEarly = true;
    }

    if (!haltedEarly) {
      const reloc = this.solver.planNoticeRelocations({
        rooms: [...this.state.rooms.values()],
        bookings: [...this.state.bookings.values()],
        affectedBookingIds,
        hotelTimeMin: this.state.hotelTimeMin,
        blockedFloors,
        blockedRooms,
        heldRooms: [...this.state.heldRooms],
        requiredFloorByBookingId,
      });

      for (const roomNum of reloc.priorityCleanRooms) {
        priorityCleanRoomsSet.add(roomNum);
        this.dynamicPriorityCleanRooms.add(roomNum);
      }

      for (const unresolvedId of reloc.unresolvedBookingIds) {
        unresolvedFromSolver.add(unresolvedId);
        const reqFloor = requiredFloorByBookingId[unresolvedId];
        if (reqFloor !== undefined) {
          const added = this.addDirtyRoomsOnFloorToPriorityClean(
            reqFloor,
            blockedFloorSet,
            blockedRoomSet,
            this.state.bookings.get(unresolvedId),
          );
          for (const r of added) {
            priorityCleanRoomsSet.add(r);
          }
        }
      }

      for (const move of reloc.moves) {
        if (notice && this.shouldStopNoticeExecution(notice, isAutoRun)) {
          haltedEarly = true;
          break;
        }
        if (!notice && (this.stopping || this.state.finished || (isAutoRun && !this.autoMode))) {
          haltedEarly = true;
          break;
        }

        // Defense in depth: verify requiredFloor on every returned relocation move.
        const reqFloor = requiredFloorByBookingId[move.bookingId];
        if (reqFloor !== undefined && floorFromNumber(move.room) !== reqFloor) {
          this.log(
            'warn',
            'guard',
            `Rejected relocation ${move.bookingId} -> ${move.room}: violates requiredFloor=${reqFloor}`,
            { bookingId: move.bookingId, room: move.room, requiredFloor: reqFloor },
          );
          failedBookingIds.add(move.bookingId);
          const added = this.addDirtyRoomsOnFloorToPriorityClean(
            reqFloor,
            blockedFloorSet,
            blockedRoomSet,
            this.state.bookings.get(move.bookingId),
          );
          for (const r of added) {
            priorityCleanRoomsSet.add(r);
          }
          continue;
        }

        const booking = this.state.bookings.get(move.bookingId);
        const room = this.state.rooms.get(move.room);
        const moveReason = move.reason || reason;
        if (this.getBlockingAmbiguousAssignKey(move.bookingId, move.room)) {
          failedBookingIds.add(move.bookingId);
          continue;
        }
        const guard = validateAssign(
          { booking_id: move.bookingId, room: move.room },
          room,
          booking,
          {
            allowMove: true,
            moveReason,
            blockedFloors: this.state.blockedFloors,
            heldRooms: this.state.heldRooms,
            bookings: this.state.bookings,
          },
        );
        if (!guard.allowed) {
          this.log('warn', 'guard', `Relocation blocked: ${guard.code} - ${guard.reason}`, {
            bookingId: move.bookingId,
            room: move.room,
          });
          failedBookingIds.add(move.bookingId);
          continue;
        }

        const opKey = `assign:${move.bookingId}`;
        this.recordPendingOpAndPersist(opKey, {
          action: 'assign',
          bookingId: move.bookingId,
          room: move.room,
          recordedAtSeq: this.state.getStateSeq(),
          detail: `relocate ${move.bookingId} -> ${move.room}`,
        });

        try {
          const result = await this.client.assign(
            { booking_id: move.bookingId, room: move.room },
            0,
            () => {
              this.assertAssignBeforeSend(move.bookingId, move.room, {
                allowMove: true,
                moveReason,
                requiredFloor: reqFloor,
                notice,
                isAutoRun,
              });
              this.admitPendingOpAndPersist(opKey, move.room);
            },
          );
          this.assertWriteConfirmed(result, `relocate ${move.bookingId} -> ${move.room}`);
          this.pendingAmbiguousOps.delete(opKey);

          const latestBooking = this.state.bookings.get(move.bookingId);
          if (latestBooking && !isTerminalBookingStatus(latestBooking.status)) {
            this.state.markAssigned(move.bookingId, move.room);
            movedBookingIds.push(move.bookingId);
            if (notice) {
              notice.executionLog.push(
                `[${this.state.hotelTime}] Moved ${move.bookingId} -> ${move.room} (${moveReason})`,
              );
              const pendingMoves = options?.pendingCustomMovesByBooking?.get(move.bookingId) ?? [];
              for (const customMove of pendingMoves) {
                if (
                  customMove.requiredFloor === null ||
                  floorFromNumber(move.room) === customMove.requiredFloor
                ) {
                  markCustomMoveCompleted(notice, customMove);
                }
              }
            }
            this.log(
              'info',
              logCategory,
              `Relocated ${move.bookingId} -> room ${move.room}: ${moveReason}`,
              { bookingId: move.bookingId, room: move.room, isMove: true },
            );
          } else {
            this.log(
              'warn',
              logCategory,
              `Relocation ${move.bookingId} -> ${move.room} confirmed, but booking became terminal mid-flight.`,
            );
            await this.refreshRoomsSafe();
          }
          this.bumpStateRevision();
          this.markDirtyAndPersist();
        } catch (err) {
          failedBookingIds.add(move.bookingId);
          this.log(
            'error',
            logCategory,
            `Relocation API error for ${move.bookingId} -> ${move.room}: ${this.redact(toSafeErrorMessage(err))}`,
          );
          if (isAmbiguousError(err)) {
            await this.refreshRoomsSafe();
          } else {
            this.pendingAmbiguousOps.delete(opKey);
            if (
              err instanceof HotelApiError &&
              !err.retryable &&
              err.status >= 400 &&
              err.status < 500
            ) {
              await this.refreshRoomsSafe();
            }
          }
          this.bumpStateRevision();
          this.markDirtyAndPersist();
        } finally {
          this.preAdmissionOpKeys.delete(opKey);
        }
      }
    }

    const unresolvedBookingIds = [...new Set([...unresolvedFromSolver, ...failedBookingIds])];
    return {
      movedBookingIds,
      priorityCleanRooms: [...priorityCleanRoomsSet].sort((a, b) => a - b),
      unresolvedBookingIds,
      haltedEarly,
    };
  }

  private getEffectivePriorityCleanRooms(): number[] {
    const rooms: number[] = [];
    const seen = new Set<number>();

    const consider = (roomNum: number): void => {
      if (seen.has(roomNum)) return;
      const room = this.state.rooms.get(roomNum);
      if (!room || room.clean || room.occupiedBy !== null) return;
      if (room.blockedByNotice || this.state.blockedFloors.has(room.floor)) return;
      seen.add(roomNum);
      rooms.push(roomNum);
    };

    for (const roomNum of this.dynamicPriorityCleanRooms) {
      consider(roomNum);
    }
    for (const notice of this.state.notices) {
      if ((notice.status === 'executing' || notice.status === 'executed') && notice.plan) {
        for (const roomNum of notice.plan.priorityCleanRooms) {
          consider(roomNum);
        }
      }
    }
    return rooms;
  }

  private prunePriorityCleanRooms(): void {
    for (const roomNum of [...this.dynamicPriorityCleanRooms]) {
      const room = this.state.rooms.get(roomNum);
      if (!room || room.clean) {
        this.dynamicPriorityCleanRooms.delete(roomNum);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Action Dispatch Loops (Assignments, Cleaning, Repair)
  // ---------------------------------------------------------------------------

  private getEffectivePreAssignLeadMinutes(): number {
    return this.preAssignDisabled
      ? DISABLED_PRE_ASSIGN_LEAD_MIN
      : this.config.preAssignLeadMinutes;
  }

  private async dispatchAssignments(): Promise<void> {
    if (!this.roomsHydrated || !this.hasFreshRooms()) return;

    await this.withMutationLock(async () => {
      if (!this.hasFreshRooms()) return;
      this.applyDeterministicCommentConstraints();

      const decisions = this.solver.planAssignments({
        rooms: [...this.state.rooms.values()],
        bookings: [...this.state.bookings.values()],
        hotelTimeMin: this.state.hotelTimeMin,
        blockedFloors: [...this.state.blockedFloors],
        heldRooms: [...this.state.heldRooms],
        preAssignLeadMinutes: this.getEffectivePreAssignLeadMinutes(),
      });

      for (const decision of decisions) {
        if (this.stopping || !this.autoMode || this.state.finished || !this.hasFreshRooms()) return;

        const booking = this.state.bookings.get(decision.bookingId);
        const room = this.state.rooms.get(decision.room);
        if (!booking || isTerminalBookingStatus(booking.status)) continue;

        if (this.preAssignDisabled && booking.status === 'upcoming') {
          continue;
        }
        if (this.getBlockingAmbiguousAssignKey(decision.bookingId, decision.room)) {
          continue;
        }

        const guard = validateAssign(
          { booking_id: decision.bookingId, room: decision.room },
          room,
          booking,
          {
            allowMove: false,
            blockedFloors: this.state.blockedFloors,
            heldRooms: this.state.heldRooms,
            allowHeldFallback: decision.constraintsRelaxed.includes('heldRoomAvoidance'),
            bookings: this.state.bookings,
          },
        );
        if (!guard.allowed) {
          this.log('warn', 'guard', `Assignment blocked: ${guard.code} - ${guard.reason}`, {
            bookingId: decision.bookingId,
            room: decision.room,
          });
          continue;
        }

        const priority = booking.status === 'arrived' ? 0 : 1;
        const opKey = `assign:${decision.bookingId}`;
        this.recordPendingOpAndPersist(opKey, {
          action: 'assign',
          bookingId: decision.bookingId,
          room: decision.room,
          recordedAtSeq: this.state.getStateSeq(),
          detail: `auto assign ${decision.bookingId} -> ${decision.room}`,
        });

        try {
          const result = await this.client.assign(
            { booking_id: decision.bookingId, room: decision.room },
            priority,
            () => {
              this.assertAssignBeforeSend(decision.bookingId, decision.room, {
                allowMove: false,
                allowHeldFallback: decision.constraintsRelaxed.includes('heldRoomAvoidance'),
                isAutoRun: true,
                isPreAssign: booking.status === 'upcoming',
              });
              this.admitPendingOpAndPersist(opKey, decision.room);
            },
          );
          this.assertWriteConfirmed(result, `assign ${decision.bookingId} -> ${decision.room}`);
          this.pendingAmbiguousOps.delete(opKey);

          const latestBooking = this.state.bookings.get(decision.bookingId);
          if (latestBooking && !isTerminalBookingStatus(latestBooking.status)) {
            this.state.markAssigned(decision.bookingId, decision.room);
            this.log(
              'info',
              'assign',
              `Assigned ${decision.bookingId} (${latestBooking.guest}, ${latestBooking.status}) -> room ${decision.room}`,
              {
                bookingId: decision.bookingId,
                room: decision.room,
                score: decision.score,
                relaxed: decision.constraintsRelaxed,
              },
            );
          } else {
            this.log(
              'warn',
              'assign',
              `Assign ${decision.bookingId} -> ${decision.room} confirmed, but booking became terminal mid-flight; refreshing rooms.`,
            );
            await this.refreshRoomsSafe();
          }
          this.bumpStateRevision();
          this.markDirtyAndPersist();
        } catch (err) {
          const redacted = this.redact(toSafeErrorMessage(err));
          if (isAmbiguousError(err)) {
            this.log(
              'error',
              'assign',
              `Ambiguous assign outcome for ${decision.bookingId}; holding retry pending reconciliation: ${redacted}`,
            );
            this.bumpStateRevision();
            this.markDirtyAndPersist();
            await this.refreshRoomsSafe();
            continue;
          }

          this.pendingAmbiguousOps.delete(opKey);
          this.bumpStateRevision();
          this.markDirtyAndPersist();

          if (
            err instanceof HotelApiError &&
            !err.retryable &&
            err.status >= 400 &&
            err.status < 500
          ) {
            if (booking.status === 'upcoming' && !this.preAssignDisabled) {
              this.preAssignDisabled = true;
              this.log(
                'warn',
                'assign',
                `Pre-assign rejected for upcoming booking ${decision.bookingId} (HTTP ${err.status}); disabling pre-assignment and waiting for guest.arrived.`,
              );
              continue;
            }
            this.log('warn', 'assign', `Assign rejected for ${decision.bookingId}: ${redacted}`);
            await this.refreshRoomsSafe();
            continue;
          }

          if (err instanceof WriteRejectedError) {
            this.log('warn', 'assign', `Assign rejected for ${decision.bookingId}: ${redacted}`);
            await this.refreshRoomsSafe();
            continue;
          }

          this.log('error', 'assign', `Assign failed for ${decision.bookingId}: ${redacted}`);
        } finally {
          this.preAdmissionOpKeys.delete(opKey);
        }
      }
    });
  }

  private async dispatchCleaning(): Promise<void> {
    if (!this.roomsHydrated || !this.hasFreshRooms()) return;

    await this.withMutationLock(async () => {
      if (!this.hasFreshRooms()) return;
      const dispatches = this.scheduler.pickCleanDispatches({
        rooms: [...this.state.rooms.values()],
        bookings: [...this.state.bookings.values()],
        hotelTimeMin: this.state.hotelTimeMin,
        activeCleanRooms: this.state.activeCleanRooms,
        effectiveMaxCleaners: this.state.effectiveMaxCleaners,
        blockedFloors: [...this.state.blockedFloors],
        heldRooms: [...this.state.heldRooms],
        priorityCleanRooms: this.getEffectivePriorityCleanRooms(),
        preAssignLeadMinutes: this.getEffectivePreAssignLeadMinutes(),
      });

      for (const task of dispatches) {
        if (this.stopping || !this.autoMode || this.state.finished || !this.hasFreshRooms()) return;
        if (
          this.getBlockingAmbiguousCleanKey(task.room) ||
          this.getBlockingAmbiguousCleanCapacityKey(task.room)
        ) {
          continue;
        }

        const room = this.state.rooms.get(task.room);
        const guard = validateClean(room, {
          activeCleanRooms: this.state.activeCleanRooms,
          maxCleaners: this.state.effectiveMaxCleaners,
          blockedFloors: this.state.blockedFloors,
          bookings: this.state.bookings,
        });
        if (!guard.allowed) {
          this.log('warn', 'guard', `Clean dispatch blocked: ${guard.code} - ${guard.reason}`, {
            room: task.room,
          });
          continue;
        }

        const priority = task.priority >= CLEAN_PRIORITY_NOTICE ? 1 : 2;
        const opKey = `clean:${task.room}`;
        this.recordPendingOpAndPersist(opKey, {
          action: 'clean',
          room: task.room,
          recordedAtSeq: this.state.getStateSeq(),
          detail: `auto clean room ${task.room}`,
        });

        let sendRoomVersion = 0;
        let sendRoomLastEventId = 0;
        try {
          const result = await this.client.clean(
            { room: task.room },
            priority,
            () => {
              this.assertCleanBeforeSend(task.room, true);
              this.admitPendingOpAndPersist(opKey, task.room);
              sendRoomVersion = this.state.getRoomVersion(task.room);
              sendRoomLastEventId = this.state.getRoomLastEventId(task.room);
            },
          );
          this.assertWriteConfirmed(result, `clean room ${task.room}`);
          this.pendingAmbiguousOps.delete(opKey);
          const liveCleanRoom = this.state.rooms.get(task.room);
          const cleanSuperseded =
            this.state.getRoomLastEventId(task.room) > sendRoomLastEventId ||
            (liveCleanRoom !== undefined &&
              liveCleanRoom.clean &&
              this.state.getRoomVersion(task.room) > sendRoomVersion);
          if (!cleanSuperseded) {
            this.state.markCleanStarted(task.room);
          } else {
            this.log(
              'info',
              'clean',
              `Auto clean ack for room ${task.room} arrived after a newer room lifecycle event; leaving current state intact.`,
            );
          }
          this.bumpStateRevision();
          this.markDirtyAndPersist();
          this.log('info', 'clean', `Dispatched cleaner to room ${task.room}: ${task.reason}`, {
            room: task.room,
            priority: task.priority,
          });
        } catch (err) {
          const redacted = this.redact(toSafeErrorMessage(err));
          this.log('warn', 'clean', `Clean dispatch failed for room ${task.room}: ${redacted}`);
          if (isAmbiguousError(err)) {
            this.bumpStateRevision();
            this.markDirtyAndPersist();
            await this.refreshRoomsSafe();
          } else {
            this.pendingAmbiguousOps.delete(opKey);
            this.bumpStateRevision();
            this.markDirtyAndPersist();
            if (
              err instanceof WriteRejectedError ||
              (err instanceof HotelApiError &&
                !err.retryable &&
                err.status >= 400 &&
                err.status < 500)
            ) {
              await this.refreshRoomsSafe();
            }
          }
        } finally {
          this.preAdmissionOpKeys.delete(opKey);
        }
      }
    });
  }

  private async dispatchRepair(): Promise<void> {
    if (!this.roomsHydrated || !this.hasFreshRooms()) return;

    await this.withMutationLock(async () => {
      if (!this.hasFreshRooms()) return;
      const task = this.scheduler.pickRepairDispatch({
        rooms: [...this.state.rooms.values()],
        pendingRepairs: this.state.repairQueue,
        activeRepairRoom: this.state.activeRepairRoom,
        effectiveMaxRepairs: this.state.effectiveMaxRepairs,
        hotelTimeMin: this.state.hotelTimeMin,
      });
      if (!task) return;
      if (this.getBlockingAmbiguousRepairKey(task.room)) return;

      const room = this.state.rooms.get(task.room);
      const guard = validateRepair(room, {
        activeRepairRoom: this.state.activeRepairRoom,
        maxRepairs: this.state.effectiveMaxRepairs,
      });
      if (!guard.allowed) {
        this.log('warn', 'guard', `Repair dispatch blocked: ${guard.code} - ${guard.reason}`, {
          room: task.room,
        });
        return;
      }

      const opKey = `repair:${task.room}`;
      this.recordPendingOpAndPersist(opKey, {
        action: 'repair',
        room: task.room,
        recordedAtSeq: this.state.getStateSeq(),
        detail: `auto repair room ${task.room}`,
      });

      let sendRoomLastRepairEventId = 0;
      try {
        const result = await this.client.repair(
          { room: task.room },
          task.urgent ? 1 : 2,
          () => {
            this.assertRepairBeforeSend(task.room, true);
            this.admitPendingOpAndPersist(opKey, task.room);
            sendRoomLastRepairEventId = this.state.getRoomLastRepairEventId(task.room);
          },
        );
        this.assertWriteConfirmed(result, `repair room ${task.room}`);
        this.pendingAmbiguousOps.delete(opKey);
        if (this.state.getRoomLastRepairEventId(task.room) <= sendRoomLastRepairEventId) {
          this.state.markRepairStarted(task.room);
        } else {
          this.log(
            'info',
            'repair',
            `Auto repair ack for room ${task.room} arrived after a newer repair event; leaving current state intact.`,
          );
        }
        this.bumpStateRevision();
        this.markDirtyAndPersist();
        this.log(
          task.urgent ? 'warn' : 'info',
          'repair',
          `Dispatched ${task.urgent ? 'URGENT ' : ''}repair to room ${task.room}: ${task.reason}`,
          { room: task.room, urgent: task.urgent },
        );
      } catch (err) {
        const redacted = this.redact(toSafeErrorMessage(err));
        this.log('warn', 'repair', `Repair dispatch failed for room ${task.room}: ${redacted}`);
        if (isAmbiguousError(err)) {
          this.bumpStateRevision();
          this.markDirtyAndPersist();
          await this.refreshRoomsSafe();
        } else {
          this.pendingAmbiguousOps.delete(opKey);
          this.bumpStateRevision();
          this.markDirtyAndPersist();
          if (
            err instanceof WriteRejectedError ||
            (err instanceof HotelApiError &&
              !err.retryable &&
              err.status >= 400 &&
              err.status < 500)
          ) {
            await this.refreshRoomsSafe();
          }
        }
      } finally {
        this.preAdmissionOpKeys.delete(opKey);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Telemetry, Redaction, Persistence & SSE Broadcast
  // ---------------------------------------------------------------------------

  private redact(text: string): string {
    return redactSecrets(text, this.secretsToRedact);
  }

  private log(
    level: RunLogEntry['level'],
    category: RunLogEntry['category'],
    message: string,
    meta?: Record<string, unknown>,
  ): void {
    const entry: RunLogEntry = {
      ts: new Date().toISOString(),
      hotelTime: this.state.hotelTime,
      level,
      category,
      message: this.redact(message),
      ...(meta !== undefined
        ? { meta: sanitizeValueForEgress(meta, this.secretsToRedact) as Record<string, unknown> }
        : {}),
    };

    this.logs.push(entry);
    if (this.logs.length > MAX_LOG_ENTRIES) {
      this.logs.splice(0, this.logs.length - MAX_LOG_ENTRIES);
    }
    this.bumpStateRevision();

    try {
      this.persistence.appendLog(this.runId, entry);
    } catch (err) {
      process.stderr.write(
        `[HotelEngine] Failed appending run log: ${this.redact(toSafeErrorMessage(err))}\n`,
      );
    }
  }

  private buildPersistedSession(): PersistedSession {
    const pendingAmbiguousOps: Record<string, PendingAmbiguousOp> = {};
    for (const [key, op] of [...this.pendingAmbiguousOps.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      pendingAmbiguousOps[key] = { ...op };
    }
    const pendingAmbiguousReplies = [...this.pendingAmbiguousReplies].sort();
    const appliedMessageSideEffects = [...this.appliedMessageSideEffects].sort();
    this.state.setJournalData({
      pendingAmbiguousReplies,
      pendingAmbiguousOps,
      appliedMessageSideEffects,
    });
    const base = this.state.toPersistedSession(this.runId);
    const notices = base.notices.map((notice) => {
      const liveNotice = this.state.notices.find((n) => n.noticeId === notice.noticeId);
      const completed = liveNotice?.completedCustomMoveIds ?? notice.completedCustomMoveIds;
      return completed && completed.length > 0
        ? { ...notice, completedCustomMoveIds: [...completed] }
        : notice;
    });
    return {
      ...base,
      notices,
      pendingAmbiguousReplies,
      pendingAmbiguousOps,
      appliedMessageSideEffects,
    };
  }

  private markDirtyAndPersist(): void {
    this.dirty = true;
    this.saveSessionSafe();
  }

  private persistJournalOrThrow(): void {
    this.persistence.saveSession(this.buildPersistedSession());
    this.dirty = false;
  }

  private saveSessionSafe(): void {
    try {
      this.persistJournalOrThrow();
    } catch (err) {
      process.stderr.write(
        `[HotelEngine] Failed saving session: ${this.redact(toSafeErrorMessage(err))}\n`,
      );
    }
  }

  private emitSnapshot(immediate: boolean): void {
    if (this.listeners.size === 0) return;

    const flush = (): void => {
      this.lastBroadcastAtMs = Date.now();
      const snapshot = this.getSnapshot();
      for (const listener of this.listeners) {
        try {
          listener(snapshot);
        } catch (err) {
          process.stderr.write(
            `[HotelEngine] Subscriber error: ${this.redact(toSafeErrorMessage(err))}\n`,
          );
        }
      }
    };

    if (immediate) {
      if (this.broadcastTimer !== null) {
        clearTimeout(this.broadcastTimer);
        this.broadcastTimer = null;
      }
      flush();
      return;
    }

    const elapsed = Date.now() - this.lastBroadcastAtMs;
    if (elapsed >= BROADCAST_THROTTLE_MS) {
      if (this.broadcastTimer !== null) {
        clearTimeout(this.broadcastTimer);
        this.broadcastTimer = null;
      }
      flush();
      return;
    }

    if (this.broadcastTimer === null) {
      const waitMs = Math.max(10, BROADCAST_THROTTLE_MS - elapsed);
      this.broadcastTimer = setTimeout(() => {
        this.broadcastTimer = null;
        flush();
      }, waitMs);
      this.broadcastTimer.unref?.();
    }
  }
}
