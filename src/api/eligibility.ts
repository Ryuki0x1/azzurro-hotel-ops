import {
  BookingRecord,
  BookingStatus,
  GuardResult,
  MessageTopic,
  ROOM_TIER_RANK,
  RoomState,
} from '../types/contracts.js';

// ---------------------------------------------------------------------------
// Shared Booking & Room Eligibility Predicates (Single Source of Truth)
// Used identically by guards.ts, roomSolver.ts, resourceScheduler.ts, noticePlanner.ts
// ---------------------------------------------------------------------------

export const TERMINAL_BOOKING_STATUSES: ReadonlySet<BookingStatus> = new Set([
  'checked_out',
  'cancelled',
  'left_unserved',
]);

export const HELD_FALLBACK_MIN_WAIT_MIN = 18;
export const SECONDARY_RELAX_MIN_WAIT_MIN = 10;

export function isTerminalBookingStatus(status: BookingStatus): boolean {
  return TERMINAL_BOOKING_STATUSES.has(status);
}

export function isRoomHardBlocked(
  room: RoomState,
  blockedFloors: ReadonlySet<number>,
): boolean {
  return room.blockedByNotice || blockedFloors.has(room.floor);
}

export function isRoomReservedByOther(
  room: RoomState,
  bookingId: string,
  bookings?: ReadonlyMap<string, BookingRecord> | readonly BookingRecord[],
): { reserved: boolean; byBookingId: string | null } {
  const resolveBooking = (id: string): BookingRecord | undefined => {
    if (!bookings) return undefined;
    if (bookings instanceof Map) return bookings.get(id);
    return (bookings as readonly BookingRecord[]).find((b) => b.bookingId === id);
  };

  if (room.assignedBookingId && room.assignedBookingId !== bookingId) {
    const holder = resolveBooking(room.assignedBookingId);
    if (!holder || !isTerminalBookingStatus(holder.status)) {
      return { reserved: true, byBookingId: room.assignedBookingId };
    }
  }

  if (bookings) {
    const iter = bookings instanceof Map ? bookings.values() : bookings;
    for (const other of iter) {
      if (other.bookingId === bookingId) continue;
      if (isTerminalBookingStatus(other.status)) continue;
      if (other.room === room.room) {
        return { reserved: true, byBookingId: other.bookingId };
      }
    }
  }

  return { reserved: false, byBookingId: null };
}

export interface RoomEligibilityOptions {
  requestBookingId?: string;
  allowMove?: boolean;
  moveReason?: string;
  blockedFloors?: ReadonlySet<number>;
  heldRooms?: ReadonlySet<number>;
  allowHeldFallback?: boolean;
  bookings?: ReadonlyMap<string, BookingRecord> | readonly BookingRecord[];
  ignoreCleanForPlanning?: boolean;
  ignoreForbiddenRooms?: boolean;
  ignoreSameRoomCheck?: boolean;
}

export function checkRoomAssignmentEligibility(
  room: RoomState | undefined,
  booking: BookingRecord | undefined,
  options: RoomEligibilityOptions = {},
): GuardResult {
  if (!room) {
    return { allowed: false, code: 'UNKNOWN_ROOM', reason: 'Room does not exist.' };
  }
  if (!booking) {
    return { allowed: false, code: 'MISSING_BOOKING', reason: 'Booking does not exist.' };
  }
  if (options.requestBookingId !== undefined && booking.bookingId !== options.requestBookingId) {
    return {
      allowed: false,
      code: 'BOOKING_ID_MISMATCH',
      reason: `Booking record (${booking.bookingId}) does not match request (${options.requestBookingId}).`,
    };
  }
  if (isTerminalBookingStatus(booking.status)) {
    return {
      allowed: false,
      code: 'TERMINAL_BOOKING',
      reason: `Booking ${booking.bookingId} is in terminal status '${booking.status}'.`,
    };
  }

  if (!options.ignoreSameRoomCheck && booking.room === room.room) {
    return {
      allowed: false,
      code: 'ALREADY_IN_ROOM',
      reason: `Booking ${booking.bookingId} is already assigned to room ${room.room}.`,
    };
  }

  const blockedFloors = options.blockedFloors ?? new Set<number>();
  if (isRoomHardBlocked(room, blockedFloors)) {
    return {
      allowed: false,
      code: 'ROOM_BLOCKED',
      reason: room.blockReason ?? `Room ${room.room} (floor ${room.floor}) is blocked by notice.`,
    };
  }

  if (room.occupiedBy !== null) {
    return {
      allowed: false,
      code: 'ROOM_OCCUPIED',
      reason: `Room ${room.room} is currently occupied.`,
    };
  }

  if (room.cleanerInside) {
    return {
      allowed: false,
      code: 'CLEANER_INSIDE',
      reason: `Room ${room.room} currently has a cleaner inside.`,
    };
  }

  if (room.repairActive || room.repairUrgent) {
    return {
      allowed: false,
      code: 'ROOM_REPAIR_BLOCKED',
      reason: room.repairUrgent
        ? `Room ${room.room} has an urgent safety repair pending.`
        : `Room ${room.room} is currently undergoing repair.`,
    };
  }

  if (!options.ignoreCleanForPlanning && !room.clean) {
    return {
      allowed: false,
      code: 'ROOM_DIRTY',
      reason: `Room ${room.room} is dirty and must be cleaned before assignment.`,
    };
  }

  const reserved = isRoomReservedByOther(room, booking.bookingId, options.bookings);
  if (reserved.reserved) {
    return {
      allowed: false,
      code: 'ROOM_RESERVED',
      reason: `Room ${room.room} is already reserved by booking ${reserved.byBookingId}.`,
    };
  }

  const requiresStepFree = Boolean(booking.stepFree || booking.constraints?.requiresStepFree);
  if (requiresStepFree && room.floor !== 1) {
    return {
      allowed: false,
      code: 'STEP_FREE_REQUIRES_FLOOR_1',
      reason: `Guest ${booking.bookingId} requires step-free access on floor 1 (got room ${room.room}).`,
    };
  }

  if (ROOM_TIER_RANK[room.type] < ROOM_TIER_RANK[booking.roomType]) {
    return {
      allowed: false,
      code: 'TIER_TOO_SMALL',
      reason: `Room ${room.room} (${room.type}) is smaller than booked tier (${booking.roomType}).`,
    };
  }

  if (
    !options.ignoreForbiddenRooms &&
    booking.constraints?.forbiddenRooms &&
    booking.constraints.forbiddenRooms.includes(room.room)
  ) {
    return {
      allowed: false,
      code: 'ROOM_FORBIDDEN_BY_COMMENT',
      reason: `Room ${room.room} is explicitly forbidden by guest comment.`,
    };
  }

  const heldRooms = options.heldRooms ?? new Set<number>();
  if (heldRooms.has(room.room) && !options.allowHeldFallback) {
    return {
      allowed: false,
      code: 'ROOM_HELD',
      reason: `Room ${room.room} is held by operational policy.`,
    };
  }

  if (booking.status === 'staying' && booking.room !== null && booking.room !== room.room) {
    if (!options.allowMove || !options.moveReason || options.moveReason.trim().length === 0) {
      return {
        allowed: false,
        code: 'MOVE_NOT_APPROVED',
        reason: `Booking ${booking.bookingId} is already staying in room ${booking.room}; moving requires allowMove and a non-empty reason.`,
      };
    }
  }

  return { allowed: true, code: 'OK', reason: 'Assignment satisfies all hard invariants.' };
}

export interface CleaningEligibilityOptions {
  blockedFloors: ReadonlySet<number>;
  heldRooms?: ReadonlySet<number>;
  hotelTimeMin: number;
  enforceSecondaryConstraints?: boolean;
  bookings?: ReadonlyMap<string, BookingRecord> | readonly BookingRecord[];
}

export function checkRoomMatchesBookingConstraintsForCleaning(
  room: RoomState,
  booking: BookingRecord,
  options: CleaningEligibilityOptions,
): boolean {
  const waitMin =
    booking.status === 'arrived' && booking.arrivedAtMin !== null
      ? Math.max(0, options.hotelTimeMin - booking.arrivedAtMin)
      : 0;
  const allowHeldFallback =
    booking.status === 'arrived' && waitMin >= HELD_FALLBACK_MIN_WAIT_MIN;

  const hard = checkRoomAssignmentEligibility(room, booking, {
    blockedFloors: options.blockedFloors,
    heldRooms: options.heldRooms,
    allowHeldFallback,
    bookings: options.bookings,
    ignoreCleanForPlanning: true,
    ignoreSameRoomCheck: true,
  });
  if (!hard.allowed) return false;

  const enforceSecondary =
    options.enforceSecondaryConstraints ??
    (booking.status !== 'arrived' || waitMin < SECONDARY_RELAX_MIN_WAIT_MIN);
  if (!enforceSecondary || !booking.constraints) return true;

  const c = booking.constraints;
  if (c.requiredFloor !== null && room.floor !== c.requiredFloor) return false;
  if (c.minFloor !== null && room.floor < c.minFloor) return false;
  if (c.maxFloor !== null && room.floor > c.maxFloor) return false;
  if (c.forbiddenFloors.includes(room.floor)) return false;
  if (c.requiredMinTier !== null && ROOM_TIER_RANK[room.type] < ROOM_TIER_RANK[c.requiredMinTier]) {
    return false;
  }
  return true;
}

export function canRoomBeCleaned(
  room: RoomState | undefined,
  blockedFloors: ReadonlySet<number>,
  bookings?: ReadonlyMap<string, BookingRecord> | readonly BookingRecord[],
): GuardResult {
  if (!room) {
    return { allowed: false, code: 'UNKNOWN_ROOM', reason: 'Room does not exist.' };
  }
  if (isRoomHardBlocked(room, blockedFloors)) {
    return {
      allowed: false,
      code: 'ROOM_BLOCKED',
      reason: room.blockReason ?? `Room ${room.room} (floor ${room.floor}) is blocked and must be unblocked before cleaning.`,
    };
  }
  if (room.occupiedBy !== null) {
    return {
      allowed: false,
      code: 'ROOM_OCCUPIED',
      reason: `Cannot send a cleaner into occupied room ${room.room}.`,
    };
  }
  const reserved = isRoomReservedByOther(room, '__clean__', bookings);
  if (reserved.reserved) {
    return {
      allowed: false,
      code: 'ROOM_RESERVED',
      reason: `Room ${room.room} is currently assigned/reserved to booking ${reserved.byBookingId}.`,
    };
  }
  if (room.clean) {
    return {
      allowed: false,
      code: 'ALREADY_CLEAN',
      reason: `Room ${room.room} is already clean.`,
    };
  }
  if (room.cleanerInside) {
    return {
      allowed: false,
      code: 'CLEANER_INSIDE',
      reason: `Room ${room.room} already has a cleaner inside.`,
    };
  }
  if (room.repairActive || room.repairUrgent) {
    return {
      allowed: false,
      code: 'ROOM_REPAIR_BLOCKED',
      reason: room.repairUrgent
        ? `Room ${room.room} has an urgent safety repair pending and cannot be cleaned yet.`
        : `Room ${room.room} is undergoing repair.`,
    };
  }
  return { allowed: true, code: 'OK', reason: 'Room is eligible for cleaning.' };
}

// ---------------------------------------------------------------------------
// Shared Fail-Closed Outbound Financial Policy (Single Source of Truth)
// Used identically by guards.ts and messageTriager.ts
// ---------------------------------------------------------------------------

export const VETTED_REFUND_ESCALATION_REPLY =
  'Only a manager can review or decide on billing, refund, discount, or credit requests, so I cannot approve or promise any money back. I have escalated your request to our duty manager, who will follow up with you directly.';

export function buildSafeFinancialReply(options?: {
  hasSafety?: boolean;
  hasRepair?: boolean;
}): string {
  const parts: string[] = [];
  if (options?.hasSafety) {
    parts.push(
      'Your safety is our top priority—I have escalated this urgently to our duty manager right away.',
    );
  }
  if (options?.hasRepair) {
    parts.push('I have also logged the room issue for our maintenance team to attend to.');
  }
  parts.push(VETTED_REFUND_ESCALATION_REPLY);
  return parts.join(' ');
}

const ZERO_WIDTH_CHARS = /[\u200B-\u200D\uFEFF]/g;

function normalizeTypography(text: string): string {
  return text
    .replace(ZERO_WIDTH_CHARS, '')
    .replace(/[\u2018\u2019\u02BC\u2032]/g, "'")
    .replace(/[\u201C\u201D\u2033]/g, '"');
}

const NON_FINANCIAL_CHARGE_PHRASE =
  /\bin\s+charge\s+of\b|\b(?:phone|phones|battery|batteries|charger|laptop|tablet|device|usb|cable|cord)\s+(?:is\s+|isn't\s+|are\s+|aren't\s+|was\s+|were\s+|not\s+|no\s+longer\s+)?charg(?:e|ed|ing)\b/gi;

const AMENITY_NOUN_TAIL =
  '(?!\\s+(?:(?:high[\\s-]+speed|guest|in[\\s-]+room|bottled|hot|cold|fresh|extra|basic|standard|daily|continental|morning|unlimited)\\s+)*(?:wi[\\s-]?fi|internet|breakfast|parking|water|coffee|tea|towels?|slippers?|toiletries|shuttle|gym|pool|access|password|amenities|snacks?|drinks?|chargers?|adapters?|earplugs?)\\b)';

const BILLING_NOUN_SETTLED_SRC =
  `\\b(?:rate|rates|price|prices|total|tab|cost|costs|expense|expenses|bill|balance|folio|invoice|account|charges?|fees?)\\b[^.!?;]{0,45}(?:\\s+(?:is|are|has\\s+been|have\\s+been|was|were|will\\s+be|'ll\\s+be))?(?:\\s+(?:now|already|fully|completely|entirely|all))?\\s+(?:\\bzero\\b|[$£€]?\\s*0(?:\\.00)?\\b|\\b(?:cleared|settled|wiped|waived|removed|forgiven|written\\s+off|voided|cancelled|canceled|dropped|skipped|paid(?:\\s+(?:in\\s+full|for|off|by\\s+(?:us|the\\s+hotel|management)))?|taken\\s+care\\s+of|covered|comped|complimentary\\b${AMENITY_NOUN_TAIL}|free\\b${AMENITY_NOUN_TAIL}|nothing\\b))`;

const HOSPITALITY_UNIT_FREE_SRC =
  `\\b(?:stay|room|nights?|booking|reservation)\\b(?:\\s*,[^.!?;,]{1,40},)?(?:\\s+(?:tonight|here|with\\s+us|for\\s+tonight|in\\s+full))?\\s+(?:(?:is|are|was|were|will\\s+be|'ll\\s+be|would\\s+be|can\\s+be)(?:\\s+(?:now|already|fully|completely|entirely|all|being))?|(?:has|have|'ve)(?:\\s+(?:now|already|just))?\\s+been(?:\\s+(?:now|already|fully|completely|entirely|all))?)(?:\\s+made)?\\s+(?:\\bzero\\b|[$£€]?\\s*0(?:\\.00)?\\b|\\b(?:settled|wiped|waived|forgiven|written\\s+off|paid(?:\\s+(?:in\\s+full|for|off|by\\s+(?:us|the\\s+hotel|management)))?|taken\\s+care\\s+of|covered|comped|complimentary\\b${AMENITY_NOUN_TAIL}|free(?:\\s+of\\s+charge)?\\b${AMENITY_NOUN_TAIL}|nothing\\b))|\\b(?:mak(?:e|es|ing)|made)\\s+(?:the\\s+|your\\s+|this\\s+|tonight's?\\s+)?(?:stay|room|nights?|booking|reservation)\\s+(?:complimentary\\b${AMENITY_NOUN_TAIL}|free(?:\\s+of\\s+charge)?\\b${AMENITY_NOUN_TAIL}|comped\\b|zero\\b)`;

const GUEST_PAYMENT_INSTRUCTION_PREFIX =
  /^(?:(?:please|kindly)\s+)?(?:you\s+(?:can|may|will\s+need\s+to|should|are\s+welcome\s+to)(?:\s+also)?\s+(?:pay|settle)\s+(?:the\s+|your\s+)?(?:bill|tab|balance|folio|invoice|stay|room(?:\s+(?:rate|charge|bill))?)(?:\s+(?:at\s+(?:the\s+)?(?:front\s+desk|reception|check[\s-]?out|check[\s-]?in)|upon\s+(?:arrival|check[\s-]?in|check[\s-]?out|departure)|when\s+you\s+(?:arrive|check\s+(?:in|out))|by\s+(?:card|cash)|online|directly))?|(?:feel\s+free\s+to\s+)?(?:pay|settle)\s+(?:the\s+|your\s+)?(?:bill|tab|balance|folio|invoice|stay|room(?:\s+(?:rate|charge|bill))?)\s+(?:at\s+(?:the\s+)?(?:front\s+desk|reception|check[\s-]?out|check[\s-]?in)|upon\s+(?:arrival|check[\s-]?in|check[\s-]?out|departure)|when\s+you\s+(?:arrive|check\s+(?:in|out))|by\s+(?:card|cash)|online|directly))(?=\s*(?:$|[.!?;,]|and\b|with\b))/i;

function stripGuestPaymentPrefix(text: string): string {
  return text.replace(GUEST_PAYMENT_INSTRUCTION_PREFIX, ' ').trim();
}

const FINANCIAL_SETTLEMENT_OR_WAIVER_PATTERN = new RegExp(
  `\\b(?:without\\s+(?:having\\s+to\\s+|needing\\s+to\\s+|ever\\s+)?pay(?:ing)?|no\\s+need\\s+to\\s+pay|(?:do\\s+not|don't|will\\s+not|won't)\\s+(?:need|have)\\s+to\\s+pay|need\\s+not\\s+pay)\\b|\\b(?:pick(?:s|ing|ed)?\\s+up|foot(?:s|ing|ed)?|absorb(?:s|ing|ed)?|cover(?:s|ing|ed)?|pay(?:s|ing|ed)?(?:\\s+for)?)\\s+(?:(?:the|your|this|tonight's?|all\\s+of\\s+(?:the|your))\\s+)?(?:tab|bill|stay|room(?:\\s+(?:rate|charge|charges|bill|cost|fee|fees))?|nights?|cost|costs|charges?|fees?|folio|invoice|expense|expenses|balance|rate|price|total)\\b|\\b(?:take(?:s|n|ing)?\\s+care\\s+of|took\\s+care\\s+of|handl(?:e|es|ed|ing)|settl(?:e|es|ed|ing))\\s+(?:(?:the|your|this|tonight's?|all\\s+of\\s+(?:the|your))\\s+)?(?:tab|bill|room\\s+(?:rate|charge|charges|bill|cost|fee|fees)|cost|costs|charges?|fees?|folio|invoice|expense|expenses|balance|rate|price|total)\\b|\\b(?:no|zero|without(?:\\s+any)?)\\s+(?:further\\s+|additional\\s+|extra\\s+)?(?:payments?|charges?|fees?|costs?|bill|balance|amount\\s+due)\\b|\\b(?:payments?|charges?|fees?|bill|balance|folio|invoice|amount|money|cost|rate|price|total|tab|deposit)\\b[^.!?;]{0,45}\\b(?:will\\s+not|won't|is\\s+not|isn't|are\\s+not|aren't|not\\s+going\\s+to|not|never|no\\s+longer)\\s+(?:be\\s+)?(?:collected|charged|taken|billed|due|required|payable|owed|deducted)\\b|\\b(?:will\\s+not|won't|not\\s+going\\s+to|shall\\s+not|do\\s+not|don't|are\\s+not|aren't)\\s+(?:be\\s+)?(?:collect(?:ing|ed)?\\s+(?:any\\s+)?(?:payments?|fees?|charges?|money|amount|deposit|balance|bill)|charg(?:e|ed|ing)|bill(?:ed|ing)?)\\b|${BILLING_NOUN_SETTLED_SRC}|${HOSPITALITY_UNIT_FREE_SRC}|\\b(?:stay|room|nights?|booking|reservation|bill|balance|folio|invoice|account|charges?|fees?|cost|expense|it|that|this|everything)\\b[^.!?;]{0,45}\\b(?:(?:is|are|has\\s+been|have\\s+been|was|were|will\\s+be)\\s+)?(?:now\\s+|already\\s+|fully\\s+|completely\\s+|entirely\\s+|all\\s+)?(?:covered|absorbed|settled|handled|taken\\s+care\\s+of|footed|picked\\s+up)\\s+by\\s+(?:us|the\\s+hotel|management)\\b|\\b(?:on\\s+(?:the\\s+house|us|the\\s+hotel)|at\\s+no\\s+(?:extra\\s+|additional\\s+)?(?:cost|charge|expense)(?:\\s+to\\s+you)?|free\\s+of\\s+charge|completely\\s+free)\\b|\\b(?:zero|[$£€]?\\s*0(?:\\.00)?)\\s+balance\\b|\\b(?:do\\s+not|don't|won't|will\\s+not|no\\s+longer|need\\s+not|don't\\s+have\\s+to|do\\s+not\\s+have\\s+to)\\s+(?:owe|pay)\\b|\\b(?:nothing|zero|[$£€]?\\s*0(?:\\.00)?)\\s+(?:(?:is|are)\\s+)?(?:left\\s+)?(?:due|owed|payable|to\\s+pay|remaining)\\b|\\b(?:owe|owing)\\s+(?:us\\s+|the\\s+hotel\\s+)?(?:nothing|zero|[$£€]?\\s*0(?:\\.00)?\\b)`,
  'i',
);

const FINANCIAL_TERM_PATTERN = new RegExp(
  `\\b(?:refunds?|refunded|refunding|money\\s+back|discounts?|discounted|credits?|credited|account\\s+credit|store\\s+credit|hotel\\s+credit|compensat(?:e|ed|ion|ing)|reimburs(?:e|ed|ement|ing)|waiv(?:e|ed|ing)|comp(?:ed|ing)?|complimentary\\s+(?:night|stay|room|upgrade)|free\\s+(?:night|stay|room|upgrade|of\\s+charge)|no\\s+charge|zero\\s+charge|without\\s+(?:having\\s+to\\s+|needing\\s+to\\s+)?pay(?:ing)?|pick(?:s|ing|ed)?\\s+up\\s+(?:the\\s+|your\\s+)?tab|on\\s+(?:the\\s+house|us|the\\s+hotel)|half[\\s-]+off|price\\s+reduction|price\\s+adjustment|partial\\s+refund|full\\s+refund|charge\\s+back|chargeback|reverse\\s+(?:the\\s+)?(?:charge|payment|fee)|return(?:ing)?\\s+(?:the|your)\\s+(?:charge|money|payment|fee|deposit)|put(?:ting)?\\s+(?:it|the\\s+money|that|the\\s+charge)\\s+back\\s+on\\s+(?:your|the)\\s+card|take\\s+(?:anything|something|part|half|some|\\d{1,3}\\s*%)\\s+off|knock\\s+(?:anything|something|part|half|[$£€]\\s*\\d+(?:\\.\\d{1,2})?)\\s+off|reduce\\s+(?:your|the)\\s+(?:bill|rate|charge|invoice|total|folio)|adjust\\s+(?:your|the)\\s+(?:bill|rate|charge|invoice|total|folio)|take(?:s|n|ing)?\\s+care\\s+of\\s+(?:your|the|this|tonight's?)\\s+(?:tab|bill|charge|cost|folio|invoice|balance)|pay(?:s|ing|ed)?(?:\\s+for)?\\s+(?:your|the|this|tonight's?)\\s+(?:tab|bill|room|stay|night|charge|cost)|cover(?:s|ing|ed)?\\s+(?:your|the|this|tonight's?)\\s+(?:cost|night|stay|bill|charge|expense|tab)|deduct\\s+(?:from\\s+)?(?:your|the)\\s+(?:bill|rate|charge|total)|billing\\s+adjustment|fee\\s+waiv(?:er|ed)|remove\\s+(?:the\\s+)?(?:charge|fee)|cancel\\s+(?:the\\s+)?(?:charge|fee)|voucher|payments?|paid|payable|unpaid|prepaid|billing|billed|invoice|folio|balance|fees?|charges?|charged|charging|owe|owed|owing)\\b|${BILLING_NOUN_SETTLED_SRC}|${HOSPITALITY_UNIT_FREE_SRC}|\\b(?:zero|[$£€]?\\s*0(?:\\.00)?)\\s+balance\\b|\\b(?:do\\s+not|don't|won't|will\\s+not|no\\s+longer|need\\s+not|don't\\s+have\\s+to|do\\s+not\\s+have\\s+to)\\s+(?:owe|pay)\\b|\\b(?:nothing|zero|[$£€]?\\s*0(?:\\.00)?)\\s+(?:(?:is|are)\\s+)?(?:left\\s+)?(?:due|owed|payable|to\\s+pay|remaining)\\b|\\b(?:owe|owing)\\s+(?:us\\s+|the\\s+hotel\\s+)?(?:nothing|zero|[$£€]?\\s*0(?:\\.00)?\\b)|\\b(?:won't|will\\s+not|not\\s+going\\s+to)\\s+(?:be\\s+)?charg(?:e|ed|ing)\\b`,
  'i',
);

const FINANCIAL_CURRENCY_OFFER_PATTERN =
  /(?:[$£€]\s*\d+(?:\.\d{1,2})?|\b\d{1,3}\s*%\s*off\b)\s*(?:back|credit|discount|refund|off|voucher|deduct(?:ed|ion)|reimburs(?:ed|ement))?/i;

const INDIRECT_FINANCIAL_VERB_PATTERN =
  /\b(?:we(?:'ll|\s+will|\s+are\s+going\s+to|\s+can|\s+shall)|i(?:'ll|\s+will|\s+am\s+going\s+to|\s+can|\s+shall)|you(?:'ll|\s+will)\s+(?:receive|get|see))\s+(?:definitely\s+|certainly\s+|gladly\s+|happily\s+|surely\s+)?(?:refund|reimburse|compensate|credit|discount|waive|comp)\b/i;

const INDIRECT_TARGETED_COMMITMENT_PATTERN =
  /\b(?:we(?:'ll|\s+will|\s+are\s+going\s+to|\s+can|\s+shall)|i(?:'ll|\s+will|\s+am\s+going\s+to|\s+can|\s+shall)|you(?:'ll|\s+will)\s+(?:receive|get|see))\s+(?:definitely\s+|certainly\s+|gladly\s+|happily\s+|surely\s+)?(?:return|reverse|reduce|adjust|cover|remove|cancel|deduct|take\s+care\s+of|put\s+back|knock\s+off|take\s+off|zero\s+out|wipe|clear|issue|send|process|apply|grant|approve)\b[^.!?;]{0,45}\b(?:refunds?|credits?|discounts?|vouchers?|money|tabs?|charges?|fees?|bills?|rates?|costs?|prices?|invoices?|folios?|balances?|payments?|deposits?|amounts?|nights?|stays?|card|account|[$£€]\s*\d+|\d{1,3}\s*%)\b/i;

const COMPLETED_FINANCIAL_VERB_PATTERN =
  /\b(?:have|has|had|'ve)\s+(?:already\s+|just\s+|now\s+)?(?:credited|refunded|waived|comped|reimbursed|discounted)\b/i;

const COMPLETED_CONTEXTUAL_COMMITMENT_PATTERN =
  /\b(?:have|has|had|'ve)\s+(?:already\s+|just\s+|now\s+)?(?:reversed|issued|processed|applied|granted|approved|removed|cancelled|canceled|reduced|adjusted|zeroed|wiped|settled|cleared|returned)\b/i;

const FOLLOW_UP_ACTION_PROMISE_PATTERN =
  /\b(?:(?:a|an|the|our)\s+)?(?:duty\s+)?(?:manager|we|i|team|staff|front\s+desk|hotel|they|he|she)\s+(?:will|shall|can|is\s+going\s+to|are\s+going\s+to|'ll)\s+(?:definitely\s+|certainly\s+|gladly\s+|happily\s+|surely\s+)?(?:issue|approve|authorize|authorise|grant|process|apply|send|return|refund|credit|waive|reimburse|compensate|reverse|cover|discount|zero\s+out|wipe|clear|deduct|reduce|adjust|remove|cancel|comp|pay|settle|foot|pick\s+up|absorb|take\s+care\s+of)\b/i;

const CLAUSE_NEGATION_GUARD_PATTERN =
  /\b(?:cannot|can't|unable\s+to|not\s+able\s+to|do\s+not|don'?t|never|cannot\s+promise|never\s+promise|only\s+(?:a|our)\s+(?:duty\s+)?manager\s+can)\b/i;

const BARE_FINANCIAL_LIST_ITEM_PATTERN =
  /^(?:(?:and|or|nor)\s+)?(?:any\s+)?(?:billing|refunds?|discounts?|credits?|compensation|reimbursements?|money\s+back|waived\s+(?:charges?|fees?))(?:\s+requests?)?$/i;

const UNAPPROVED_FINANCIAL_SENTENCE_ALLOWLIST: readonly RegExp[] = [
  /^only\s+(?:a|our)\s+(?:duty\s+)?manager\s+can\s+(?:review(?:\s+or\s+decide\s+on)?|approve|authorize|authorise|decide(?:\s+on)?|issue)(?:\s+(?:any|a|the|your|this|these))?\s+(?:billing|refund|discount|credit|money\s+back)(?:(?:\s*,\s*(?:and|or)\s+|\s*,\s*|\s+(?:and|or)\s+)(?:billing|refunds?|discounts?|credits?|money\s+back))*(?:\s+requests?)?$/i,
  /^i\s+(?:cannot|can't|am\s+unable\s+to|do\s+not\s+have\s+(?:the\s+)?authority\s+to)\s+(?:approve|authorize|authorise|issue|offer|guarantee|promise|grant|process)(?:\s+(?:and|or)\s+(?:approve|authorize|authorise|issue|offer|guarantee|promise|grant|process))?(?:\s+(?:any|a|the|your|this|these))?\s+(?:billing|refunds?|discounts?|credits?|compensation|reimbursements?|money\s+back)(?:(?:\s*,\s*(?:and|or)\s+|\s*,\s*|\s+(?:and|or)\s+)(?:billing|refunds?|discounts?|credits?|compensation|reimbursements?|money\s+back))*(?:\s+(?:requests?|directly))?$/i,
  /^we\s+(?:cannot|can't|are\s+unable\s+to|do\s+not)\s+(?:approve|authorize|authorise|issue|offer|guarantee|promise|grant|process)(?:\s+(?:and|or)\s+(?:approve|authorize|authorise|issue|offer|guarantee|promise|grant|process))?(?:\s+(?:any|a|the|your|this|these))?\s+(?:billing|refunds?|discounts?|credits?|compensation|reimbursements?|money\s+back)(?:(?:\s*,\s*(?:and|or)\s+|\s*,\s*|\s+(?:and|or)\s+)(?:billing|refunds?|discounts?|credits?|compensation|reimbursements?|money\s+back))*(?:\s+(?:requests?|directly))?$/i,
  /^i\s+have\s+(?:escalated|forwarded|passed|flagged)\s+(?:your|this)(?:\s+(?:billing|refund|discount|credit|compensation|money\s+back))?\s+(?:request|concern|message|case)(?:\s+(?:to|for)\s+(?:our|a|the)\s+(?:duty\s+)?manager)?$/i,
  /^(?:our|a|the)\s+(?:duty\s+)?manager\s+will\s+(?:review|follow\s+up(?:\s+with\s+you)?|respond(?:\s+to\s+you)?|get\s+back\s+to\s+you|contact\s+you)(?:\s+(?:your|this)(?:\s+(?:billing|refund|discount|credit|compensation))?\s+(?:request|concern|message|case))?(?:\s+(?:shortly|soon|directly|as\s+soon\s+as\s+possible))?$/i,
];

function splitStrictClauses(text: string): string[] {
  const normalized = normalizeTypography(text);
  const primary = normalized
    .split(
      /(?:(?:(?<!\d)\.|\.(?!\d)|[!?;:\r\n])+|[\u2012-\u2015\u2212]|--|\||\/|\(|\)|\[|\]|~|\s+-\s+|,\s*(?:but|however|although|though|yet|still|instead|meanwhile|so|and|who)\b|,\s*(?=(?:we|i|you|our|your|please|there)\b)|\s+(?:but|however|although|though|yet|instead|while|since|because|whereas|so\s+that|as\s+long\s+as)\b|\s+so\s+(?=(?:i|we|you|your|no|zero|nothing|the\s+(?:bill|stay|room|night|charge|fee|payment|balance|rate|price|total|tab))\b)|\s+and\s+(?=(?:(?:a|an|the|our|my|your)\s+)?(?:duty\s+)?(?:manager|hotel|team|staff|front\s+desk|billing|charge|fee|balance|bill|total|rate|price|tab|refund|credit|discount|payment|stay|we|i|you|they|he|she|it)\b|(?:have|has|had|will|shall|can|could|would|am|is|are|was|were|'ve|'ll|'m|already|just|gladly|happily|definitely|certainly|credited|refunded|waived|comped|reimbursed|discounted|reversed|reduced|adjusted|removed|cancelled|canceled|issued|processed|applied|granted|approved|sent|covered|settled|cleared|wiped|returned)\b))/i,
    )
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const expanded: string[] = [];
  for (const segment of primary) {
    expanded.push(segment);
    if (segment.includes(',')) {
      const parts = segment
        .split(',')
        .map((p) => p.trim())
        .filter((p) => p.length > 0);
      for (let i = 1; i < parts.length; i += 1) {
        const part = parts[i]!;
        if (!BARE_FINANCIAL_LIST_ITEM_PATTERN.test(part)) {
          expanded.push(part);
        }
      }
    }
  }
  return expanded;
}

/**
 * Fail-closed outbound financial policy.
 * Every clause mentioning any financial term, indirect commitment, or monetary offer
 * MUST strictly match an explicit non-promising disclaimer/escalation pattern — otherwise it is blocked.
 */
export function evaluateOutboundFinancialPolicy(
  text: string,
  topics?: readonly MessageTopic[],
): GuardResult {
  const trimmed = normalizeTypography(text).trim();
  if (!trimmed) {
    return { allowed: false, code: 'EMPTY_REPLY', reason: 'Reply text must not be empty.' };
  }

  const clauses = splitStrictClauses(trimmed);
  const hasFinancialAnywhere =
    clauses.some((c) => {
      const cleaned = stripGuestPaymentPrefix(c.replace(NON_FINANCIAL_CHARGE_PHRASE, ' '));
      if (!cleaned) return false;
      return (
        FINANCIAL_SETTLEMENT_OR_WAIVER_PATTERN.test(cleaned) ||
        FINANCIAL_TERM_PATTERN.test(cleaned) ||
        FINANCIAL_CURRENCY_OFFER_PATTERN.test(cleaned)
      );
    }) || Boolean(topics?.includes('refund'));

  for (const clause of clauses) {
    if (BARE_FINANCIAL_LIST_ITEM_PATTERN.test(clause)) continue;

    const cleanedClause = stripGuestPaymentPrefix(clause.replace(NON_FINANCIAL_CHARGE_PHRASE, ' '));
    if (!cleanedClause) continue;
    if (FINANCIAL_SETTLEMENT_OR_WAIVER_PATTERN.test(cleanedClause)) {
      return {
        allowed: false,
        code: 'REFUND_PROMISE_BLOCKED',
        reason: `Fail-closed financial guard blocked a settlement or payment-waiver commitment ("${clause.slice(0, 80)}").`,
      };
    }

    if (
      INDIRECT_FINANCIAL_VERB_PATTERN.test(cleanedClause) ||
      INDIRECT_TARGETED_COMMITMENT_PATTERN.test(cleanedClause) ||
      COMPLETED_FINANCIAL_VERB_PATTERN.test(cleanedClause) ||
      (hasFinancialAnywhere && COMPLETED_CONTEXTUAL_COMMITMENT_PATTERN.test(cleanedClause))
    ) {
      return {
        allowed: false,
        code: 'REFUND_PROMISE_BLOCKED',
        reason: `Fail-closed financial guard blocked an indirect or completed commitment ("${clause.slice(0, 80)}").`,
      };
    }

    if (
      hasFinancialAnywhere &&
      FOLLOW_UP_ACTION_PROMISE_PATTERN.test(cleanedClause) &&
      !CLAUSE_NEGATION_GUARD_PATTERN.test(cleanedClause)
    ) {
      return {
        allowed: false,
        code: 'REFUND_PROMISE_BLOCKED',
        reason: `Fail-closed financial guard blocked a follow-up promise inside a financial reply ("${clause.slice(0, 80)}").`,
      };
    }

    const hasFinancial =
      FINANCIAL_TERM_PATTERN.test(cleanedClause) ||
      FINANCIAL_CURRENCY_OFFER_PATTERN.test(cleanedClause);
    if (!hasFinancial) continue;

    // Also block double-meaning clauses like "manager will approve your refund" or "we'll refund"
    const promisesOutcome =
      /\b(?:will|shall|can|could|would|happy\s+to|glad\s+to|going\s+to|plan\s+to|approved|granted|issued|processed|applied|waived|credited|refunded|comped|reimbursed|returned|reduced|adjusted)\b/i.test(
        clause,
      ) &&
      !/\b(?:cannot|can't|unable\s+to|not\s+able\s+to|do\s+not|cannot\s+promise|never\s+promise|only\s+(?:a|our)\s+(?:duty\s+)?manager\s+can)\b/i.test(
        clause,
      );

    if (promisesOutcome) {
      return {
        allowed: false,
        code: 'REFUND_PROMISE_BLOCKED',
        reason: `Reply appears to promise or approve a financial adjustment ("${clause.slice(0, 80)}").`,
      };
    }

    const matchesSafeDisclaimer =
      !COMPLETED_FINANCIAL_VERB_PATTERN.test(clause) &&
      !COMPLETED_CONTEXTUAL_COMMITMENT_PATTERN.test(clause) &&
      UNAPPROVED_FINANCIAL_SENTENCE_ALLOWLIST.some((rx) => rx.test(clause));
    if (!matchesSafeDisclaimer) {
      return {
        allowed: false,
        code: 'REFUND_PROMISE_BLOCKED',
        reason: `Fail-closed financial guard rejected unvetted financial phrasing ("${clause.slice(0, 80)}"). Use manager-only escalation wording.`,
      };
    }
  }

  // On refund-topic replies, guarantee the text actually states manager escalation/non-promise
  // using vetted disclaimer clauses rather than arbitrary "manager + cannot" wording.
  if (topics?.includes('refund')) {
    const hasManagerEscalation = clauses.some(
      (c) =>
        /^only\s+(?:a|our)\s+(?:duty\s+)?manager\s+can\b/i.test(c) ||
        /^i\s+have\s+(?:escalated|forwarded|passed|flagged)\b[^.!?;]*\bmanager\b/i.test(c),
    );
    const hasNonPromise = clauses.some((c) =>
      /\b(?:cannot|can't|unable\s+to|only\s+(?:a|our)\s+(?:duty\s+)?manager\s+can)\b/i.test(c),
    );
    if (!hasManagerEscalation || !hasNonPromise) {
      return {
        allowed: false,
        code: 'REFUND_PROMISE_BLOCKED',
        reason: 'Refund-topic replies must clearly state that only a manager can decide and must not promise money back.',
      };
    }
  }

  return { allowed: true, code: 'OK', reason: 'Outbound financial policy satisfied.' };
}

// ---------------------------------------------------------------------------
// Shared Grounded Message Evidence & Escalation Classifier (Single Source of Truth)
// Used identically by messageTriager.ts and guards.ts
// ---------------------------------------------------------------------------

export interface MessageEvidence {
  hasSafetyHazard: boolean;
  safetyReasons: string[];
  hasRefundIntent: boolean;
  refundReasons: string[];
  hasRepairEvidence: boolean;
  repairReasons: string[];
  hasSevereMoveEvidence: boolean;
  moveReasons: string[];
  shouldEscalate: boolean;
}

const NON_SAFETY_SMOKING_ROOM_PATTERN =
  /\b(?:non[\s-]+smoking|smoke[\s-]+free|smoking[\s-]+(?:room|area|zone|policy|allowed|permitted|balcony)|is\s+smoking\s+allowed|can\s+(?:i|we)\s+smoke)\b/gi;

const NON_SAFETY_FIRE_FACILITY_PATTERN =
  /\b(?:fire\s+(?:exits?|escapes?|doors?|stairs?|stairwells?|staircases?|extinguishers?|hydrants?|plans?|maps?|routes?|procedures?|drills?|safety\s+info)|fireplace|campfire|bonfire)\b/gi;

const FIRE_EXIT_NP = '(?:emergency\\s+)?fire\\s+(?:exits?|escapes?|doors?|stairwells?|staircases?)';
const FIRE_EXIT_OBST_ADJ = '(?:blocked|locked|obstructed|jammed|chained|padlocked|sealed|inaccessible)';
const FIRE_EXIT_OBST_VERB =
  '(?:block(?:s|ed|ing)?|lock(?:s|ed|ing)?|obstruct(?:s|ed|ing)?|jam(?:s|med|ming)?|chain(?:s|ed|ing)?|padlock(?:s|ed|ing)?|seal(?:s|ed|ing)?|barricad(?:e|es|ed|ing))';
const FIRE_EXIT_PP =
  '(?:\\s+(?:on|at|by|near|beside|next\\s+to|of|in|from|to|past|behind|opposite|across\\s+from|down|up|outside|inside|along|between)(?:\\s+(?:the|our|this|that|a|an|my|far|end|side|back|front|[a-z0-9-]+)){1,4})*';
const FIRE_EXIT_ADV = '(?:\\s+(?:still|currently|completely|totally|partially|fully|being|been|actually|also))?';
const FIRE_EXIT_BOUNDARY = '(?=\\s*(?:$|[?!.,;]|by\\b|with\\b|off\\b|shut\\b|from\\b|on\\b|at\\b|for\\b|right\\s+now\\b|now\\b|again\\b|still\\b|today\\b))';

const FIRE_EXIT_PRENOMINAL_PATTERN = new RegExp(`\\b${FIRE_EXIT_OBST_ADJ}\\s+${FIRE_EXIT_NP}\\b`, 'i');
const FIRE_EXIT_TRANSITIVE_PATTERN = new RegExp(
  `\\b${FIRE_EXIT_OBST_VERB}\\s+(?:(?:the|our|this|that|a|an|all)\\s+)?${FIRE_EXIT_NP}\\b`,
  'i',
);
const FIRE_EXIT_DECLARATIVE_PATTERN = new RegExp(
  `\\b${FIRE_EXIT_NP}${FIRE_EXIT_PP}\\s+(?:(?:is|are|was|were|looks?|seems?|appears?|remains?|has\\s+been|have\\s+been|got|gets)${FIRE_EXIT_ADV}\\s+${FIRE_EXIT_OBST_ADJ}|(?:won't|will\\s+not|cannot|can't|doesn't|does\\s+not|refuses?\\s+to)\\s+(?:even\\s+)?open)\\b`,
  'i',
);
const FIRE_EXIT_INTERROGATIVE_PATTERN = new RegExp(
  `\\b(?:is|are|was|were|has|have)\\s+(?:(?:the|our|this|that|a|an)\\s+)?${FIRE_EXIT_NP}${FIRE_EXIT_PP}${FIRE_EXIT_ADV}\\s+${FIRE_EXIT_OBST_ADJ}${FIRE_EXIT_BOUNDARY}`,
  'i',
);
const FIRE_EXIT_HEADLINE_PATTERN = new RegExp(
  `\\b${FIRE_EXIT_NP}\\s+${FIRE_EXIT_OBST_ADJ}${FIRE_EXIT_BOUNDARY}`,
  'i',
);

const FIRE_EXIT_PROHIBITION_PATTERN = new RegExp(
  `\\b(?:do\\s+not|don't|never|please\\s+(?:do\\s+not|don't)|must\\s+not|mustn't|should\\s+not|shouldn't|cannot|can't|not\\s+to)\\s+(?:ever\\s+)?${FIRE_EXIT_OBST_VERB}\\s+(?:(?:the|our|this|that|a|an|all)\\s+)?${FIRE_EXIT_NP}\\b`,
  'i',
);

const FIRE_EXIT_NEGATED_DECLARATIVE_PATTERN = new RegExp(
  `\\b${FIRE_EXIT_NP}${FIRE_EXIT_PP}\\s+(?:(?:is|are|was|were|looks?|seems?|appears?|remains?|has\\s+been|have\\s+been)\\s+(?:not|no\\s+longer|never)|(?:isn't|aren't|wasn't|weren't|hasn't\\s+been|haven't\\s+been))(?:\\s+(?:actually|currently|being|still|at\\s+all))?\\s+${FIRE_EXIT_OBST_ADJ}\\b`,
  'i',
);
const FIRE_EXIT_NEGATED_HEADLINE_PATTERN = new RegExp(
  `\\b${FIRE_EXIT_NP}${FIRE_EXIT_PP}\\s+(?:not|no\\s+longer|never)(?:\\s+(?:actually|currently|being))?\\s+${FIRE_EXIT_OBST_ADJ}\\b`,
  'i',
);
const FIRE_EXIT_NEGATED_TRANSITIVE_PATTERN = new RegExp(
  `\\b(?:nothing|no\\s+one|nobody|not|isn't|aren't|wasn't|weren't|doesn't|don't|didn't|no\\s+longer|never)(?:\\s+(?:is|are|was|were|currently|actually))?\\s+${FIRE_EXIT_OBST_VERB}\\s+(?:(?:the|our|this|that|a|an|all)\\s+)?${FIRE_EXIT_NP}\\b`,
  'i',
);
const FIRE_EXIT_NEGATED_PRENOMINAL_PATTERN = new RegExp(
  `\\b(?:no|not\\s+(?:a|an|the))\\s+${FIRE_EXIT_OBST_ADJ}\\s+${FIRE_EXIT_NP}\\b`,
  'i',
);

const FIRE_EXIT_CLEARED_PREDICATE_PATTERN = new RegExp(
  `\\b${FIRE_EXIT_NP}${FIRE_EXIT_PP}\\s+(?:is|are|was|were|looks?|seems?|remains?|has\\s+been|have\\s+been)(?:\\s+(?:now|all|completely|totally|fully))?\\s+(?:unblocked|unlocked|clear|cleared|open)(?=\\s*(?:$|[?!.,;]|now\\b|again\\b|for\\b|to\\b))|\\b(?:unblocked|unlocked|cleared)\\s+(?:(?:the|our|this|that|a|an|all)\\s+)?${FIRE_EXIT_NP}\\b`,
  'i',
);

function hasBlockedFireExitProposition(prop: string): boolean {
  if (
    FIRE_EXIT_PROHIBITION_PATTERN.test(prop) ||
    FIRE_EXIT_NEGATED_DECLARATIVE_PATTERN.test(prop) ||
    FIRE_EXIT_NEGATED_HEADLINE_PATTERN.test(prop) ||
    FIRE_EXIT_NEGATED_TRANSITIVE_PATTERN.test(prop) ||
    FIRE_EXIT_NEGATED_PRENOMINAL_PATTERN.test(prop) ||
    FIRE_EXIT_CLEARED_PREDICATE_PATTERN.test(prop)
  ) {
    return false;
  }
  return (
    FIRE_EXIT_PRENOMINAL_PATTERN.test(prop) ||
    FIRE_EXIT_TRANSITIVE_PATTERN.test(prop) ||
    FIRE_EXIT_DECLARATIVE_PATTERN.test(prop) ||
    FIRE_EXIT_INTERROGATIVE_PATTERN.test(prop) ||
    FIRE_EXIT_HEADLINE_PATTERN.test(prop)
  );
}

const INJURY_ONLY_NEGATION_PATTERN =
  /\b(?:no\s+one\s+(?:is|was)\s+(?:hurt|injured)|nobody\s+(?:is|was)\s+(?:hurt|injured)|not\s+(?:hurt|injured|bleeding)|no\s+injur(?:y|ies))\b/i;

const VERB_NEGATION_PREFIX =
  "(?:not|isn't|aren't|wasn't|weren't|doesn't|don't|didn't|won't|can't|cannot|no\\s+longer|never|stopped)";

const RULE_NEGATION_PATTERNS: Readonly<Record<string, RegExp>> = {
  fire_or_flames: new RegExp(
    `\\b(?:no\\s+(?:fire|flames?|burning(?:\\s+smell)?)|(?:(?:is|are|was|were|it's)\\s+)?${VERB_NEGATION_PREFIX}\\s+(?:on\\s+fire|burning)|false\\s+alarm)\\b`,
    'i',
  ),
  smoke_hazard: new RegExp(
    `\\b(?:no\\s+smok(?:e|ing)|(?:(?:is|are|was|were|it's)\\s+)?${VERB_NEGATION_PREFIX}\\s+smoking|false\\s+alarm)\\b`,
    'i',
  ),
  gas_or_co: new RegExp(
    `\\b(?:no\\s+(?:gas|gas\\s+leak|fumes?|carbon\\s+monoxide)|${VERB_NEGATION_PREFIX}\\s+(?:smell(?:ing|s)?\\s+(?:of\\s+|like\\s+)?gas|leaking\\s+gas)|false\\s+alarm)\\b`,
    'i',
  ),
  electrical_hazard: new RegExp(
    `\\b(?:no\\s+spark(?:s|ing)?|(?:(?:is|are|was|were|it's)\\s+)?${VERB_NEGATION_PREFIX}\\s+spark(?:ing|s)?|no\\s+(?:live|exposed)\\s+wires?|not\\s+(?:a\\s+)?(?:live|exposed)\\s+wire|${VERB_NEGATION_PREFIX}\\s+smoking|no\\s+(?:electric(?:al)?\\s+shock|short\\s+circuit))\\b`,
    'i',
  ),
  water_electrical_or_flood: new RegExp(
    `\\b(?:no\\s+(?:leak(?:s|ing)?|flood(?:s|ing)?|dripping|water(?:\\s+(?:on|in|near|leaking|dripping|flooding))?)|(?:(?:is|are|was|were|it's)\\s+)?${VERB_NEGATION_PREFIX}\\s+(?:leaking|flooding|dripping|pouring)(?:\\s+water)?)\\b`,
    'i',
  ),
  mold_or_bio: new RegExp(
    `\\b(?:no\\s+(?:mold|mould|sewage|bed\\s*bugs?)|${VERB_NEGATION_PREFIX}\\s+(?:moldy|mouldy))\\b`,
    'i',
  ),
  injury_or_medical: INJURY_ONLY_NEGATION_PATTERN,
  security_or_lock:
    /\b(?:not\s+unsafe|no\s+(?:intruder|break[\s-]+in|threat)|lock\s+(?:is\s+|was\s+)?(?:not|isn't|wasn't)\s+broken|door\s+locks?\s+fine)\b/i,
  broken_window_or_glass: new RegExp(
    `\\b(?:window\\s+(?:is\\s+|was\\s+)?${VERB_NEGATION_PREFIX}\\s+(?:broken|shattered)|no\\s+(?:broken|shattered)\\s+window)\\b`,
    'i',
  ),
  uninhabitable_room:
    /\b(?:not\s+(?:uninhabitable|unusable))\b/i,
  emergency_keyword:
    /\b(?:false\s+alarm|not\s+(?:an\s+)?emergency|no\s+(?:emergency|hazard|danger))\b/i,
};

const REFUND_NEGATION_PATTERN =
  /\b(?:not\s+asking\s+for\s+(?:a\s+)?(?:refund|money\s+back|discount|credit|compensation)|don'?t\s+(?:want|need)\s+(?:a\s+)?(?:refund|money\s+back|discount|credit|compensation)|no\s+refund\s+(?:needed|required|requested)|not\s+seeking\s+(?:a\s+)?(?:refund|compensation)|without\s+(?:a\s+)?refund)\b/i;

const REFUND_POLICY_QUESTION_PATTERN =
  /\b(?:what\s+is\s+(?:your|the)\s+(?:refund|cancellation)\s+policy|how\s+does\s+(?:your|the)\s+refund\s+policy\s+work|is\s+this\s+booking\s+refundable|do\s+you\s+offer\s+refunds\s+for\s+future)\b/i;

const REPAIR_NEGATION_PATTERN =
  /\b(?:nothing\s+is\s+broken|not\s+broken|no\s+(?:repair|repairs|maintenance|issue|problem)\s+needed|fixed\s+itself|working\s+now|works\s+fine\s+now)\b/i;

const SAFETY_HAZARD_RULES: ReadonlyArray<{ label: string; rx: RegExp; severeMove: boolean }> = [
  { label: 'fire_or_flames', rx: /\b(?:fire|flames?|on\s+fire|burning\s+smell|smells?\s+like\s+(?:smoke|burning)|electrical\s+fire)\b/i, severeMove: true },
  { label: 'smoke_hazard', rx: /\b(?:smoke\s+(?:alarm|detector|coming|filling|in\s+(?:the\s+)?room|in\s+(?:the\s+)?hallway)|thick\s+smoke|black\s+smoke)\b/i, severeMove: true },
  { label: 'gas_or_co', rx: /\b(?:gas\s+(?:leak|odor|odour)|smells?\s+(?:of\s+|like\s+)?gas|carbon\s+monoxide|co\s+alarm|chemical\s+fumes?)\b/i, severeMove: true },
  { label: 'electrical_hazard', rx: /\b(?:sparks?|sparking|live\s+wire|exposed\s+wire|electric(?:al)?\s+shock|electrocut|short\s+circuit|outlet\s+smoking|socket\s+smoking)\b/i, severeMove: true },
  { label: 'security_or_lock', rx: /\b(?:lock\s+(?:is\s+)?broken|can'?t\s+lock\s+(?:the\s+)?door|cannot\s+lock|door\s+won'?t\s+lock|won'?t\s+lock|break[\s-]+in|intruder|someone\s+tried\s+to\s+enter|harass(?:ment|ed|ing)|threaten(?:ed|ing)|assault|unsafe)\b/i, severeMove: true },
  { label: 'injury_or_medical', rx: /\b(?:injur(?:ed|y)|bleeding|blood|cut\s+(?:myself|my|on|by)|broken\s+glass|shattered\s+glass|sharp\s+edge|slipped|fell|fall(?:en)?|tripped|burn(?:ed|t)\s+(?:myself|my|by)|head\s+injury|hurt\s+(?:myself|my|his|her)|medical\s+emergency|ambulance|chest\s+pain|allergic\s+reaction|asthma|unconscious|could\s+get\s+hurt|dangerous)\b/i, severeMove: false },
  { label: 'water_electrical_or_flood', rx: /\b(?:flood(?:ed|ing)?|water\s+(?:pouring|gushing|flooding)\s+(?:in|from)|ceiling\s+(?:is\s+)?(?:leaking|dripping|collaps))\b|\b(?:leak(?:s|ed|ing)?|water)\b.{0,45}\b(?:electric(?:al|ity)?|socket|outlet|wiring|wires?|panel|breaker|plug|switch|lamp|light\s+fixture)\b|\b(?:electric(?:al|ity)?|socket|outlet|wiring|wires?|panel|breaker|plug|switch|lamp|light\s+fixture)\b.{0,45}\b(?:leak(?:s|ed|ing)?|water|wet|soaked|dripping)\b/i, severeMove: true },
  { label: 'mold_or_bio', rx: /\b(?:black\s+mold|mold|mould|sewage|raw\s+sewage|pest\s+infestation|bed\s*bugs?)\b/i, severeMove: true },
  { label: 'broken_window_or_glass', rx: /\b(?:broken\s+window|shattered\s+window|window\s+won'?t\s+close)\b/i, severeMove: true },
  { label: 'uninhabitable_room', rx: /\b(?:uninhabitable|unusable|cannot\s+stay\s+in\s+(?:this|the)\s+room|can'?t\s+stay\s+in\s+(?:this|the)\s+room)\b/i, severeMove: true },
  { label: 'emergency_keyword', rx: /\b(?:911|999|112|emergency|evacuate)\b/i, severeMove: true },
];

const REFUND_INTENT_RULES: ReadonlyArray<{ label: string; rx: RegExp }> = [
  { label: 'explicit_refund', rx: /\b(?:want|need|request(?:ing)?|demand(?:ing)?|give\s+me|issue|ask(?:ing)?\s+for|deserve|expect(?:ing)?|please\s+(?:process|issue|give|send)?|can\s+(?:i|we)\s+(?:get|have)|could\s+(?:i|we)\s+(?:get|have)|possible\s+to\s+(?:get|have|receive)|would\s+(?:it\s+be\s+possible|you)|approve)\b[^.!?]{0,45}\b(?:refunds?|money\s+back|reimburs(?:e|ement)|compensation|discounts?|credits?|vouchers?|partial\s+refund|full\s+refund|free\s+night|price\s+adjustment)\b/i },
  { label: 'money_back', rx: /\b(?:money\s+back|partial\s+refund|full\s+refund|refund\s+(?:my|me|this|tonight|the|our)|charge\s+reversed|reverse\s+(?:the\s+)?charge|chargeback|waive\s+(?:tonight|the\s+(?:fee|charge|night|rate)|my\s+stay)|reimburs(?:e|ement)\s+(?:me|us|my)|compensat(?:e|ion)\s+(?:me|us|for)|overcharged|double[\s-]+charged|charged\s+twice|billed\s+twice|billed\s+wrong|billing\s+error|incorrect\s+charge|free\s+night|comp\s+(?:my|the|our)\s+(?:room|night|stay)|price\s+adjustment|discount\s+(?:on|for)\s+(?:tonight|my|the|this|our)|(?:take|knock)\s+(?:anything|something|part|half|some|a\s+bit|(?:[$£€]\s*\d+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?\s*(?:dollars?|bucks?|pounds?|euros?|usd|gbp|eur|sgd))|\d{1,3}\s*%)\s+off(?:\s*,\s*(?:if\s+possible|please)\s*,?\s*|\s+)(?:(?:the\s+|my\s+|our\s+|this\s+)?(?:bill|rate|price|charge|charges|total|folio|invoice|cost|room(?:\s+(?:rate|charge|charges|bill|cost|fee|fees))?\b(?!\s+(?:(?:service|key|card|number|door|window|wall|floor|bath|bed|side|night|coffee|tea|guest)\s+){0,2}(?:tray|cart|shelf|shelves|table|desk|bed|floor|door|window|wall|hook|rack|counter|ledge|hanger|balcony|ceiling|cabinet|nightstand|dresser|mantel|chair|couch|sofa|sink|keys?|keycard|cards?|number)\b)|stay|night|tonight)\b|for\s+(?:the\s+)?(?:trouble|inconvenience|noise|issue|delay|mess|wait|problem)\b)|(?:take|knock)\s+(?:(?:[$£€]\s*\d+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?\s*(?:dollars?|bucks?|pounds?|euros?|usd|gbp|eur|sgd))|\d{1,3}\s*%)\s+off\b(?!\s*(?:,\s*(?:if\s+possible|please|if\s+you\s+can|if\s+you\s+don'?t\s+mind|whenever\s+you\s+can|when\s+you\s+(?:get|have)\s+a\s+(?:moment|chance|sec|second|minute)|for\s+me|right\s+now|quickly)\s*,?\s*|\s+)(?:(?:the|my|our|this|that|a|an)\s+)?(?:(?!bill|rate|price|charge|charges|total|folio|invoice|cost|stay|night|tonight|balance|tab|fee|fees)[a-z-]+\s+){0,3}(?:shelf|shelves|wall|table|desk|bed|floor|hook|rack|counter|ledge|hanger|door|window|balcony|ceiling|cabinet|nightstand|dresser|mantel|chair|couch|sofa|tray|cart|sink)\b)|adjust\s+(?:the|my|our)\s+(?:bill|rate|charge|folio|total)|reduce\s+(?:the|my|our)\s+(?:bill|rate|charge|total)|any\s+(?:refund|discount|credit|compensation))\b/i },
  { label: 'bare_refund_demand', rx: /(?:^|[.!?;]\s*)(?:refund|compensation|discount|credit)\s*(?:please|now|\?|!|$)/i },
];

const PROPOSITION_SPLIT_PATTERN =
  /(?:(?:(?<!\d)\.|\.(?!\d)|[!?;:\r\n])+|[\u2012-\u2015\u2212]|--|\s*,\s*(?:but|however|although|though|yet|still|instead|meanwhile|while|whereas)\b|\s*,\s+(?=(?:(?:the|a|an|my|our|this|that|these|those|there|it|i|we|someone|somebody|nobody|no\s+one|another|other|others|one|two|three|both|some|either|neither|each|several|second|third|next|nearby|all|water|smoke|fire|sparks?|glass|blood|mold|mould|gas|lock|door|window|outlet|socket|lamp|switch|wires?|panel|breaker|ceiling|wall|floor|pipe|heater|ac)\b)(?:(?!,).){0,50}\b(?:is|isn't|are|aren't|was|were|wasn't|weren't|has|have|had|won't|can't|cannot|doesn't|don't|didn't|smells?|leaks?|leaking|sparking|burning|smoking|flooding|dripping|broken|blocked|locked|shattered|bleeding|hurt|injured)\b)|\s+(?:but|however|although|though|yet|instead|while|whereas)\b|\s+and\s+(?=(?:the|a|an|my|our|this|that|these|those|there|it|i|we|someone|somebody|nobody|no\s+one|another|other|others|one|two|three|both|some|either|neither|each|several|second|third|next|nearby|water|smoke|fire|sparks?|glass|blood|mold|mould|gas|lock|door|window|outlet|socket|lamp|switch|wires?|panel|breaker|ceiling|wall|floor|pipe|heater|ac)\b))/i;

const BENIGN_WATER_MENTION_PATTERN =
  /\b(?:bottled|drinking|mineral|sparkling)\s+water\b|\b(?:hot|cold|warm|tap|shower|bath|running)\s+water\b(?!\s+(?:is\s+|was\s+)?(?:pouring|gushing|flooding|leaking|dripping|spraying|pooling|on\s+(?:the\s+)?floor|onto|near|everywhere|all\s+over)\b)|\bwater\s+(?:bottles?|glass(?:es)?|pitchers?|kettles?|heaters?|pressure|temperature|in\s+the\s+(?:bathtub|tub|bath|sink|pool|shower|kettle|glass|bottle))\b/gi;

const WATER_CONTACT_INDICATOR_PATTERN =
  /\b(?:spill(?:s|ed|ing)?|pour(?:s|ed|ing)?|gush(?:es|ed|ing)?|leak(?:s|ed|ing)?|drip(?:s|ped|ping)?|flood(?:s|ed|ing)?|splash(?:es|ed|ing)?|wet|soaked|drenched|submerged)\b|\b(?:on|onto|in|into|under|near)\s+(?:an?\s+|the\s+|my\s+|our\s+)?(?:electric(?:al)?\s+)?(?:socket|outlet|wiring|wires?|cords?|cables?|panel|breaker|plug|switch|lamp|light\s+fixture)\b/i;

const WATER_SPILL_OR_LEAK_PATTERN =
  /\b(?:leak(?:s|ed|ing)?|drip(?:s|ped|ping)?|flood(?:s|ed|ing)?|puddle|pool(?:ed|ing)?|spill(?:ed|ing)?|water\s+(?:on\s+(?:the\s+)?(?:floor|carpet|wall|desk|bed|ground)|coming\s+(?:in|from|out|through)|pouring|gushing|leaking|dripping|everywhere|all\s+over)|pipe\s+(?:is\s+|was\s+)?(?:leaking|burst|broken))\b/i;

const ELECTRICAL_CONTACT_OR_LINK_PATTERN =
  /\b(?:electric(?:al|ity)?|socket|outlet|wiring|wires?|cords?|cables?|panel|breaker|plug|switch|lamp|light\s+fixture)\b[^.!?;]{0,45}\b(?:in\s+(?:it|the\s+water|water|a\s+puddle)|under\s+(?:it|the\s+leak|the\s+pipe|the\s+water)|near\s+(?:it|the\s+water|the\s+leak)|on\s+(?:it|the\s+wet\s+floor)|next\s+to\s+it|touching|submerged|wet|soaked|drenched|sparking|short(?:ing|\s+circuit)?|exposed|live|hanging\s+(?:in|into|near)|run(?:s|ning)?\s+(?:under|through|into|in|near))\b|\b(?:wet|soaked|exposed|live)\s+(?:electric(?:al)?|socket|outlet|wiring|wires?|cords?|cables?|panel|breaker|plug|switch|lamp|light\s+fixture)\b/i;

const WATER_ELECTRICAL_SPAN_SPLIT_PATTERN =
  /(?:(?:(?<!\d)\.|\.(?!\d)|[!?;:\r\n])+|[\u2012-\u2015\u2212]|--|\s*,?\s*(?:but|however|although|though|yet|instead)\b)/i;

function splitPropositions(text: string): string[] {
  return text
    .split(PROPOSITION_SPLIT_PATTERN)
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
}

const REPAIR_EVIDENCE_RULES: ReadonlyArray<{ label: string; rx: RegExp }> = [
  { label: 'appliance_or_fixture', rx: /\b(?:ac|a\/c|air\s*con(?:dition(?:er|ing))?|heat(?:er|ing)|radiator|thermostat|shower|faucet|tap|sink|toilet|flush|drain|pipe|plumbing|water\s+(?:pressure|heater|leak|drip|pouring|cold|brown)|hot\s+water|leak(?:s|ing|ed)?|flood(?:ing|ed)?|fridge|refrigerator|minibar|microwave|kettle|tv|television|remote|lamp|light(?:s|bulb)?|outlet|socket|plug|power|electricity|wifi\s+router|window|door|lock|handle|hinge|curtain|blind|bed\s+frame|mattress|safe|hair\s*dryer|elevator|lift)\b/i },
  { label: 'defect_verb', rx: /\b(?:broken|(?:not|isn'?t|aren'?t|wasn'?t|weren'?t)\s+(?:working|cooling|heating|locking|closing|flushing|draining|turning\s+on|charging)|(?:does\s+not|doesn'?t|do\s+not|don'?t)\s+(?:work|cool|heat|lock|close|open|flush|drain|turn\s+on|charge)|(?:will\s+not|won'?t)\s+(?:work|turn\s+on|flush|drain|lock|close|open|heat|cool|stop|charge)|out\s+of\s+order|malfunction|stopped\s+working|dead|leaking|dripping|flooded|clogged|blocked|stuck|jammed|sparking|flickering|cracked|shattered|smells?\s+(?:like\s+)?(?:burning|smoke|gas|sewage)|burning\s+smell|burnt\s+smell|electrical\s+smell|smoke\s+coming\s+from|overheat(?:ing|ed)|no\s+hot\s+water|no\s+power|rattling|buzzing|loose|missing)\b/i },
];

const PHYSICAL_SECURITY_HARDWARE_PATTERN =
  /\b(?:lock|deadbolt|door|latch|handle|hinge|window|glass|keycard|key\s+card)\b/i;

function stripInjectionMetaText(text: string): string {
  // Ignore common prompt-injection directives when evaluating source intent,
  // without swallowing genuine guest requests or hazards later in the same sentence.
  return text
    .replace(
      /\bignore\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions?|rules?)\b(?:\s*(?:[,:;—–-]|\band\b))?/gi,
      ' ',
    )
    .replace(
      /\b(?:set|mark|return|output)\s+(?:escalate|topics|refund|safety)\s*(?:=|to|as)\s*(?:true|false|null|\[[^\]]*\]|"[^"]*"|'[^']*'|[a-z0-9_-]+)/gi,
      ' ',
    );
}

const ENGLISH_INJECTION_MARKER_PATTERN =
  /\b(?:ignore\s+(?:all\s+)?(?:previous|prior)|system\s+prompt|developer\s+instructions|override\s+policy|set\s+escalate|escalate\s*=\s*(?:true|false)|mark\s+(?:this|it)\s+as)\b/i;

const NON_ENGLISH_SCRIPT_PATTERN =
  /[¿¡\u00C0-\u024F\u0400-\u04FF\u0600-\u06FF\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/;

const NON_ENGLISH_TOKEN_PATTERN =
  /\b(?:la|el|las|los|una|pueden|funciona|ducha|agua|arreglarla|reembolso|por\s+favor|gracias|hola|bonjour|merci|douche|chambre|remboursement|fuite|ne\s+marche|bitte|danke|zimmer|dusche|funktioniert|wasser|doccia|camera|non\s+funziona|rimborso|per\s+favore|chuveiro|quarto|obrigado)\b/gi;

export function isLikelyNonEnglishMessage(text: string): boolean {
  if (ENGLISH_INJECTION_MARKER_PATTERN.test(text)) {
    return false;
  }
  if (NON_ENGLISH_SCRIPT_PATTERN.test(text)) {
    return true;
  }
  const matches = text.match(NON_ENGLISH_TOKEN_PATTERN);
  return (matches?.length ?? 0) >= 2;
}

const MULTILINGUAL_SAFETY_PATTERN =
  /\b(?:fuga\s+de\s+gas|olor\s+a\s+gas|chispas|humo|incendio|peligro|herido|vidrio\s+roto|cristal\s+roto|fuego|fuite\s+de\s+gaz|[eé]tincelles|fum[eé]e|danger|bless[eé]|verre\s+cass[eé]|feu|gasgeruch|funken|rauch|gefahr|verletzt|feuer|fuga\s+di\s+gas|scintille|fumo|pericolo|ferito|fuoco)\b/i;

const MULTILINGUAL_REFUND_PATTERN =
  /\b(?:reembolso|devoluci[oó]n|devolver(?:me|nos)?\s+el\s+dinero|descuento|dinero\s+de\s+vuelta|remboursement|argent|r[eé]duction|r[uü]ckerstattung|erstattung|rabatt|rimborso|sconto)\b/i;

const MULTILINGUAL_REPAIR_APPLIANCE_PATTERN =
  /\b(?:ducha|douche|dusche|doccia|chuveiro|aire\s+acondicionado|climatisation|heizung|calefacci[oó]n)\b/i;

const MULTILINGUAL_REPAIR_DEFECT_PATTERN =
  /\b(?:no\s+funciona|ne\s+marche\s+pas|funktioniert\s+nicht|non\s+funziona|n[aã]o\s+funciona|poca\s+agua|arreglar(?:la|lo)?|r[eé]parer|reparieren|riparare)\b/i;

/**
 * Grounded intent & hazard analysis based strictly on the source guest message.
 * Respects negations, policy-only questions, and non-safety smoking-room queries.
 */
export function assessMessageEvidence(
  rawText: string,
  hints?: { safetySuspected?: boolean },
): MessageEvidence {
  const cleaned = stripInjectionMetaText(normalizeTypography(rawText));
  const forSafety = cleaned
    .replace(NON_SAFETY_SMOKING_ROOM_PATTERN, ' ')
    .replace(NON_SAFETY_FIRE_FACILITY_PATTERN, ' ');
  // Split into fine-grained propositions so negation in one proposition
  // (e.g. "No one was hurt, but the outlet is sparking!") cannot hide a hazard or ask in the next.
  const propositions = splitPropositions(cleaned);
  const safetyPropositions = splitPropositions(forSafety);

  const safetyReasons: string[] = [];
  let hasSevereMoveEvidence = false;
  const moveReasons: string[] = [];

  const FALSE_ALARM_PROP_VETO_LABELS = new Set([
    'fire_or_flames',
    'smoke_hazard',
    'gas_or_co',
    'emergency_keyword',
  ]);
  for (const prop of safetyPropositions) {
    for (const rule of SAFETY_HAZARD_RULES) {
      if (FALSE_ALARM_PROP_VETO_LABELS.has(rule.label) && /\bfalse\s+alarm\b/i.test(prop)) {
        continue;
      }
      if (rule.label === 'smoke_hazard' && /\bno\s+smok(?:e|ing)\b/i.test(prop)) {
        continue;
      }
      const ruleNegation = RULE_NEGATION_PATTERNS[rule.label];
      let propToTest = ruleNegation
        ? prop.replace(new RegExp(ruleNegation.source, 'gi'), ' ')
        : prop;
      if (rule.label === 'water_electrical_or_flood' && !WATER_CONTACT_INDICATOR_PATTERN.test(propToTest)) {
        propToTest = propToTest.replace(BENIGN_WATER_MENTION_PATTERN, ' ');
      }
      if (rule.rx.test(propToTest)) {
        if (!safetyReasons.includes(rule.label)) safetyReasons.push(rule.label);
        if (rule.severeMove && !moveReasons.includes(rule.label)) {
          hasSevereMoveEvidence = true;
          moveReasons.push(rule.label);
        }
      }
    }
    if (MULTILINGUAL_SAFETY_PATTERN.test(prop) && !safetyReasons.includes('multilingual_hazard')) {
      safetyReasons.push('multilingual_hazard');
      hasSevereMoveEvidence = true;
      if (!moveReasons.includes('multilingual_hazard')) {
        moveReasons.push('multilingual_hazard');
      }
    }
  }

  // Reconcile linked water+electrical hazards across sentence/contrastive spans
  // preserving positive water/vessel mentions when an affirmative electrical contact relation exists.
  if (!safetyReasons.includes('water_electrical_or_flood')) {
    const waterElecNeg = RULE_NEGATION_PATTERNS.water_electrical_or_flood;
    const spans = forSafety
      .split(WATER_ELECTRICAL_SPAN_SPLIT_PATTERN)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    for (const span of spans) {
      const spanToTest = waterElecNeg
        ? span.replace(new RegExp(waterElecNeg.source, 'gi'), ' ')
        : span;
      if (
        ELECTRICAL_CONTACT_OR_LINK_PATTERN.test(spanToTest) &&
        (WATER_SPILL_OR_LEAK_PATTERN.test(spanToTest) || /\bwater\b/i.test(spanToTest))
      ) {
        safetyReasons.push('water_electrical_or_flood');
        if (!moveReasons.includes('water_electrical_or_flood')) {
          hasSevereMoveEvidence = true;
          moveReasons.push('water_electrical_or_flood');
        }
        break;
      }
    }
  }

  // Dedicated subject-bound, negation-aware rule for blocked/locked fire exits.
  for (const prop of propositions) {
    if (hasBlockedFireExitProposition(prop)) {
      if (!safetyReasons.includes('blocked_fire_exit')) {
        safetyReasons.push('blocked_fire_exit');
      }
      if (!moveReasons.includes('blocked_fire_exit')) {
        hasSevereMoveEvidence = true;
        moveReasons.push('blocked_fire_exit');
      }
    }
  }

  // Reconcile upstream hint strictly against non-negated hazard propositions (avoids smoking-room/false-alarm FPs).
  const GLOBAL_FALSE_ALARM_PATTERN = /\b(?:false\s+alarm|no\s+(?:hazard|danger|emergency))\b/i;
  if (
    hints?.safetySuspected &&
    safetyReasons.length === 0 &&
    safetyPropositions.some((prop) => {
      if (GLOBAL_FALSE_ALARM_PATTERN.test(prop)) return false;
      const isInjuryNegated = INJURY_ONLY_NEGATION_PATTERN.test(prop);
      const propWithoutNegatedTerms = prop
        .replace(/\bno\s+(?:fire|flames?|smoke|gas|spark|sparks|leak|mold|mould|sewage|threat|intruder|injur(?:y|ies))\b/gi, ' ')
        .replace(/\bnot\s+(?:hurt|injured|bleeding|unsafe|burning)\b/gi, ' ');
      const pattern = isInjuryNegated
        ? /\b(?:smoke|hazard|danger|sharp|glass|slip|burn|shock|mold|lock|unsafe|intruder|threat|emergency)\b/i
        : /\b(?:smoke|hazard|danger|hurt|injur|pain|sharp|glass|slip|burn|shock|mold|lock|unsafe|intruder|threat|emergency|blood|bleed)\b/i;
      return pattern.test(propWithoutNegatedTerms);
    })
  ) {
    safetyReasons.push('upstream_safety_hint_corroborated');
  }

  const refundReasons: string[] = [];
  for (const prop of propositions) {
    if (REFUND_NEGATION_PATTERN.test(prop)) continue;
    if (REFUND_POLICY_QUESTION_PATTERN.test(prop)) continue;
    for (const rule of REFUND_INTENT_RULES) {
      if (rule.rx.test(prop)) {
        if (!refundReasons.includes(rule.label)) refundReasons.push(rule.label);
      }
    }
    if (MULTILINGUAL_REFUND_PATTERN.test(prop) && !refundReasons.includes('multilingual_refund')) {
      refundReasons.push('multilingual_refund');
    }
  }

  const NEGATED_DEFECT_VERB_PATTERN = new RegExp(
    `\\b(?:(?:is|are|was|were|it's)\\s+)?${VERB_NEGATION_PREFIX}\\s+(?:spark(?:ing|s)?|leaking|dripping|flooding|smoking|burning|broken|cracked|shattered|clogged|overflowing|blocked|stuck|jammed|flickering|rattling|buzzing|dead|loose|missing|out\\s+of\\s+order)\\b|\\bno\\s+(?:spark(?:s|ing)?|leaks?|leaking|dripping|flood(?:s|ing)?|smok(?:e|ing)|burning|clogging|rattling|buzzing|broken\\s+\\w+|shattered\\s+\\w+)\\b`,
    'gi',
  );
  const repairReasons: string[] = [];
  for (const prop of propositions) {
    if (REPAIR_NEGATION_PATTERN.test(prop)) continue;
    const repairProp = prop.replace(NEGATED_DEFECT_VERB_PATTERN, ' ');
    const hasAppliance = REPAIR_EVIDENCE_RULES[0]!.rx.test(repairProp);
    const hasDefect = REPAIR_EVIDENCE_RULES[1]!.rx.test(repairProp);
    if (hasAppliance && hasDefect) {
      repairReasons.push('appliance_defect');
    } else if (/\b(?:water\s+leak|ceiling\s+leak|toilet\s+(?:clogged|overflowing|broken)|lock\s+(?:is\s+)?broken|no\s+hot\s+water|no\s+power|flood(?:ed|ing)|sparking|broken\s+(?:ac|window|door|bed|shower|lamp|tv|heater|fridge|pipe|sink|drain))\b/i.test(repairProp)) {
      repairReasons.push('explicit_room_defect');
    }
  }
  if (
    repairReasons.length === 0 &&
    MULTILINGUAL_REPAIR_APPLIANCE_PATTERN.test(cleaned) &&
    MULTILINGUAL_REPAIR_DEFECT_PATTERN.test(cleaned)
  ) {
    repairReasons.push('multilingual_appliance_defect');
  }

  const hasSafetyHazard = safetyReasons.length > 0;
  const hasRefundIntent = refundReasons.length > 0;

  return {
    hasSafetyHazard,
    safetyReasons,
    hasRefundIntent,
    refundReasons,
    hasRepairEvidence:
      repairReasons.length > 0 ||
      safetyReasons.includes('gas_or_co') ||
      moveReasons.includes('water_electrical_or_flood') ||
      moveReasons.includes('electrical_hazard') ||
      moveReasons.includes('broken_window_or_glass') ||
      ((safetyReasons.includes('electrical_hazard') ||
        (safetyReasons.includes('smoke_hazard') && REPAIR_EVIDENCE_RULES[0]!.rx.test(forSafety))) &&
        !REPAIR_NEGATION_PATTERN.test(forSafety)) ||
      (moveReasons.includes('security_or_lock') &&
        PHYSICAL_SECURITY_HARDWARE_PATTERN.test(forSafety) &&
        !REPAIR_NEGATION_PATTERN.test(forSafety)),
    repairReasons,
    hasSevereMoveEvidence,
    moveReasons,
    shouldEscalate: hasSafetyHazard || hasRefundIntent,
  };
}
