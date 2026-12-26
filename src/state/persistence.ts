import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { sanitizeValueForEgress } from '../config.js';
import {
  BookingConstraintsSchema,
  BookingRecordSchema,
  CrisisPlanSchema,
  DEFAULT_MAX_CLEANERS,
  DEFAULT_MAX_REPAIRS,
  FLOORS,
  HOTEL_DAY_END_MIN,
  HOTEL_DAY_START_MIN,
  MessageTriageResultSchema,
  ROOM_NUMBERS,
  RoomStateSchema,
  floorFromNumber,
  formatMinToHotelTime,
  parseHotelTimeToMin,
  roomTypeFromNumber,
  type PersistedSession,
  type RunLogEntry,
} from '../types/contracts.js';

export interface PersistenceManagerOptions {
  dataDir?: string;
  runsDir?: string;
  secretsToRedact?: Array<string | undefined>;
}

const SAFE_RUN_ID_RE = /^[A-Za-z0-9._-]+$/;
const BACKWARD_RESET_THRESHOLD_MIN = 30;
const VALID_ROOM_SET: ReadonlySet<number> = new Set(ROOM_NUMBERS);
const VALID_FLOOR_SET: ReadonlySet<number> = new Set(FLOORS);

const ValidRoomNumberSchema = z
  .number()
  .int()
  .refine((n) => VALID_ROOM_SET.has(n), { message: 'Invalid hotel room number' });

const ValidFloorSchema = z
  .number()
  .int()
  .refine((n) => VALID_FLOOR_SET.has(n), { message: 'Invalid hotel floor number' });

const PersistedRoomSchema = RoomStateSchema.extend({
  room: ValidRoomNumberSchema,
  floor: ValidFloorSchema,
  cleanerStateKnown: z.boolean().optional(),
  repairActive: z.boolean(),
  repairPending: z.boolean(),
  repairUrgent: z.boolean(),
  repairReportedAtMin: z.number().finite().nullable(),
  repairReason: z.string().nullable(),
  dirtySinceMin: z.number().finite().nullable(),
  cleaningStartedAtMin: z.number().finite().nullable(),
  blockedByNotice: z.boolean(),
  blockReason: z.string().nullable(),
  assignedBookingId: z.string().nullable(),
})
  .strict()
  .refine(
    (r) => r.floor === floorFromNumber(r.room) && r.type === roomTypeFromNumber(r.room),
    { message: 'Room floor and type must match room number topology' },
  );

const PersistedBookingSchema = BookingRecordSchema.extend({
  bookingId: z.string().min(1),
  children: z.number().int().min(0),
  stepFree: z.boolean(),
  nights: z.number().int().min(1),
  room: ValidRoomNumberSchema.nullable(),
  comment: z.string(),
  arrivalTime: z.string().nullable(),
  arrivalTimeMin: z.number().finite().nullable(),
  checkoutDue: z.string().nullable(),
  checkoutDueMin: z.number().finite().nullable(),
  arrivedAtMin: z.number().finite().nullable(),
  checkedOutAtMin: z.number().finite().nullable(),
  lastEventId: z.number().int().min(0),
  constraints: BookingConstraintsSchema.nullable(),
}).strict();

const PersistedMessageSchema = z
  .object({
    messageId: z.string().min(1),
    bookingId: z.string().nullable(),
    guest: z.string().nullable(),
    room: ValidRoomNumberSchema.nullable(),
    receiptRoom: ValidRoomNumberSchema.nullable().optional(),
    text: z.string(),
    receivedAt: z.string(),
    receivedAtMin: z.number().finite(),
    slaDeadlineMin: z.number().finite(),
    safetySuspected: z.boolean(),
    status: z.enum(['pending', 'triaging', 'replied', 'failed']),
    repliedAt: z.string().nullable(),
    repliedAtMin: z.number().finite().nullable(),
    triage: MessageTriageResultSchema.nullable(),
    attempts: z.number().int().min(0),
    lastError: z.string().nullable(),
  })
  .strict();

const PersistedCustomMoveSchema = z
  .object({
    bookingId: z.string().min(1),
    targetRoom: ValidRoomNumberSchema.nullable(),
    requiredFloor: ValidFloorSchema.nullable(),
    explicitTarget: z.boolean().optional(),
    reason: z.string(),
  })
  .strict();

const PersistedCrisisPlanSchema = CrisisPlanSchema.extend({
  deadlineHotelTime: z.string().nullable(),
  deadlineMin: z
    .number()
    .finite()
    .int()
    .min(HOTEL_DAY_START_MIN)
    .max(HOTEL_DAY_END_MIN)
    .nullable(),
  blockFloors: z.array(ValidFloorSchema),
  blockRooms: z.array(ValidRoomNumberSchema),
  evacuateFloors: z.array(ValidFloorSchema),
  evacuateRooms: z.array(ValidRoomNumberSchema),
  priorityCleanRooms: z.array(ValidRoomNumberSchema),
  priorityRepairRooms: z.array(ValidRoomNumberSchema),
  maxCleanersOverride: z.number().int().min(0).max(DEFAULT_MAX_CLEANERS).nullable(),
  maxRepairsOverride: z.number().int().min(0).max(DEFAULT_MAX_REPAIRS).nullable(),
  holdRooms: z.array(ValidRoomNumberSchema),
  customMoves: z.array(PersistedCustomMoveSchema),
})
  .strict()
  .superRefine((plan, ctx) => {
    const hasTime = plan.deadlineHotelTime !== null;
    const hasMin = plan.deadlineMin !== null;
    if (hasTime !== hasMin) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['deadlineMin'],
        message: 'deadlineMin and deadlineHotelTime must both be null or both be set',
      });
      return;
    }
    if (hasTime && hasMin) {
      const parsedMin = parseHotelTimeToMin(plan.deadlineHotelTime);
      if (
        parsedMin === null ||
        parsedMin !== plan.deadlineMin ||
        plan.deadlineHotelTime !== formatMinToHotelTime(plan.deadlineMin)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['deadlineHotelTime'],
          message: 'deadlineHotelTime must match deadlineMin exactly in HH:MM format',
        });
      }
    }
  });

const PersistedPendingAmbiguousOpSchema = z
  .object({
    action: z.enum(['assign', 'clean', 'repair']),
    room: ValidRoomNumberSchema.optional(),
    bookingId: z.string().min(1).optional(),
    recordedAtSeq: z.number().int().min(0),
    recordedAtEventId: z.number().int().min(0).optional(),
    admitted: z.boolean().optional(),
    detail: z.string(),
  })
  .strict()
  .superRefine((op, ctx) => {
    if ((op.action === 'clean' || op.action === 'repair') && op.room === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['room'],
        message: `Pending ambiguous ${op.action} op requires room`,
      });
    }
    if (op.action === 'assign') {
      if (op.room === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['room'],
          message: 'Pending ambiguous assign op requires room',
        });
      }
      if (typeof op.bookingId !== 'string' || op.bookingId.trim().length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['bookingId'],
          message: 'Pending ambiguous assign op requires non-empty bookingId',
        });
      }
    }
  });

const PersistedNoticeSchema = z
  .object({
    noticeId: z.string().min(1),
    eventId: z.number().int().min(0),
    text: z.string(),
    receivedAt: z.string(),
    receivedAtMin: z.number().finite(),
    plan: PersistedCrisisPlanSchema.nullable(),
    status: z.enum([
      'pending_plan',
      'awaiting_approval',
      'executing',
      'executed',
      'cancelled',
      'failed',
    ]),
    scheduledExecuteAtMs: z.number().finite().nullable(),
    executedAtMin: z.number().finite().nullable(),
    executionLog: z.array(z.string()),
    completedCustomMoveIds: z.array(z.string().min(1)).optional(),
  })
  .strict();

const PersistedRepairTaskSchema = z
  .object({
    room: ValidRoomNumberSchema,
    priority: z.number().finite(),
    slaDeadlineMin: z.number().finite(),
    urgent: z.boolean(),
    reason: z.string(),
    occupied: z.boolean(),
  })
  .strict();

export const PersistedSessionSchema = z
  .object({
    version: z.literal(1),
    runId: z
      .string()
      .regex(SAFE_RUN_ID_RE)
      .refine((id) => id !== '.' && id !== '..', { message: 'Invalid runId' }),
    savedAt: z.string().min(1),
    lastEventId: z.number().int().min(0),
    lastHotelTimeMin: z.number().finite().min(0).max(24 * 60 - 1),
    hotelTime: z.string().min(1),
    processedEventIds: z.array(z.number().int().min(0)),
    repliedMessageIds: z.array(z.string().min(1)),
    rooms: z.array(PersistedRoomSchema),
    bookings: z.array(PersistedBookingSchema),
    messages: z.array(PersistedMessageSchema),
    notices: z.array(PersistedNoticeSchema),
    activeCleanRooms: z.array(ValidRoomNumberSchema),
    activeRepairRoom: ValidRoomNumberSchema.nullable(),
    repairQueue: z.array(PersistedRepairTaskSchema),
    effectiveMaxCleaners: z.number().int().min(0).max(DEFAULT_MAX_CLEANERS),
    effectiveMaxRepairs: z.number().int().min(0).max(DEFAULT_MAX_REPAIRS),
    heldRooms: z.array(ValidRoomNumberSchema),
    blockedFloors: z.array(ValidFloorSchema),
    roomLastEventIds: z.record(z.string(), z.number().int().min(0)).optional(),
    roomLastRepairEventIds: z.record(z.string(), z.number().int().min(0)).optional(),
    pendingAmbiguousReplies: z.array(z.string().min(1)).optional(),
    pendingAmbiguousOps: z.record(z.string(), PersistedPendingAmbiguousOpSchema).optional(),
    appliedMessageSideEffects: z.array(z.string().min(1)).optional(),
  })
  .strict()
  .superRefine((session, ctx) => {
    // 1. Notices in 'executing' status must carry a validated plan.
    session.notices.forEach((notice, index) => {
      if (notice.status === 'executing' && notice.plan === null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['notices', index, 'plan'],
          message: `Notice ${notice.noticeId} cannot be in 'executing' status when plan is null`,
        });
      }
    });

    // 2. activeCleanRooms and activeRepairRoom must exist in session.rooms (and in ROOM_NUMBERS).
    const roomNumbersInSession = new Set(session.rooms.map((r) => r.room));
    session.activeCleanRooms.forEach((roomNum, index) => {
      if (!roomNumbersInSession.has(roomNum)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['activeCleanRooms', index],
          message: `activeCleanRooms entry ${roomNum} does not exist in session.rooms`,
        });
      }
    });
    if (session.activeRepairRoom !== null && !roomNumbersInSession.has(session.activeRepairRoom)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['activeRepairRoom'],
        message: `activeRepairRoom ${session.activeRepairRoom} does not exist in session.rooms`,
      });
    }

    // 3. Every message with status === 'replied' must appear in repliedMessageIds.
    const repliedSet = new Set(session.repliedMessageIds);
    session.messages.forEach((msg, index) => {
      if (msg.status === 'replied' && !repliedSet.has(msg.messageId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['messages', index, 'status'],
          message: `Replied message ${msg.messageId} must appear in repliedMessageIds`,
        });
      }
    });

    // 4. Validate room-keyed event maps and non-empty keys in pendingAmbiguousOps.
    if (session.roomLastEventIds) {
      for (const key of Object.keys(session.roomLastEventIds)) {
        if (!/^\d+$/.test(key) || !VALID_ROOM_SET.has(Number(key))) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['roomLastEventIds', key],
            message: `Invalid room key in roomLastEventIds: ${key}`,
          });
        }
      }
    }
    if (session.roomLastRepairEventIds) {
      for (const key of Object.keys(session.roomLastRepairEventIds)) {
        if (!/^\d+$/.test(key) || !VALID_ROOM_SET.has(Number(key))) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['roomLastRepairEventIds', key],
            message: `Invalid room key in roomLastRepairEventIds: ${key}`,
          });
        }
      }
    }
    if (session.pendingAmbiguousOps) {
      for (const key of Object.keys(session.pendingAmbiguousOps)) {
        if (!key.trim()) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['pendingAmbiguousOps', key],
            message: 'pendingAmbiguousOps key must be non-empty',
          });
        }
      }
    }
  });

function isErrnoCode(err: unknown, code: string): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === code
  );
}

export class PersistenceManager {
  readonly dataDir: string;
  readonly runsDir: string;
  private readonly secretsToRedact: Array<string | undefined>;
  private readonly sessionPath: string;

  constructor(options: PersistenceManagerOptions = {}) {
    this.dataDir = path.resolve(options.dataDir ?? 'data');
    this.runsDir = path.resolve(options.runsDir ?? 'runs');
    this.secretsToRedact = options.secretsToRedact ? [...options.secretsToRedact] : [];
    this.sessionPath = path.join(this.dataDir, 'session.json');
  }

  saveSession(session: PersistedSession): void {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmpPath = `${this.sessionPath}.tmp`;
    const sanitized = sanitizeValueForEgress(session, this.secretsToRedact);
    const validated = PersistedSessionSchema.safeParse(sanitized);
    if (!validated.success) {
      const issueSummary = validated.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ');
      throw new Error(`Refused to write invalid PersistedSession: ${issueSummary}`);
    }
    const serialized = JSON.stringify(validated.data, null, 2);

    try {
      fs.writeFileSync(tmpPath, serialized, 'utf8');
      fs.renameSync(tmpPath, this.sessionPath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) {
          fs.unlinkSync(tmpPath);
        }
      } catch {
        // Ignore cleanup failure while rethrowing the primary write/rename error.
      }
      throw err;
    }
  }

  loadSession(): PersistedSession | null {
    let raw: string;
    try {
      raw = fs.readFileSync(this.sessionPath, 'utf8');
    } catch (err) {
      if (isErrnoCode(err, 'ENOENT')) {
        return null;
      }
      throw err;
    }

    try {
      const parsed: unknown = JSON.parse(raw);
      const validated = PersistedSessionSchema.safeParse(parsed);
      if (!validated.success) {
        return null;
      }
      return validated.data;
    } catch {
      return null;
    }
  }

  shouldResetSession(saved: PersistedSession, currentHotelTimeMin: number): boolean {
    if (!Number.isFinite(currentHotelTimeMin) || !Number.isFinite(saved.lastHotelTimeMin)) {
      return false;
    }
    return saved.lastHotelTimeMin - currentHotelTimeMin > BACKWARD_RESET_THRESHOLD_MIN;
  }

  clearSession(): void {
    for (const target of [this.sessionPath, `${this.sessionPath}.tmp`]) {
      try {
        fs.unlinkSync(target);
      } catch (err) {
        if (!isErrnoCode(err, 'ENOENT')) {
          throw err;
        }
      }
    }
  }

  appendLog(runId: string, entry: RunLogEntry): void {
    const logPath = this.resolveRunLogPath(runId);
    fs.mkdirSync(this.runsDir, { recursive: true });

    const sanitized = sanitizeValueForEgress(entry, this.secretsToRedact);
    fs.appendFileSync(logPath, `${JSON.stringify(sanitized)}\n`, 'utf8');
  }

  readRunLog(runId: string): RunLogEntry[] {
    const logPath = this.resolveRunLogPath(runId);
    let raw: string;
    try {
      raw = fs.readFileSync(logPath, 'utf8');
    } catch (err) {
      if (isErrnoCode(err, 'ENOENT')) {
        return [];
      }
      throw err;
    }

    const entries: RunLogEntry[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          entries.push(parsed as RunLogEntry);
        }
      } catch {
        // Skip corrupt or partially flushed JSONL line during replay.
      }
    }
    return entries;
  }

  private resolveRunLogPath(runId: string): string {
    if (!SAFE_RUN_ID_RE.test(runId) || runId === '.' || runId === '..') {
      throw new Error(`Invalid runId (must match /^[A-Za-z0-9._-]+$/): ${runId}`);
    }
    const resolved = path.resolve(this.runsDir, `${runId}.jsonl`);
    const prefix = this.runsDir.endsWith(path.sep) ? this.runsDir : `${this.runsDir}${path.sep}`;
    if (!resolved.startsWith(prefix)) {
      throw new Error(`Invalid runId path traversal rejected: ${runId}`);
    }
    return resolved;
  }
}
