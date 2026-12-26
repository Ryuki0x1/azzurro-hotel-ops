import {
  MESSAGE_TOPICS,
  ROOM_NUMBERS,
  type AssignRequest,
  type BookingRecord,
  type GuardResult,
  type ReplyRequest,
  type RoomState,
} from '../types/contracts.js';
import {
  assessMessageEvidence,
  canRoomBeCleaned,
  checkRoomAssignmentEligibility,
  evaluateOutboundFinancialPolicy,
  isLikelyNonEnglishMessage,
} from './eligibility.js';

export interface ValidateAssignOptions {
  allowMove?: boolean;
  moveReason?: string;
  blockedFloors?: ReadonlySet<number> | readonly number[];
  heldRooms?: ReadonlySet<number> | readonly number[];
  allowHeldFallback?: boolean;
  bookings?: ReadonlyMap<string, BookingRecord> | readonly BookingRecord[];
}

export interface ValidateCleanContext {
  activeCleanRooms: ReadonlySet<number> | readonly number[];
  maxCleaners: number;
  blockedFloors?: ReadonlySet<number> | readonly number[];
  bookings?: ReadonlyMap<string, BookingRecord> | readonly BookingRecord[];
}

export interface ValidateRepairContext {
  activeRepairRoom: number | null;
  maxRepairs: number;
}

export interface ValidateReplyContext {
  repliedMessageIds: ReadonlySet<string> | readonly string[];
  sourceMessageText: string;
  safetySuspected?: boolean;
}

const VALID_ROOMS: ReadonlySet<number> = new Set(ROOM_NUMBERS);
const VALID_TOPICS: ReadonlySet<string> = new Set(MESSAGE_TOPICS);

function toNumberSet(
  collection: ReadonlySet<number> | readonly number[] | undefined,
): ReadonlySet<number> {
  if (!collection) return new Set<number>();
  if (collection instanceof Set) return collection;
  return new Set(collection);
}

function containsString(
  collection: ReadonlySet<string> | readonly string[],
  value: string,
): boolean {
  if (collection instanceof Set) return collection.has(value);
  return (collection as readonly string[]).includes(value);
}

export function containsRefundPromise(text: string): {
  matched: boolean;
  snippet: string | null;
} {
  if (!text || !text.trim()) {
    return { matched: false, snippet: null };
  }

  const result = evaluateOutboundFinancialPolicy(text);
  if (result.allowed) {
    return { matched: false, snippet: null };
  }

  const quoted = result.reason.match(/"([^"]+)"/);
  return {
    matched: true,
    snippet: quoted?.[1] ?? result.reason,
  };
}

export function validateAssign(
  req: AssignRequest,
  room: RoomState | undefined,
  booking: BookingRecord | undefined,
  options?: ValidateAssignOptions,
): GuardResult {
  if (!room || !VALID_ROOMS.has(req.room) || room.room !== req.room) {
    return {
      allowed: false,
      code: 'UNKNOWN_ROOM',
      reason: `Room ${String(req.room)} is unknown or not found`,
    };
  }

  return checkRoomAssignmentEligibility(room, booking, {
    requestBookingId: req.booking_id,
    allowMove: options?.allowMove,
    moveReason: options?.moveReason,
    blockedFloors: toNumberSet(options?.blockedFloors),
    heldRooms: toNumberSet(options?.heldRooms),
    allowHeldFallback: options?.allowHeldFallback,
    bookings: options?.bookings,
  });
}

export function validateClean(
  room: RoomState | undefined,
  context: ValidateCleanContext,
): GuardResult {
  if (!room || !VALID_ROOMS.has(room.room)) {
    return {
      allowed: false,
      code: 'UNKNOWN_ROOM',
      reason: 'Room is unknown or not found',
    };
  }

  const blockedFloors = toNumberSet(context.blockedFloors);
  const eligibility = canRoomBeCleaned(room, blockedFloors, context.bookings);
  if (!eligibility.allowed) {
    return eligibility;
  }

  const activeRooms = toNumberSet(context.activeCleanRooms);
  if (activeRooms.has(room.room)) {
    return {
      allowed: false,
      code: 'CLEAN_ALREADY_ACTIVE',
      reason: `Room ${room.room} already has cleaning in progress`,
    };
  }

  if (context.maxCleaners <= 0 || activeRooms.size >= context.maxCleaners) {
    return {
      allowed: false,
      code: 'CLEANER_CAPACITY_FULL',
      reason: `Cleaner capacity full (${activeRooms.size}/${context.maxCleaners})`,
    };
  }

  return {
    allowed: true,
    code: 'OK',
    reason: `Cleaning room ${room.room} is allowed`,
  };
}

export function validateRepair(
  room: RoomState | undefined,
  context: ValidateRepairContext,
): GuardResult {
  if (!room || !VALID_ROOMS.has(room.room)) {
    return {
      allowed: false,
      code: 'UNKNOWN_ROOM',
      reason: 'Room is unknown or not found',
    };
  }

  if (context.activeRepairRoom === room.room || room.repairActive) {
    return {
      allowed: false,
      code: 'REPAIR_ALREADY_ACTIVE',
      reason: `Room ${room.room} already has an active repair`,
    };
  }

  if (context.maxRepairs <= 0 || context.activeRepairRoom !== null) {
    return {
      allowed: false,
      code: 'REPAIR_CAPACITY_FULL',
      reason:
        context.maxRepairs <= 0
          ? `Repair capacity disabled (${context.maxRepairs})`
          : `Repair capacity full (room ${String(context.activeRepairRoom)} active, max ${context.maxRepairs})`,
    };
  }

  return {
    allowed: true,
    code: 'OK',
    reason: `Repair for room ${room.room} is allowed`,
  };
}

export function validateReply(
  req: ReplyRequest,
  context: ValidateReplyContext,
): GuardResult {
  if (!req.message_id || !req.message_id.trim()) {
    return {
      allowed: false,
      code: 'EMPTY_MESSAGE_ID',
      reason: 'Reply message_id cannot be empty',
    };
  }

  if (containsString(context.repliedMessageIds, req.message_id)) {
    return {
      allowed: false,
      code: 'DUPLICATE_REPLY',
      reason: `Message ${req.message_id} has already been replied to`,
    };
  }

  if (!req.text || !req.text.trim()) {
    return {
      allowed: false,
      code: 'EMPTY_REPLY_TEXT',
      reason: 'Reply text cannot be empty',
    };
  }

  if (!Array.isArray(req.topics) || req.topics.length === 0) {
    return {
      allowed: false,
      code: 'INVALID_TOPIC',
      reason: 'Reply must include at least one valid topic',
    };
  }

  for (const topic of req.topics) {
    if (!VALID_TOPICS.has(topic)) {
      return {
        allowed: false,
        code: 'INVALID_TOPIC',
        reason: `Invalid message topic: ${String(topic)}`,
      };
    }
  }

  if (typeof context.sourceMessageText !== 'string' || !context.sourceMessageText.trim()) {
    return {
      allowed: false,
      code: 'UNKNOWN_MESSAGE_SOURCE',
      reason: `Cannot validate reply for message ${req.message_id}: missing or empty source message text`,
    };
  }

  const financialCheck = evaluateOutboundFinancialPolicy(req.text, req.topics);
  if (!financialCheck.allowed) {
    return financialCheck;
  }

  const evidence = assessMessageEvidence(context.sourceMessageText, {
    safetySuspected: context.safetySuspected,
  });
  const expectedEscalate = isLikelyNonEnglishMessage(context.sourceMessageText)
    ? req.topics.includes('safety') || req.topics.includes('refund') || evidence.shouldEscalate
    : evidence.shouldEscalate;
  if (req.escalate !== expectedEscalate) {
    const reasons = [...evidence.safetyReasons, ...evidence.refundReasons];
    return {
      allowed: false,
      code: 'ESCALATE_MISMATCH',
      reason: `Reply escalate=${String(req.escalate)} conflicts with grounded message evidence shouldEscalate=${String(expectedEscalate)}${reasons.length > 0 ? ` (${reasons.join(', ')})` : ''}`,
    };
  }

  return {
    allowed: true,
    code: 'OK',
    reason: `Reply to message ${req.message_id} is allowed`,
  };
}
