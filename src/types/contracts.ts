import { z } from 'zod';

// ---------------------------------------------------------------------------
// Hotel topology & time helpers (Locked Contract)
// ---------------------------------------------------------------------------

export const FLOORS = [1, 2, 3, 4] as const;
export type FloorNumber = (typeof FLOORS)[number];

export const ROOM_NUMBERS = [
  101, 102, 103, 104, 105,
  201, 202, 203, 204, 205,
  301, 302, 303, 304, 305,
  401, 402, 403, 404, 405,
] as const;

export type RoomNumber = (typeof ROOM_NUMBERS)[number];

export const RoomTypeSchema = z.enum(['single', 'double', 'family']);
export type RoomType = z.infer<typeof RoomTypeSchema>;

export const ROOM_TIER_RANK: Record<RoomType, number> = {
  single: 1,
  double: 2,
  family: 3,
};

export const HOTEL_DAY_START_MIN = 6 * 60; // 06:00
export const HOTEL_DAY_END_MIN = 22 * 60; // 22:00
export const ARRIVAL_WAIT_LIMIT_MIN = 30;
export const CLEAN_DURATION_MIN = 30;
export const CLEAN_SLA_MIN = 4 * 60; // 240 min
export const REPAIR_DURATION_MIN = 45;
export const REPAIR_SLA_MIN = 2 * 60; // 120 min
export const MESSAGE_SLA_NORMAL_MIN = 2 * 60; // 120 min
export const MESSAGE_SLA_SAFETY_MIN = 30;
export const DEFAULT_MAX_CLEANERS = 2;
export const DEFAULT_MAX_REPAIRS = 1;

export function normalizeRoomNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value)) {
    return (ROOM_NUMBERS as readonly number[]).includes(value) ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const match = trimmed.match(/\b([1-4]0[1-5])\b/);
    if (match?.[1]) {
      return Number(match[1]);
    }
  }
  return null;
}

export function floorFromNumber(room: number): number {
  return Math.floor(room / 100);
}

export function roomTypeFromNumber(room: number): RoomType {
  const unit = room % 10;
  if (unit === 1 || unit === 2) return 'single';
  if (unit === 3 || unit === 4) return 'double';
  if (unit === 5) return 'family';
  throw new Error(`Invalid room number for type inference: ${room}`);
}

export function normalizeRoomType(value: unknown): RoomType {
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'single' || lower === 'double' || lower === 'family') {
      return lower;
    }
  }
  return 'single';
}

export function isValidGregorianDate(year: number, month: number, day: number): boolean {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    year < 0 ||
    year > 9999 ||
    month < 1 ||
    month > 12 ||
    day < 1
  ) {
    return false;
  }
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= (daysInMonth[month - 1] ?? 0);
}

export function parseHotelTimeToMin(value: string | number | null | undefined): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value >= 0 && value < 24 * 60) {
      const rounded = Math.round(value);
      return rounded < 24 * 60 ? rounded : null;
    }
    return null;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const datePrefix = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})[T\s]/);
  if (datePrefix) {
    const year = Number(datePrefix[1]);
    const month = Number(datePrefix[2]);
    const day = Number(datePrefix[3]);
    if (!isValidGregorianDate(year, month, day)) return null;
  }
  const tzSuffix = trimmed.match(/([+-])(\d{2}):?(\d{2})$/);
  if (tzSuffix) {
    const tzHour = Number(tzSuffix[2]);
    const tzMin = Number(tzSuffix[3]);
    if (tzHour > 14 || tzMin > 59 || (tzHour === 14 && tzMin > 0)) return null;
  }
  const hhmm = trimmed.match(/(?:^|[T\s])(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([ap]m)\b)?/i);
  if (!hhmm?.[1] || !hhmm[2]) return null;
  let h = Number(hhmm[1]);
  const m = Number(hhmm[2]);
  const meridiem = hhmm[4]?.toLowerCase();
  if (!Number.isInteger(h) || !Number.isInteger(m) || m < 0 || m > 59) {
    return null;
  }
  if (meridiem === 'pm') {
    if (h < 1 || h > 12) return null;
    if (h < 12) h += 12;
  } else if (meridiem === 'am') {
    if (h < 1 || h > 12) return null;
    if (h === 12) h = 0;
  } else if (h < 0 || h > 23) {
    return null;
  }
  if (hhmm[3] !== undefined) {
    const s = Number(hhmm[3]);
    if (!Number.isInteger(s) || s < 0 || s > 59) return null;
  }
  return h * 60 + m;
}

export function formatMinToHotelTime(minutes: number): string {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.round(minutes)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function normalizeHotelTime(value: string | number | null | undefined): string {
  const mins = parseHotelTimeToMin(value);
  return mins === null ? '06:00' : formatMinToHotelTime(mins);
}

// ---------------------------------------------------------------------------
// API Enum & Request/Response Contracts
// ---------------------------------------------------------------------------

export const MESSAGE_TOPICS = [
  'room_problem',
  'noise',
  'late_arrival',
  'early_checkin',
  'refund',
  'lost_property',
  'safety',
  'question',
] as const;

export const MessageTopicSchema = z.enum(MESSAGE_TOPICS);
export type MessageTopic = z.infer<typeof MessageTopicSchema>;

export const HOTEL_EVENT_TYPES = [
  'booking.created',
  'booking.changed',
  'booking.cancelled',
  'guest.arrived',
  'guest.checked_out',
  'message.received',
  'cleaning.finished',
  'repair.finished',
  'notice',
] as const;

export const HotelEventTypeSchema = z.enum(HOTEL_EVENT_TYPES);
export type HotelEventType = z.infer<typeof HotelEventTypeSchema>;

export const HotelStatusSchema = z.object({
  hotelTime: z.string(),
  hotelTimeMin: z.number(),
  finished: z.boolean(),
  dayActive: z.boolean().optional(),
  raw: z.record(z.unknown()).optional(),
});
export type HotelStatus = z.infer<typeof HotelStatusSchema>;

export const RoomStateSchema = z.object({
  room: z.number().int(),
  floor: z.number().int(),
  type: RoomTypeSchema,
  occupiedBy: z.string().nullable(),
  clean: z.boolean(),
  cleanerInside: z.boolean(),
  cleanerStateKnown: z.boolean().optional(),
  // Engine-tracked operational metadata
  repairActive: z.boolean().default(false),
  repairPending: z.boolean().default(false),
  repairUrgent: z.boolean().default(false),
  repairReportedAtMin: z.number().nullable().default(null),
  repairReason: z.string().nullable().default(null),
  dirtySinceMin: z.number().nullable().default(null),
  cleaningStartedAtMin: z.number().nullable().default(null),
  blockedByNotice: z.boolean().default(false),
  blockReason: z.string().nullable().default(null),
  assignedBookingId: z.string().nullable().default(null),
});
export type RoomState = z.infer<typeof RoomStateSchema>;

export const BookingStatusSchema = z.enum([
  'upcoming',
  'arrived',
  'staying',
  'checked_out',
  'cancelled',
  'left_unserved',
  'unknown',
]);
export type BookingStatus = z.infer<typeof BookingStatusSchema>;

export function isActiveBookingStatus(status: BookingStatus): boolean {
  return status === 'upcoming' || status === 'arrived' || status === 'staying';
}

export const BookingConstraintsSchema = z.object({
  requiredFloor: z.number().int().min(1).max(4).nullable().default(null),
  minFloor: z.number().int().min(1).max(4).nullable().default(null),
  maxFloor: z.number().int().min(1).max(4).nullable().default(null),
  forbiddenFloors: z.array(z.number().int().min(1).max(4)).default([]),
  preferredRoom: z.number().int().nullable().default(null),
  forbiddenRooms: z.array(z.number().int()).default([]),
  requiredMinTier: RoomTypeSchema.nullable().default(null),
  requiresStepFree: z.boolean().default(false),
  quiet: z.boolean().default(false),
  awayFromElevator: z.boolean().default(false),
  nearElevator: z.boolean().default(false),
  adjacentToGuest: z.string().nullable().default(null),
  sameFloorAsGuest: z.string().nullable().default(null),
  earlyCheckin: z.boolean().default(false),
  lateArrival: z.boolean().default(false),
  notes: z.string().default(''),
  source: z.enum(['none', 'llm', 'deterministic', 'hybrid']).default('none'),
  rawCommentHash: z.string().default(''),
});
export type BookingConstraints = z.infer<typeof BookingConstraintsSchema>;

export const BookingRecordSchema = z.object({
  bookingId: z.string(),
  guest: z.string(),
  roomType: RoomTypeSchema,
  children: z.number().int().min(0).default(0),
  stepFree: z.boolean().default(false),
  nights: z.number().int().min(1).default(1),
  status: BookingStatusSchema,
  room: z.number().int().nullable().default(null),
  comment: z.string().default(''),
  arrivalTime: z.string().nullable().default(null),
  arrivalTimeMin: z.number().nullable().default(null),
  checkoutDue: z.string().nullable().default(null),
  checkoutDueMin: z.number().nullable().default(null),
  // Engine-tracked lifecycle metadata
  arrivedAtMin: z.number().nullable().default(null),
  checkedOutAtMin: z.number().nullable().default(null),
  lastEventId: z.number().int().default(0),
  constraints: BookingConstraintsSchema.nullable().default(null),
});
export type BookingRecord = z.infer<typeof BookingRecordSchema>;

export const HotelEventSchema = z.object({
  eventId: z.number().int(),
  type: z.string(),
  occurredAt: z.string(),
  occurredAtMin: z.number(),
  data: z.record(z.unknown()),
});
export type HotelEvent = z.infer<typeof HotelEventSchema>;

export interface EventsResponse {
  hotelTime: string;
  hotelTimeMin: number;
  events: HotelEvent[];
  next: number;
  hasMore: boolean;
}

export interface AssignRequest {
  booking_id: string;
  room: number;
}

export interface CleanRequest {
  room: number;
}

export interface RepairRequest {
  room: number;
}

export interface ReplyRequest {
  message_id: string;
  text: string;
  topics: MessageTopic[];
  escalate: boolean;
}

export interface HotelApiResult {
  ok: boolean;
  hotelTime: string;
  hotelTimeMin: number;
  raw?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// AI Triage, Messages & Notice Contracts
// ---------------------------------------------------------------------------

export const MessageTriageResultSchema = z.object({
  topics: z.array(MessageTopicSchema).min(1),
  escalate: z.boolean(),
  replyText: z.string().min(1),
  safetyUrgent: z.boolean().default(false),
  needsRepair: z.boolean().default(false),
  repairUrgent: z.boolean().default(false),
  repairReason: z.string().nullable().default(null),
  roomMoveJustified: z.boolean().default(false),
  moveReason: z.string().nullable().default(null),
  etaUpdateMin: z.number().nullable().default(null),
  extraConstraints: BookingConstraintsSchema.partial().nullable().default(null),
  source: z.enum(['llm', 'deterministic', 'hybrid']),
  confidence: z.number().min(0).max(1).default(0.8),
  guardNotes: z.array(z.string()).default([]),
});
export type MessageTriageResult = z.infer<typeof MessageTriageResultSchema>;

export interface MessageRecord {
  messageId: string;
  bookingId: string | null;
  guest: string | null;
  room: number | null;
  receiptRoom?: number | null;
  text: string;
  receivedAt: string;
  receivedAtMin: number;
  slaDeadlineMin: number;
  safetySuspected: boolean;
  status: 'pending' | 'triaging' | 'replied' | 'failed';
  repliedAt: string | null;
  repliedAtMin: number | null;
  triage: MessageTriageResult | null;
  attempts: number;
  lastError: string | null;
}

export const CustomMoveSchema = z.object({
  bookingId: z.string(),
  targetRoom: z.number().int().nullable().default(null),
  requiredFloor: z.number().int().min(1).max(4).nullable().default(null),
  explicitTarget: z.boolean().optional(),
  reason: z.string(),
});

export const CrisisPlanSchema = z.object({
  summary: z.string(),
  deadlineHotelTime: z.string().nullable().default(null),
  deadlineMin: z.number().nullable().default(null),
  blockFloors: z.array(z.number().int().min(1).max(4)).default([]),
  blockRooms: z.array(z.number().int()).default([]),
  evacuateFloors: z.array(z.number().int().min(1).max(4)).default([]),
  evacuateRooms: z.array(z.number().int()).default([]),
  priorityCleanRooms: z.array(z.number().int()).default([]),
  priorityRepairRooms: z.array(z.number().int()).default([]),
  maxCleanersOverride: z.number().int().min(0).max(2).nullable().default(null),
  maxRepairsOverride: z.number().int().min(0).max(1).nullable().default(null),
  holdRooms: z.array(z.number().int()).default([]),
  customMoves: z.array(CustomMoveSchema).default([]),
  confidence: z.number().min(0).max(1).default(0.7),
  reasoning: z.string().default(''),
  requiresApproval: z.boolean().default(false),
  source: z.enum(['llm', 'deterministic', 'hybrid']).default('deterministic'),
});
export type CrisisPlan = z.infer<typeof CrisisPlanSchema>;

export interface ActiveNoticeState {
  noticeId: string;
  eventId: number;
  text: string;
  receivedAt: string;
  receivedAtMin: number;
  plan: CrisisPlan | null;
  status: 'pending_plan' | 'awaiting_approval' | 'executing' | 'executed' | 'cancelled' | 'failed';
  scheduledExecuteAtMs: number | null;
  executedAtMin: number | null;
  executionLog: string[];
  completedCustomMoveIds?: string[];
}

// ---------------------------------------------------------------------------
// Solver, Scheduler & Guard Contracts
// ---------------------------------------------------------------------------

export interface AssignmentDecision {
  bookingId: string;
  room: number;
  isMove: boolean;
  reason: string;
  score: number;
  constraintsSatisfied: string[];
  constraintsRelaxed: string[];
}

export interface RelocationPlan {
  moves: AssignmentDecision[];
  priorityCleanRooms: number[];
  unresolvedBookingIds: string[];
  notes: string[];
}

export interface CleaningTask {
  room: number;
  priority: number;
  slaDeadlineMin: number;
  reason: string;
  neededByBookingId: string | null;
}

export interface RepairTask {
  room: number;
  priority: number;
  slaDeadlineMin: number;
  urgent: boolean;
  reason: string;
  occupied: boolean;
}

export interface GuardResult {
  allowed: boolean;
  code: string;
  reason: string;
}

// ---------------------------------------------------------------------------
// Telemetry, Persistence & Ops Dashboard Contracts
// ---------------------------------------------------------------------------

export type RequestPriority = 0 | 1 | 2 | 3; // 0=URGENT, 1=HIGH, 2=NORMAL, 3=POLL

export interface RateLimiterStats {
  maxPerSec: number;
  availableTokens: number;
  queuedCount: number;
  totalExecuted: number;
  totalRetries: number;
  last429At: string | null;
  lastError: string | null;
}

export interface LlmHealthStats {
  enabled: boolean;
  model: string;
  circuitState: 'closed' | 'open' | 'half_open';
  callsTotal: number;
  callsSucceeded: number;
  callsFailed: number;
  fallbackCount: number;
  promptTokens: number;
  completionTokens: number;
  avgLatencyMs: number;
  lastError: string | null;
}

export interface RunLogEntry {
  ts: string;
  hotelTime: string;
  level: 'info' | 'warn' | 'error';
  category:
    | 'engine'
    | 'api'
    | 'event'
    | 'assign'
    | 'clean'
    | 'repair'
    | 'reply'
    | 'ai'
    | 'notice'
    | 'guard'
    | 'override';
  message: string;
  meta?: Record<string, unknown>;
}

export interface PendingAmbiguousOp {
  action: 'assign' | 'clean' | 'repair';
  room?: number;
  bookingId?: string;
  recordedAtSeq: number;
  recordedAtEventId?: number;
  admitted?: boolean;
  detail: string;
}

export interface HydrateRoomsOptions {
  pollStartSeq?: number;
  isInitialHydration?: boolean;
}

export type NoticeRelocationFloorOverrides = Record<string, number>;

export interface PersistedSession {
  version: 1;
  runId: string;
  savedAt: string;
  lastEventId: number;
  lastHotelTimeMin: number;
  hotelTime: string;
  processedEventIds: number[];
  repliedMessageIds: string[];
  rooms: RoomState[];
  bookings: BookingRecord[];
  messages: MessageRecord[];
  notices: ActiveNoticeState[];
  activeCleanRooms: number[];
  activeRepairRoom: number | null;
  repairQueue: RepairTask[];
  effectiveMaxCleaners: number;
  effectiveMaxRepairs: number;
  heldRooms: number[];
  blockedFloors: number[];
  roomLastEventIds?: Record<string, number>;
  roomLastRepairEventIds?: Record<string, number>;
  pendingAmbiguousReplies?: string[];
  pendingAmbiguousOps?: Record<string, PendingAmbiguousOp>;
  appliedMessageSideEffects?: string[];
}

export const ManualActionRequestSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('assign'),
    bookingId: z.string().min(1),
    room: z.number().int(),
    allowMove: z.boolean().optional(),
    reason: z.string().optional(),
  }),
  z.object({
    action: z.literal('clean'),
    room: z.number().int(),
  }),
  z.object({
    action: z.literal('repair'),
    room: z.number().int(),
  }),
  z.object({
    action: z.literal('reply'),
    messageId: z.string().min(1),
    text: z.string().min(1),
    topics: z.array(MessageTopicSchema).min(1),
    escalate: z.boolean(),
  }),
  z.object({
    action: z.literal('block_room'),
    room: z.number().int(),
    reason: z.string().optional(),
  }),
  z.object({
    action: z.literal('unblock_room'),
    room: z.number().int(),
  }),
  z.object({
    action: z.literal('block_floor'),
    floor: z.number().int().min(1).max(4),
    reason: z.string().optional(),
  }),
  z.object({
    action: z.literal('unblock_floor'),
    floor: z.number().int().min(1).max(4),
  }),
  z.object({
    action: z.literal('evacuate_floor'),
    floor: z.number().int().min(1).max(4),
    reason: z.string().optional(),
  }),
  z.object({
    action: z.literal('approve_notice'),
    noticeId: z.string().optional(),
  }),
  z.object({
    action: z.literal('cancel_notice'),
    noticeId: z.string().optional(),
  }),
  z.object({
    action: z.literal('pause_auto'),
  }),
  z.object({
    action: z.literal('resume_auto'),
  }),
  z.object({
    action: z.literal('resolve_ambiguous'),
    key: z.string().min(1),
  }),
]);
export type ManualActionRequest = z.infer<typeof ManualActionRequestSchema>;

export interface ManualActionResult {
  ok: boolean;
  action: ManualActionRequest['action'];
  message: string;
  details?: Record<string, unknown>;
}

export interface SlaAlert {
  id: string;
  severity: 'critical' | 'warning' | 'info';
  kind: 'arrival' | 'clean' | 'repair' | 'message' | 'notice' | 'system';
  message: string;
  deadlineHotelTime: string | null;
  remainingMin: number | null;
}

export interface DashboardSnapshot {
  runId: string;
  stateRevision: number;
  connected: boolean;
  running: boolean;
  finished: boolean;
  autoMode: boolean;
  hotelTime: string;
  hotelTimeMin: number;
  hotelMinPerRealSec: number | null;
  lastEventId: number;
  effectiveMaxCleaners: number;
  effectiveMaxRepairs: number;
  blockedFloors: number[];
  heldRooms: number[];
  rooms: RoomState[];
  bookings: BookingRecord[];
  messages: MessageRecord[];
  cleaningQueue: CleaningTask[];
  repairQueue: RepairTask[];
  activeCleanRooms: number[];
  activeRepairRoom: number | null;
  notices: ActiveNoticeState[];
  alerts: SlaAlert[];
  logs: RunLogEntry[];
  rateLimiter: RateLimiterStats;
  llm: LlmHealthStats;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Dependency-Inversion Module Interfaces
// ---------------------------------------------------------------------------

export interface IHotelClient {
  getStatus(priority?: RequestPriority): Promise<HotelStatus>;
  getRooms(priority?: RequestPriority): Promise<{ hotelTime: string; hotelTimeMin: number; rooms: RoomState[] }>;
  getBookings(priority?: RequestPriority): Promise<{ hotelTime: string; hotelTimeMin: number; bookings: BookingRecord[] }>;
  getEvents(after: number, priority?: RequestPriority): Promise<EventsResponse>;
  assign(req: AssignRequest, priority?: RequestPriority, beforeSend?: () => void): Promise<HotelApiResult>;
  clean(req: CleanRequest, priority?: RequestPriority, beforeSend?: () => void): Promise<HotelApiResult>;
  repair(req: RepairRequest, priority?: RequestPriority, beforeSend?: () => void): Promise<HotelApiResult>;
  reply(req: ReplyRequest, priority?: RequestPriority, beforeSend?: () => void): Promise<HotelApiResult>;
  getRateLimiterStats(): RateLimiterStats;
}

export interface IAiService {
  parseBookingComment(booking: BookingRecord): Promise<BookingConstraints>;
  isSafetyLikely(text: string): boolean;
  triageMessage(
    message: MessageRecord,
    booking: BookingRecord | null,
    room: RoomState | null,
    hotelTime: string,
  ): Promise<MessageTriageResult>;
  planNotice(
    noticeText: string,
    context: {
      hotelTime: string;
      rooms: RoomState[];
      bookings: BookingRecord[];
      activeCleanRooms: number[];
      activeRepairRoom: number | null;
      effectiveMaxCleaners: number;
      effectiveMaxRepairs: number;
    },
  ): Promise<CrisisPlan>;
  getStats(): LlmHealthStats;
}

export interface IOpsControl {
  getSnapshot(): DashboardSnapshot;
  subscribe(listener: (snapshot: DashboardSnapshot) => void): () => void;
  handleManualAction(req: ManualActionRequest): Promise<ManualActionResult>;
}
