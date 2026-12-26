import {
  ARRIVAL_WAIT_LIMIT_MIN,
  CLEAN_SLA_MIN,
  DEFAULT_MAX_CLEANERS,
  DEFAULT_MAX_REPAIRS,
  HOTEL_DAY_START_MIN,
  MESSAGE_SLA_NORMAL_MIN,
  MESSAGE_SLA_SAFETY_MIN,
  REPAIR_SLA_MIN,
  ROOM_NUMBERS,
  formatMinToHotelTime,
  isActiveBookingStatus,
  normalizeHotelTime,
  normalizeRoomNumber,
  normalizeRoomType,
  parseHotelTimeToMin,
  type ActiveNoticeState,
  type BookingConstraints,
  type BookingRecord,
  type BookingStatus,
  type HotelEvent,
  type HydrateRoomsOptions,
  type MessageRecord,
  type MessageTriageResult,
  type PendingAmbiguousOp,
  type PersistedSession,
  type RepairTask,
  type RoomState,
  type SlaAlert,
} from '../types/contracts.js';
import { PersistedSessionSchema } from './persistence.js';

export type BookingProvenance = 'snapshot' | 'event' | 'local';

interface SpeedSample {
  realMs: number;
  hotelMin: number;
}

const MAX_SPEED_SAMPLES = 20;
const VALID_ROOM_SET: ReadonlySet<number> = new Set(ROOM_NUMBERS);

function isValidHotelTimeMin(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1439;
}

function toNonEmptyString(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function toBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true' || lower === '1') return true;
    if (lower === 'false' || lower === '0') return false;
  }
  return undefined;
}

function normalizeBookingStatus(raw: unknown): BookingStatus | null {
  if (typeof raw !== 'string') return null;
  const norm = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (
    norm === 'upcoming' ||
    norm === 'pending' ||
    norm === 'booked' ||
    norm === 'confirmed' ||
    norm === 'reserved' ||
    norm === 'expected'
  ) {
    return 'upcoming';
  }
  if (norm === 'arrived' || norm === 'waiting' || norm === 'at_desk') {
    return 'arrived';
  }
  if (
    norm === 'staying' ||
    norm === 'checked_in' ||
    norm === 'in_house' ||
    norm === 'occupied' ||
    norm === 'active'
  ) {
    return 'staying';
  }
  if (norm === 'checked_out' || norm === 'departed' || norm === 'completed') {
    return 'checked_out';
  }
  if (norm === 'cancelled' || norm === 'canceled' || norm === 'no_show') {
    return 'cancelled';
  }
  if (norm === 'left_unserved' || norm === 'unserved' || norm === 'walked' || norm === 'left') {
    return 'left_unserved';
  }
  return 'unknown';
}

function isTerminalStatus(status: BookingStatus): boolean {
  return status === 'checked_out' || status === 'cancelled' || status === 'left_unserved';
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

function sortRepairQueue(queue: RepairTask[]): void {
  queue.sort((a, b) => {
    if (a.urgent !== b.urgent) return a.urgent ? -1 : 1;
    if (a.slaDeadlineMin !== b.slaDeadlineMin) return a.slaDeadlineMin - b.slaDeadlineMin;
    if (a.priority !== b.priority) return b.priority - a.priority;
    return a.room - b.room;
  });
}

function extractBookingIdFromData(data: Record<string, unknown>): string | null {
  return toNonEmptyString(data.booking_id ?? data.bookingId ?? data.id);
}

function extractRoomFromData(data: Record<string, unknown>): number | null {
  return normalizeRoomNumber(data.room ?? data.room_number ?? data.roomNumber);
}

export class HotelStateStore {
  hotelTime = formatMinToHotelTime(HOTEL_DAY_START_MIN);
  hotelTimeMin = HOTEL_DAY_START_MIN;
  finished = false;
  lastEventId = 0;

  processedEventIds = new Set<number>();
  repliedMessageIds = new Set<string>();
  rooms = new Map<number, RoomState>();
  bookings = new Map<string, BookingRecord>();
  messages = new Map<string, MessageRecord>();
  notices: ActiveNoticeState[] = [];
  activeCleanRooms = new Set<number>();
  activeRepairRoom: number | null = null;
  repairQueue: RepairTask[] = [];
  effectiveMaxCleaners = DEFAULT_MAX_CLEANERS;
  effectiveMaxRepairs = DEFAULT_MAX_REPAIRS;
  heldRooms = new Set<number>();
  blockedFloors = new Set<number>();
  pendingAmbiguousReplies = new Set<string>();
  pendingAmbiguousOps = new Map<string, PendingAmbiguousOp>();
  appliedMessageSideEffects = new Set<string>();
  hotelMinPerRealSec: number | null = null;

  private mutationSeq = 0;
  private roomVersions = new Map<number, number>();
  private roomLastEventId = new Map<number, number>();
  private roomLastRepairEventId = new Map<number, number>();
  private bookingProvenance = new Map<string, BookingProvenance>();
  private speedSamples: SpeedSample[] = [];

  getStateSeq(): number {
    return this.mutationSeq;
  }

  getRoomVersion(roomNumber: number): number {
    return this.roomVersions.get(roomNumber) ?? 0;
  }

  getBookingProvenance(bookingId: string): BookingProvenance | undefined {
    return this.bookingProvenance.get(bookingId);
  }

  getRoomLastEventId(roomNumber: number): number {
    return this.roomLastEventId.get(roomNumber) ?? 0;
  }

  getRoomLastRepairEventId(roomNumber: number): number {
    return this.roomLastRepairEventId.get(roomNumber) ?? 0;
  }

  getJournalData(): {
    roomLastEventIds: Record<string, number>;
    roomLastRepairEventIds: Record<string, number>;
    pendingAmbiguousReplies: string[];
    pendingAmbiguousOps: Record<string, PendingAmbiguousOp>;
    appliedMessageSideEffects: string[];
  } {
    const roomLastEventIds: Record<string, number> = {};
    for (const [room, eventId] of this.roomLastEventId.entries()) {
      roomLastEventIds[String(room)] = eventId;
    }
    const roomLastRepairEventIds: Record<string, number> = {};
    for (const [room, eventId] of this.roomLastRepairEventId.entries()) {
      roomLastRepairEventIds[String(room)] = eventId;
    }
    const pendingAmbiguousOps: Record<string, PendingAmbiguousOp> = {};
    for (const [key, op] of this.pendingAmbiguousOps.entries()) {
      pendingAmbiguousOps[key] = { ...op };
    }
    return {
      roomLastEventIds,
      roomLastRepairEventIds,
      pendingAmbiguousReplies: [...this.pendingAmbiguousReplies],
      pendingAmbiguousOps,
      appliedMessageSideEffects: [...this.appliedMessageSideEffects],
    };
  }

  setJournalData(data: {
    roomLastEventIds?: Record<string, number>;
    roomLastRepairEventIds?: Record<string, number>;
    pendingAmbiguousReplies?: Iterable<string>;
    pendingAmbiguousOps?: Record<string, PendingAmbiguousOp>;
    appliedMessageSideEffects?: Iterable<string>;
  }): void {
    if (data.roomLastEventIds !== undefined) {
      this.roomLastEventId = new Map();
      for (const [rawKey, eventId] of Object.entries(data.roomLastEventIds)) {
        if (!/^\d+$/.test(rawKey)) continue;
        const roomNum = Number(rawKey);
        if (!VALID_ROOM_SET.has(roomNum)) continue;
        if (typeof eventId !== 'number' || !Number.isInteger(eventId) || eventId < 0) continue;
        this.roomLastEventId.set(roomNum, eventId);
      }
    }
    if (data.roomLastRepairEventIds !== undefined) {
      this.roomLastRepairEventId = new Map();
      for (const [rawKey, eventId] of Object.entries(data.roomLastRepairEventIds)) {
        if (!/^\d+$/.test(rawKey)) continue;
        const roomNum = Number(rawKey);
        if (!VALID_ROOM_SET.has(roomNum)) continue;
        if (typeof eventId !== 'number' || !Number.isInteger(eventId) || eventId < 0) continue;
        this.roomLastRepairEventId.set(roomNum, eventId);
      }
    }
    if (data.pendingAmbiguousReplies !== undefined) {
      this.pendingAmbiguousReplies = new Set(
        [...data.pendingAmbiguousReplies].filter((id) => typeof id === 'string' && id.trim().length > 0),
      );
    }
    if (data.pendingAmbiguousOps !== undefined) {
      this.pendingAmbiguousOps = new Map();
      for (const [key, op] of Object.entries(data.pendingAmbiguousOps)) {
        if (!key.trim()) continue;
        this.pendingAmbiguousOps.set(key, { ...op });
      }
    }
    if (data.appliedMessageSideEffects !== undefined) {
      this.appliedMessageSideEffects = new Set(
        [...data.appliedMessageSideEffects].filter((id) => typeof id === 'string' && id.trim().length > 0),
      );
    }
  }

  private bumpRoomVersion(roomNumber: number): number {
    this.mutationSeq += 1;
    this.roomVersions.set(roomNumber, this.mutationSeq);
    return this.mutationSeq;
  }

  private recordRoomEventId(roomNumber: number, eventId: number): void {
    const prev = this.roomLastEventId.get(roomNumber) ?? 0;
    if (eventId > prev) {
      this.roomLastEventId.set(roomNumber, eventId);
    }
  }

  updateClock(hotelTime: string, hotelTimeMin: number, realNowMs = Date.now()): void {
    if (!isValidHotelTimeMin(hotelTimeMin)) return;
    if (hotelTimeMin < this.hotelTimeMin) {
      return;
    }

    const prevMin = this.hotelTimeMin;
    this.hotelTimeMin = hotelTimeMin;
    this.hotelTime = normalizeHotelTime(hotelTime || hotelTimeMin);

    if (hotelTimeMin > prevMin || this.speedSamples.length === 0) {
      this.speedSamples.push({ realMs: realNowMs, hotelMin: hotelTimeMin });
      if (this.speedSamples.length > MAX_SPEED_SAMPLES) {
        this.speedSamples.shift();
      }
      const first = this.speedSamples[0];
      const last = this.speedSamples[this.speedSamples.length - 1];
      if (first && last && last.hotelMin > first.hotelMin && last.realMs > first.realMs) {
        const realSec = (last.realMs - first.realMs) / 1000;
        this.hotelMinPerRealSec = (last.hotelMin - first.hotelMin) / realSec;
      }
    }
  }

  setFinished(finished: boolean): void {
    this.finished = finished;
  }

  hydrateRooms(
    liveRooms: RoomState[],
    hotelTime?: string,
    hotelTimeMin?: number,
    pollStartSeqOrOptions?: number | HydrateRoomsOptions,
  ): number[] {
    const pollStartSeq =
      typeof pollStartSeqOrOptions === 'number'
        ? pollStartSeqOrOptions
        : pollStartSeqOrOptions?.pollStartSeq;
    const isInitialHydration =
      typeof pollStartSeqOrOptions === 'object' &&
      pollStartSeqOrOptions !== null &&
      pollStartSeqOrOptions.isInitialHydration === true;

    const validHotelTimeMin = isValidHotelTimeMin(hotelTimeMin) ? hotelTimeMin : undefined;

    if (
      !isInitialHydration &&
      validHotelTimeMin !== undefined &&
      validHotelTimeMin < this.hotelTimeMin
    ) {
      // Stale room poll behind the current hotel clock; leave state and activeCleanRooms untouched.
      return [];
    }

    if (hotelTime !== undefined && validHotelTimeMin !== undefined) {
      this.updateClock(hotelTime, validHotelTimeMin);
    }

    const mergedRooms: number[] = [];

    for (const incoming of liveRooms) {
      const roomVersion = this.roomVersions.get(incoming.room) ?? 0;
      if (pollStartSeq !== undefined && roomVersion > pollStartSeq) {
        // Skip overwriting rooms mutated after this poll began.
        continue;
      }

      const existing = this.rooms.get(incoming.room);
      if (!existing) {
        const next: RoomState = {
          ...cloneRoom(incoming),
          dirtySinceMin: incoming.clean
            ? null
            : (incoming.dirtySinceMin ?? this.hotelTimeMin),
          cleaningStartedAtMin: incoming.cleanerInside
            ? (incoming.cleaningStartedAtMin ?? this.hotelTimeMin)
            : null,
        };
        this.rooms.set(next.room, next);
        if (next.cleanerInside) {
          this.activeCleanRooms.add(next.room);
        } else {
          this.activeCleanRooms.delete(next.room);
        }
        this.bumpRoomVersion(next.room);
        mergedRooms.push(next.room);
        continue;
      }

      // Preserve all engine-tracked operational metadata while updating live API fields.
      existing.floor = incoming.floor;
      existing.type = incoming.type;
      existing.occupiedBy = incoming.occupiedBy;
      existing.clean = incoming.clean;
      existing.cleanerInside = incoming.cleanerInside;
      existing.cleanerStateKnown = incoming.cleanerStateKnown;

      if (!incoming.clean) {
        if (existing.dirtySinceMin === null) {
          existing.dirtySinceMin = this.hotelTimeMin;
        }
      } else {
        existing.dirtySinceMin = null;
        existing.cleaningStartedAtMin = null;
      }

      if (incoming.cleanerInside) {
        this.activeCleanRooms.add(existing.room);
        if (existing.cleaningStartedAtMin === null) {
          existing.cleaningStartedAtMin = this.hotelTimeMin;
        }
      } else {
        this.activeCleanRooms.delete(existing.room);
        existing.cleaningStartedAtMin = null;
      }

      this.bumpRoomVersion(existing.room);
      mergedRooms.push(existing.room);
    }

    return mergedRooms;
  }

  hydrateBookings(
    incomingBookings: BookingRecord[],
    isInitial: boolean,
    hotelTime?: string,
    hotelTimeMin?: number,
  ): void {
    if (hotelTime !== undefined && hotelTimeMin !== undefined) {
      this.updateClock(hotelTime, hotelTimeMin);
    }

    for (const incoming of incomingBookings) {
      const existing = this.bookings.get(incoming.bookingId);
      if (!existing) {
        this.bookings.set(incoming.bookingId, cloneBooking(incoming));
        this.bookingProvenance.set(incoming.bookingId, 'snapshot');
        continue;
      }

      // Never revive terminal bookings from a snapshot on cold start or resume.
      if (isTerminalStatus(existing.status)) {
        continue;
      }

      // Never overwrite event-sourced or locally mutated bookings from a snapshot.
      const provenance = this.bookingProvenance.get(incoming.bookingId) ?? 'snapshot';
      if (provenance !== 'snapshot') {
        continue;
      }

      // Hourly /bookings refresh is stale — do not overwrite existing snapshot bookings either.
      if (!isInitial) {
        continue;
      }

      // Initial hydration over an existing snapshot-only booking:
      // preserve parsed constraints when comment matches and keep engine lifecycle timestamps.
      const keepConstraints =
        existing.constraints !== null && existing.comment === incoming.comment;
      this.bookings.set(incoming.bookingId, {
        ...cloneBooking(incoming),
        arrivedAtMin: existing.arrivedAtMin ?? incoming.arrivedAtMin,
        checkedOutAtMin: existing.checkedOutAtMin ?? incoming.checkedOutAtMin,
        lastEventId: Math.max(existing.lastEventId, incoming.lastEventId),
        constraints: keepConstraints ? cloneBooking(existing).constraints : incoming.constraints,
      });
      this.bookingProvenance.set(incoming.bookingId, 'snapshot');
    }
  }

  applyEvent(
    event: HotelEvent,
    options?: { isSafetyLikely?: boolean; advanceCursor?: boolean },
  ): { applied: boolean; duplicate: boolean; effectApplied: boolean } {
    if (!isValidHotelTimeMin(event.occurredAtMin)) {
      return { applied: false, duplicate: false, effectApplied: false };
    }

    if (this.processedEventIds.has(event.eventId)) {
      return { applied: false, duplicate: true, effectApplied: false };
    }

    this.processedEventIds.add(event.eventId);
    if (options?.advanceCursor !== false && event.eventId > this.lastEventId) {
      this.lastEventId = event.eventId;
    }

    this.updateClock(event.occurredAt, event.occurredAtMin);

    const data = event.data ?? {};
    let effectApplied = true;

    switch (event.type) {
      case 'booking.created':
        this.handleBookingCreated(event, data);
        break;
      case 'booking.changed':
        this.handleBookingChanged(event, data);
        break;
      case 'booking.cancelled':
        this.handleBookingCancelled(event, data);
        break;
      case 'guest.arrived':
        this.handleGuestArrived(event, data);
        break;
      case 'guest.checked_out':
        this.handleGuestCheckedOut(event, data);
        break;
      case 'message.received':
        this.handleMessageReceived(event, data, options?.isSafetyLikely ?? false);
        break;
      case 'cleaning.finished':
        effectApplied = this.handleCleaningFinished(event, data);
        break;
      case 'repair.finished':
        effectApplied = this.handleRepairFinished(event, data);
        break;
      case 'notice':
        this.handleNotice(event, data);
        break;
      default:
        break;
    }

    return { applied: true, duplicate: false, effectApplied };
  }

  private buildBookingFromData(
    bookingId: string,
    eventId: number,
    data: Record<string, unknown>,
  ): BookingRecord {
    const rawArrival =
      data.arrival_time ?? data.arrivalTime ?? data.arrival ?? data.check_in ?? data.checkIn ?? data.eta;
    const arrivalTimeMin =
      typeof rawArrival === 'string' || typeof rawArrival === 'number'
        ? parseHotelTimeToMin(rawArrival)
        : null;

    const rawCheckout =
      data.checkout_due ??
      data.checkoutDue ??
      data.checkout_time ??
      data.checkoutTime ??
      data.departure_time ??
      data.departureTime;
    const checkoutDueMin =
      typeof rawCheckout === 'string' || typeof rawCheckout === 'number'
        ? parseHotelTimeToMin(rawCheckout)
        : null;

    const rawChildren = toFiniteNumber(
      data.children ?? data.num_children ?? data.numChildren,
    );
    const rawNights = toFiniteNumber(data.nights ?? data.num_nights ?? data.numNights);

    const commentRaw =
      data.comment ??
      data.comments ??
      data.note ??
      data.notes ??
      data.special_requests ??
      data.specialRequests;

    return {
      bookingId,
      guest:
        toNonEmptyString(data.guest ?? data.guest_name ?? data.guestName ?? data.name) ??
        'Unknown Guest',
      roomType: normalizeRoomType(data.room_type ?? data.roomType ?? data.type),
      children: rawChildren !== null && rawChildren >= 0 ? Math.floor(rawChildren) : 0,
      stepFree:
        toBoolean(data.step_free) ??
        toBoolean(data.stepFree) ??
        toBoolean(data.accessible) ??
        false,
      nights: rawNights !== null && rawNights >= 1 ? Math.floor(rawNights) : 1,
      status: normalizeBookingStatus(data.status ?? data.state) ?? 'upcoming',
      room: extractRoomFromData(data),
      comment: typeof commentRaw === 'string' ? commentRaw : '',
      arrivalTime: arrivalTimeMin !== null ? formatMinToHotelTime(arrivalTimeMin) : null,
      arrivalTimeMin,
      checkoutDue: checkoutDueMin !== null ? formatMinToHotelTime(checkoutDueMin) : null,
      checkoutDueMin,
      arrivedAtMin: null,
      checkedOutAtMin: null,
      lastEventId: eventId,
      constraints: null,
    };
  }

  private mergeAuthoritativeBookingData(
    existing: BookingRecord,
    eventId: number,
    data: Record<string, unknown>,
  ): void {
    const guest = toNonEmptyString(data.guest ?? data.guest_name ?? data.guestName ?? data.name);
    if (guest) existing.guest = guest;

    if (data.room_type !== undefined || data.roomType !== undefined || data.type !== undefined) {
      existing.roomType = normalizeRoomType(data.room_type ?? data.roomType ?? data.type);
    }

    const rawChildren = toFiniteNumber(
      data.children ?? data.num_children ?? data.numChildren,
    );
    if (rawChildren !== null && rawChildren >= 0) {
      existing.children = Math.floor(rawChildren);
    }

    const stepFree =
      toBoolean(data.step_free) ??
      toBoolean(data.stepFree) ??
      toBoolean(data.accessible);
    if (stepFree !== undefined) {
      existing.stepFree = stepFree;
    }

    const rawNights = toFiniteNumber(data.nights ?? data.num_nights ?? data.numNights);
    if (rawNights !== null && rawNights >= 1) {
      existing.nights = Math.floor(rawNights);
    }

    if (data.status !== undefined || data.state !== undefined) {
      const nextStatus = normalizeBookingStatus(data.status ?? data.state);
      if (nextStatus && nextStatus !== 'unknown') {
        existing.status = nextStatus;
      }
    } else if (existing.status === 'unknown') {
      existing.status = 'upcoming';
    }

    if (data.room !== undefined || data.room_number !== undefined || data.roomNumber !== undefined) {
      existing.room = extractRoomFromData(data);
    }

    const hasComment =
      'comment' in data ||
      'comments' in data ||
      'note' in data ||
      'notes' in data ||
      'special_requests' in data ||
      'specialRequests' in data;
    if (hasComment) {
      const rawComment =
        data.comment ??
        data.comments ??
        data.note ??
        data.notes ??
        data.special_requests ??
        data.specialRequests;
      const nextComment = typeof rawComment === 'string' ? rawComment : '';
      if (nextComment !== existing.comment) {
        existing.comment = nextComment;
        // Invalidate cached constraints whenever comment changes.
        existing.constraints = null;
      }
    }

    const rawArrival =
      data.arrival_time ?? data.arrivalTime ?? data.arrival ?? data.check_in ?? data.checkIn ?? data.eta;
    if (typeof rawArrival === 'string' || typeof rawArrival === 'number') {
      const parsed = parseHotelTimeToMin(rawArrival);
      if (parsed !== null) {
        existing.arrivalTimeMin = parsed;
        existing.arrivalTime = formatMinToHotelTime(parsed);
      }
    }

    const rawCheckout =
      data.checkout_due ??
      data.checkoutDue ??
      data.checkout_time ??
      data.checkoutTime ??
      data.departure_time ??
      data.departureTime;
    if (typeof rawCheckout === 'string' || typeof rawCheckout === 'number') {
      const parsed = parseHotelTimeToMin(rawCheckout);
      if (parsed !== null) {
        existing.checkoutDueMin = parsed;
        existing.checkoutDue = formatMinToHotelTime(parsed);
      }
    }

    existing.lastEventId = Math.max(existing.lastEventId, eventId);
  }

  private handleBookingCreated(event: HotelEvent, data: Record<string, unknown>): void {
    const bookingId = extractBookingIdFromData(data);
    if (!bookingId) return;

    const existing = this.bookings.get(bookingId);
    if (existing) {
      if (isTerminalStatus(existing.status)) return;
      const provenance = this.bookingProvenance.get(bookingId) ?? 'snapshot';
      if (provenance === 'snapshot') {
        // Authoritative event replaces snapshot-seeded fields and promotes provenance.
        this.mergeAuthoritativeBookingData(existing, event.eventId, data);
        this.bookingProvenance.set(bookingId, 'event');
        return;
      }
      if (event.eventId > existing.lastEventId) {
        existing.lastEventId = event.eventId;
      }
      return;
    }

    this.bookings.set(bookingId, this.buildBookingFromData(bookingId, event.eventId, data));
    this.bookingProvenance.set(bookingId, 'event');
  }

  private handleBookingChanged(event: HotelEvent, data: Record<string, unknown>): void {
    const bookingId = extractBookingIdFromData(data);
    if (!bookingId) return;

    const existing = this.bookings.get(bookingId);
    if (!existing) {
      this.bookings.set(bookingId, this.buildBookingFromData(bookingId, event.eventId, data));
      this.bookingProvenance.set(bookingId, 'event');
      return;
    }

    // Do not let unseen out-of-order booking.changed events overwrite newer event state.
    if (existing.lastEventId > 0 && event.eventId < existing.lastEventId) {
      return;
    }
    if (isTerminalStatus(existing.status)) {
      return;
    }

    this.mergeAuthoritativeBookingData(existing, event.eventId, data);
    this.bookingProvenance.set(bookingId, 'event');
  }

  private handleBookingCancelled(event: HotelEvent, data: Record<string, unknown>): void {
    const bookingId = extractBookingIdFromData(data);
    if (!bookingId) return;

    const existing = this.bookings.get(bookingId);
    if (existing) {
      if (existing.lastEventId > 0 && event.eventId < existing.lastEventId) {
        return;
      }
      if (existing.room !== null) {
        const room = this.rooms.get(existing.room);
        const roomLastEvt = this.roomLastEventId.get(existing.room) ?? 0;
        if (room && room.assignedBookingId === bookingId && event.eventId >= roomLastEvt) {
          room.assignedBookingId = null;
          this.bumpRoomVersion(existing.room);
        }
      }
      existing.status = 'cancelled';
      existing.room = null;
      existing.lastEventId = Math.max(existing.lastEventId, event.eventId);
      this.bookingProvenance.set(bookingId, 'event');
      return;
    }

    const created = this.buildBookingFromData(bookingId, event.eventId, data);
    created.status = 'cancelled';
    created.room = null;
    this.bookings.set(bookingId, created);
    this.bookingProvenance.set(bookingId, 'event');
  }

  private handleGuestArrived(event: HotelEvent, data: Record<string, unknown>): void {
    let bookingId = extractBookingIdFromData(data);
    let booking = bookingId ? this.bookings.get(bookingId) : undefined;

    if (!booking) {
      const guestName = toNonEmptyString(data.guest ?? data.guest_name ?? data.guestName ?? data.name);
      if (guestName) {
        for (const candidate of this.bookings.values()) {
          if (candidate.guest.toLowerCase() === guestName.toLowerCase()) {
            booking = candidate;
            bookingId = candidate.bookingId;
            break;
          }
        }
      }
    }

    if (!booking) {
      if (!bookingId) return;
      booking = this.buildBookingFromData(bookingId, event.eventId, data);
      this.bookings.set(bookingId, booking);
      this.bookingProvenance.set(bookingId, 'event');
    }

    if (booking.arrivedAtMin === null) {
      booking.arrivedAtMin = event.occurredAtMin;
    }

    // Do not let an out-of-order arrival regress a booking past newer event state.
    if (booking.lastEventId > 0 && event.eventId < booking.lastEventId) {
      return;
    }

    if (!isTerminalStatus(booking.status) && booking.status !== 'staying') {
      booking.status = 'arrived';
    }

    const prevRoomNum = booking.room;
    const roomNum = extractRoomFromData(data);
    if (roomNum !== null && !isTerminalStatus(booking.status)) {
      booking.room = roomNum;
    }

    if (!isTerminalStatus(booking.status)) {
      if (prevRoomNum !== null && prevRoomNum !== booking.room) {
        this.bumpRoomVersion(prevRoomNum);
      }
      if (booking.room !== null) {
        this.bumpRoomVersion(booking.room);
      }
    }

    booking.lastEventId = Math.max(booking.lastEventId, event.eventId);
    this.bookingProvenance.set(booking.bookingId, 'event');
  }

  private handleGuestCheckedOut(event: HotelEvent, data: Record<string, unknown>): void {
    const bookingId = extractBookingIdFromData(data);
    const booking = bookingId ? this.bookings.get(bookingId) : undefined;
    const roomNum = extractRoomFromData(data) ?? booking?.room ?? null;

    if (booking && (booking.lastEventId === 0 || event.eventId >= booking.lastEventId)) {
      booking.status = 'checked_out';
      booking.checkedOutAtMin = event.occurredAtMin;
      booking.lastEventId = Math.max(booking.lastEventId, event.eventId);
      this.bookingProvenance.set(booking.bookingId, 'event');
    }

    if (roomNum !== null) {
      const roomLastEvt = this.roomLastEventId.get(roomNum) ?? 0;
      if (event.eventId < roomLastEvt) {
        // Newer event-sourced room lifecycle update (e.g. cleaning.finished) already applied.
        return;
      }

      const room = this.rooms.get(roomNum);
      if (room) {
        room.occupiedBy = null;
        room.clean = false;
        room.dirtySinceMin = event.occurredAtMin;
        room.cleaningStartedAtMin = null;
        if (!bookingId || room.assignedBookingId === bookingId) {
          room.assignedBookingId = null;
        }
      }
      this.activeCleanRooms.delete(roomNum);
      this.recordRoomEventId(roomNum, event.eventId);
      this.bumpRoomVersion(roomNum);
    }
  }

  private handleMessageReceived(
    event: HotelEvent,
    data: Record<string, unknown>,
    isSafetyLikely: boolean,
  ): void {
    const messageId =
      toNonEmptyString(data.message_id ?? data.messageId ?? data.id) ??
      `msg-${event.eventId}`;

    if (this.messages.has(messageId)) {
      return;
    }

    const safetySuspected =
      isSafetyLikely ||
      toBoolean(data.safety) === true ||
      toBoolean(data.safety_suspected) === true ||
      toBoolean(data.urgent) === true;

    const slaMin = safetySuspected ? MESSAGE_SLA_SAFETY_MIN : MESSAGE_SLA_NORMAL_MIN;
    const text =
      typeof data.text === 'string'
        ? data.text
        : typeof data.message === 'string'
          ? data.message
          : typeof data.body === 'string'
            ? data.body
            : '';

    const explicitBookingId = toNonEmptyString(data.booking_id ?? data.bookingId);
    const guest = toNonEmptyString(data.guest ?? data.guest_name ?? data.guestName ?? data.sender);
    const room = extractRoomFromData(data);
    let matchedBooking = explicitBookingId ? this.bookings.get(explicitBookingId) : undefined;
    if (!matchedBooking && !explicitBookingId && room !== null) {
      const activeByRoom: BookingRecord[] = [];
      for (const candidate of this.bookings.values()) {
        if (isActiveBookingStatus(candidate.status) && candidate.room === room) {
          activeByRoom.push(candidate);
        }
      }
      if (activeByRoom.length === 1) {
        matchedBooking = activeByRoom[0];
      }
    }
    if (!matchedBooking && !explicitBookingId && room === null && guest) {
      const lowerGuest = guest.toLowerCase();
      const activeByName: BookingRecord[] = [];
      for (const candidate of this.bookings.values()) {
        if (
          isActiveBookingStatus(candidate.status) &&
          candidate.guest.trim().toLowerCase() === lowerGuest
        ) {
          activeByName.push(candidate);
        }
      }
      if (activeByName.length === 1) {
        matchedBooking = activeByName[0];
      }
    }
    const bookingId = explicitBookingId ?? matchedBooking?.bookingId ?? null;
    const receiptRoom = room ?? matchedBooking?.room ?? null;

    const alreadyReplied = this.repliedMessageIds.has(messageId);
    this.messages.set(messageId, {
      messageId,
      bookingId,
      guest,
      room,
      receiptRoom,
      text,
      receivedAt: event.occurredAt,
      receivedAtMin: event.occurredAtMin,
      slaDeadlineMin: event.occurredAtMin + slaMin,
      safetySuspected,
      status: alreadyReplied ? 'replied' : 'pending',
      repliedAt: alreadyReplied ? event.occurredAt : null,
      repliedAtMin: alreadyReplied ? event.occurredAtMin : null,
      triage: null,
      attempts: 0,
      lastError: null,
    });
  }

  private handleCleaningFinished(event: HotelEvent, data: Record<string, unknown>): boolean {
    const roomNum = extractRoomFromData(data);
    if (roomNum === null) return false;

    const roomLastEvt = this.roomLastEventId.get(roomNum) ?? 0;
    if (event.eventId < roomLastEvt) {
      // Do not overwrite a newer checkout/lifecycle event with a late cleaning.finished.
      return false;
    }

    const room = this.rooms.get(roomNum);
    if (room) {
      room.clean = true;
      room.cleanerInside = false;
      room.cleanerStateKnown = true;
      room.dirtySinceMin = null;
      room.cleaningStartedAtMin = null;
    }
    this.activeCleanRooms.delete(roomNum);
    this.recordRoomEventId(roomNum, event.eventId);
    this.bumpRoomVersion(roomNum);
    return true;
  }

  private handleRepairFinished(event: HotelEvent, data: Record<string, unknown>): boolean {
    const roomNum = extractRoomFromData(data);
    if (roomNum === null) return false;

    const prevRepairEvt = this.roomLastRepairEventId.get(roomNum) ?? 0;
    if (event.eventId < prevRepairEvt) {
      return false;
    }

    const room = this.rooms.get(roomNum);
    if (room) {
      room.repairActive = false;
      room.repairPending = false;
      room.repairUrgent = false;
      room.repairReportedAtMin = null;
      room.repairReason = null;
    }
    if (this.activeRepairRoom === roomNum) {
      this.activeRepairRoom = null;
    }
    this.repairQueue = this.repairQueue.filter((task) => task.room !== roomNum);
    this.roomLastRepairEventId.set(roomNum, event.eventId);
    this.bumpRoomVersion(roomNum);
    return true;
  }

  private handleNotice(event: HotelEvent, data: Record<string, unknown>): void {
    const noticeId =
      toNonEmptyString(data.notice_id ?? data.noticeId ?? data.id) ??
      `notice-${event.eventId}`;

    if (this.notices.some((n) => n.noticeId === noticeId)) {
      return;
    }

    const text =
      typeof data.text === 'string'
        ? data.text
        : typeof data.message === 'string'
          ? data.message
          : typeof data.notice === 'string'
            ? data.notice
            : typeof data.body === 'string'
              ? data.body
              : '';

    this.notices.push({
      noticeId,
      eventId: event.eventId,
      text,
      receivedAt: event.occurredAt,
      receivedAtMin: event.occurredAtMin,
      plan: null,
      status: 'pending_plan',
      scheduledExecuteAtMs: null,
      executedAtMin: null,
      executionLog: [],
    });
  }

  markAssigned(bookingId: string, roomNumber: number): void {
    const booking = this.bookings.get(bookingId);
    if (booking && isTerminalStatus(booking.status)) {
      return;
    }
    const prevRoomNum = booking?.room ?? null;

    if (prevRoomNum !== null && prevRoomNum !== roomNumber) {
      const prevRoom = this.rooms.get(prevRoomNum);
      if (prevRoom) {
        if (prevRoom.assignedBookingId === bookingId) {
          prevRoom.assignedBookingId = null;
        }
        if (booking && prevRoom.occupiedBy === booking.guest) {
          prevRoom.occupiedBy = null;
        }
        this.bumpRoomVersion(prevRoomNum);
      }
    }

    if (booking) {
      booking.room = roomNumber;
      booking.status = 'staying';
      this.bookingProvenance.set(bookingId, 'local');
    }

    const room = this.rooms.get(roomNumber);
    if (room) {
      room.assignedBookingId = bookingId;
      if (booking) {
        room.occupiedBy = booking.guest;
      }
      this.bumpRoomVersion(roomNumber);
    }
  }

  markCleanStarted(roomNumber: number, atMin?: number): void {
    this.activeCleanRooms.add(roomNumber);
    const room = this.rooms.get(roomNumber);
    if (room) {
      room.cleanerInside = true;
      room.cleanerStateKnown = true;
      room.cleaningStartedAtMin = atMin ?? this.hotelTimeMin;
    }
    this.bumpRoomVersion(roomNumber);
  }

  markRepairStarted(roomNumber: number, atMin?: number): void {
    this.activeRepairRoom = roomNumber;
    this.repairQueue = this.repairQueue.filter((task) => task.room !== roomNumber);
    const room = this.rooms.get(roomNumber);
    if (room) {
      room.repairActive = true;
      room.repairPending = false;
      room.repairReportedAtMin = room.repairReportedAtMin ?? (atMin ?? this.hotelTimeMin);
    }
    this.bumpRoomVersion(roomNumber);
  }

  enqueueRepair(task: RepairTask): void {
    if (this.activeRepairRoom === task.room) {
      return;
    }

    const existing = this.repairQueue.find((item) => item.room === task.room);
    if (existing) {
      existing.priority = Math.max(existing.priority, task.priority);
      existing.slaDeadlineMin = Math.min(existing.slaDeadlineMin, task.slaDeadlineMin);
      existing.urgent = existing.urgent || task.urgent;
      existing.reason = task.reason || existing.reason;
      existing.occupied = existing.occupied || task.occupied;
    } else {
      this.repairQueue.push({ ...task });
    }
    sortRepairQueue(this.repairQueue);

    const room = this.rooms.get(task.room);
    if (room) {
      room.repairPending = true;
      room.repairUrgent = room.repairUrgent || task.urgent;
      room.repairReportedAtMin = room.repairReportedAtMin ?? this.hotelTimeMin;
      room.repairReason = task.reason || room.repairReason;
      this.bumpRoomVersion(task.room);
    }
  }

  markMessageTriaging(messageId: string): void {
    const msg = this.messages.get(messageId);
    if (!msg) return;
    msg.status = 'triaging';
    msg.attempts += 1;
  }

  markMessageReplied(
    messageId: string,
    atHotelTime?: string,
    atMin?: number,
    triage?: MessageTriageResult,
  ): void {
    this.repliedMessageIds.add(messageId);
    const msg = this.messages.get(messageId);
    if (!msg) return;
    msg.status = 'replied';
    msg.repliedAt = atHotelTime ?? this.hotelTime;
    msg.repliedAtMin = atMin ?? this.hotelTimeMin;
    msg.lastError = null;
    if (triage) {
      msg.triage = {
        ...triage,
        topics: [...triage.topics],
        guardNotes: [...triage.guardNotes],
      };
    }
  }

  markMessageFailed(messageId: string, error: string): void {
    const msg = this.messages.get(messageId);
    if (!msg) return;
    msg.status = 'failed';
    msg.lastError = error;
  }

  updateMessageSafety(messageId: string, safetySuspected: boolean): void {
    const msg = this.messages.get(messageId);
    if (!msg) return;
    msg.safetySuspected = safetySuspected;
    if (safetySuspected) {
      msg.slaDeadlineMin = Math.min(
        msg.slaDeadlineMin,
        msg.receivedAtMin + MESSAGE_SLA_SAFETY_MIN,
      );
    } else if (msg.status !== 'replied') {
      msg.slaDeadlineMin = msg.receivedAtMin + MESSAGE_SLA_NORMAL_MIN;
    }
  }

  setBookingConstraints(bookingId: string, constraints: BookingConstraints): void {
    const booking = this.bookings.get(bookingId);
    if (!booking) return;
    booking.constraints = {
      ...constraints,
      forbiddenFloors: [...constraints.forbiddenFloors],
      forbiddenRooms: [...constraints.forbiddenRooms],
    };
  }

  setBookingEta(bookingId: string, etaMin: number): void {
    const booking = this.bookings.get(bookingId);
    if (!booking || !Number.isFinite(etaMin)) return;
    const rounded = Math.round(etaMin);
    booking.arrivalTimeMin = rounded;
    booking.arrivalTime = formatMinToHotelTime(rounded);
    if ((this.bookingProvenance.get(bookingId) ?? 'snapshot') === 'snapshot') {
      this.bookingProvenance.set(bookingId, 'local');
    }
  }

  setRoomBlocked(roomNumber: number, blocked: boolean, reason?: string | null): void {
    const room = this.rooms.get(roomNumber);
    if (!room) return;
    room.blockedByNotice = blocked;
    room.blockReason = blocked ? (reason ?? 'Blocked by notice') : null;
    this.bumpRoomVersion(roomNumber);
  }

  setFloorBlocked(floor: number, blocked: boolean): void {
    if (blocked) {
      this.blockedFloors.add(floor);
    } else {
      this.blockedFloors.delete(floor);
    }
  }

  setHeldRooms(rooms: Iterable<number>): void {
    this.heldRooms = new Set(rooms);
  }

  setStaffOverrides(overrides: {
    maxCleaners?: number | null;
    maxRepairs?: number | null;
  }): void {
    if (overrides.maxCleaners !== undefined) {
      this.effectiveMaxCleaners =
        overrides.maxCleaners === null
          ? DEFAULT_MAX_CLEANERS
          : Math.max(0, Math.min(DEFAULT_MAX_CLEANERS, Math.floor(overrides.maxCleaners)));
    }
    if (overrides.maxRepairs !== undefined) {
      this.effectiveMaxRepairs =
        overrides.maxRepairs === null
          ? DEFAULT_MAX_REPAIRS
          : Math.max(0, Math.min(DEFAULT_MAX_REPAIRS, Math.floor(overrides.maxRepairs)));
    }
  }

  getEffectiveMaxCleaners(): number {
    return this.effectiveMaxCleaners;
  }

  getEffectiveMaxRepairs(): number {
    return this.effectiveMaxRepairs;
  }

  isRoomBlocked(roomNumber: number): boolean {
    const room = this.rooms.get(roomNumber);
    if (!room) return false;
    return room.blockedByNotice || this.blockedFloors.has(room.floor);
  }

  getAlerts(): SlaAlert[] {
    const alerts: SlaAlert[] = [];
    const now = this.hotelTimeMin;

    for (const booking of this.bookings.values()) {
      if (booking.status === 'arrived' && booking.arrivedAtMin !== null) {
        const deadline = booking.arrivedAtMin + ARRIVAL_WAIT_LIMIT_MIN;
        const remaining = deadline - now;
        alerts.push({
          id: `arrival-${booking.bookingId}`,
          severity: remaining <= 10 ? 'critical' : 'warning',
          kind: 'arrival',
          message: `Guest ${booking.guest} (${booking.bookingId}) waiting for room`,
          deadlineHotelTime: formatMinToHotelTime(deadline),
          remainingMin: remaining,
        });
      }
    }

    for (const room of this.rooms.values()) {
      if (!room.clean && room.dirtySinceMin !== null) {
        const deadline = room.dirtySinceMin + CLEAN_SLA_MIN;
        const remaining = deadline - now;
        if (remaining <= 90) {
          alerts.push({
            id: `clean-${room.room}`,
            severity: remaining <= 30 ? 'critical' : 'warning',
            kind: 'clean',
            message: `Room ${room.room} dirty since ${formatMinToHotelTime(room.dirtySinceMin)}`,
            deadlineHotelTime: formatMinToHotelTime(deadline),
            remainingMin: remaining,
          });
        }
      }

      if ((room.repairPending || room.repairActive) && room.repairReportedAtMin !== null) {
        const slaWindow = room.repairUrgent ? 30 : REPAIR_SLA_MIN;
        const deadline = room.repairReportedAtMin + slaWindow;
        const remaining = deadline - now;
        alerts.push({
          id: `repair-${room.room}`,
          severity: room.repairUrgent || remaining <= 20 ? 'critical' : 'warning',
          kind: 'repair',
          message: `Room ${room.room} repair ${room.repairActive ? 'active' : 'pending'}${room.repairReason ? `: ${room.repairReason}` : ''}`,
          deadlineHotelTime: formatMinToHotelTime(deadline),
          remainingMin: remaining,
        });
      }
    }

    for (const msg of this.messages.values()) {
      if (msg.status === 'replied') continue;
      const remaining = msg.slaDeadlineMin - now;
      alerts.push({
        id: `message-${msg.messageId}`,
        severity: msg.safetySuspected || remaining <= 10 ? 'critical' : 'warning',
        kind: 'message',
        message: `Unanswered${msg.safetySuspected ? ' SAFETY' : ''} message ${msg.messageId}${msg.status === 'failed' ? ' (failed)' : ''}`,
        deadlineHotelTime: formatMinToHotelTime(msg.slaDeadlineMin),
        remainingMin: remaining,
      });
    }

    for (const notice of this.notices) {
      if (
        notice.status === 'pending_plan' ||
        notice.status === 'awaiting_approval' ||
        notice.status === 'executing'
      ) {
        const deadline = notice.plan?.deadlineMin ?? null;
        alerts.push({
          id: `notice-${notice.noticeId}`,
          severity: notice.status === 'awaiting_approval' ? 'warning' : 'critical',
          kind: 'notice',
          message: `Active notice (${notice.status}): ${notice.text.slice(0, 80)}`,
          deadlineHotelTime: deadline !== null ? formatMinToHotelTime(deadline) : null,
          remainingMin: deadline !== null ? deadline - now : null,
        });
      }
    }

    const severityRank: Record<SlaAlert['severity'], number> = {
      critical: 0,
      warning: 1,
      info: 2,
    };
    alerts.sort((a, b) => {
      if (severityRank[a.severity] !== severityRank[b.severity]) {
        return severityRank[a.severity] - severityRank[b.severity];
      }
      const remA = a.remainingMin ?? Number.POSITIVE_INFINITY;
      const remB = b.remainingMin ?? Number.POSITIVE_INFINITY;
      return remA - remB;
    });

    return alerts;
  }

  toPersistedSession(runId: string): PersistedSession {
    const journal = this.getJournalData();
    return {
      version: 1,
      runId,
      savedAt: new Date().toISOString(),
      lastEventId: this.lastEventId,
      lastHotelTimeMin: this.hotelTimeMin,
      hotelTime: this.hotelTime,
      processedEventIds: [...this.processedEventIds],
      repliedMessageIds: [...this.repliedMessageIds],
      rooms: [...this.rooms.values()].map(cloneRoom),
      bookings: [...this.bookings.values()].map(cloneBooking),
      messages: [...this.messages.values()].map(cloneMessage),
      notices: this.notices.map(cloneNotice),
      activeCleanRooms: [...this.activeCleanRooms],
      activeRepairRoom: this.activeRepairRoom,
      repairQueue: this.repairQueue.map((t) => ({ ...t })),
      effectiveMaxCleaners: this.effectiveMaxCleaners,
      effectiveMaxRepairs: this.effectiveMaxRepairs,
      heldRooms: [...this.heldRooms],
      blockedFloors: [...this.blockedFloors],
      roomLastEventIds: journal.roomLastEventIds,
      roomLastRepairEventIds: journal.roomLastRepairEventIds,
      pendingAmbiguousReplies: journal.pendingAmbiguousReplies,
      pendingAmbiguousOps: journal.pendingAmbiguousOps,
      appliedMessageSideEffects: journal.appliedMessageSideEffects,
    };
  }

  restoreFromSession(session: PersistedSession): void {
    // Validate the entire nested session payload atomically BEFORE mutating live state.
    const validated = PersistedSessionSchema.parse(session);

    this.resetForNewRun();

    this.lastEventId = validated.lastEventId;
    this.hotelTimeMin = validated.lastHotelTimeMin;
    this.hotelTime = normalizeHotelTime(validated.hotelTime || validated.lastHotelTimeMin);

    this.processedEventIds = new Set(validated.processedEventIds);
    this.repliedMessageIds = new Set(validated.repliedMessageIds);
    this.rooms = new Map(validated.rooms.map((r) => [r.room, cloneRoom(r)]));

    this.bookings = new Map();
    this.bookingProvenance = new Map();
    for (const rawBooking of validated.bookings) {
      const cloned = cloneBooking(rawBooking);
      this.bookings.set(cloned.bookingId, cloned);
      if (cloned.lastEventId > 0) {
        this.bookingProvenance.set(cloned.bookingId, 'event');
      } else if (
        isTerminalStatus(cloned.status) ||
        cloned.arrivedAtMin !== null ||
        cloned.checkedOutAtMin !== null ||
        cloned.status === 'arrived' ||
        cloned.status === 'staying' ||
        cloned.room !== null
      ) {
        this.bookingProvenance.set(cloned.bookingId, 'local');
      } else {
        this.bookingProvenance.set(cloned.bookingId, 'snapshot');
      }
    }

    this.messages = new Map();
    for (const rawMsg of validated.messages) {
      const cloned = cloneMessage(rawMsg);
      // Reset transient 'triaging' messages safely back to 'pending' (or 'replied' if already replied).
      if (cloned.status === 'triaging') {
        cloned.status = this.repliedMessageIds.has(cloned.messageId) ? 'replied' : 'pending';
      }
      this.messages.set(cloned.messageId, cloned);
    }

    this.notices = validated.notices.map(cloneNotice);
    this.activeCleanRooms = new Set(validated.activeCleanRooms);
    this.activeRepairRoom = validated.activeRepairRoom;
    this.repairQueue = validated.repairQueue.map((t) => ({ ...t }));
    sortRepairQueue(this.repairQueue);
    this.effectiveMaxCleaners = validated.effectiveMaxCleaners;
    this.effectiveMaxRepairs = validated.effectiveMaxRepairs;
    this.heldRooms = new Set(validated.heldRooms);
    this.blockedFloors = new Set(validated.blockedFloors);
    this.setJournalData({
      roomLastEventIds: validated.roomLastEventIds ?? {},
      roomLastRepairEventIds: validated.roomLastRepairEventIds ?? {},
      pendingAmbiguousReplies: validated.pendingAmbiguousReplies ?? [],
      pendingAmbiguousOps: validated.pendingAmbiguousOps ?? {},
      appliedMessageSideEffects: validated.appliedMessageSideEffects ?? [],
    });
  }

  resetForNewRun(): void {
    this.hotelTime = formatMinToHotelTime(HOTEL_DAY_START_MIN);
    this.hotelTimeMin = HOTEL_DAY_START_MIN;
    this.finished = false;
    this.lastEventId = 0;
    this.processedEventIds.clear();
    this.repliedMessageIds.clear();
    this.rooms.clear();
    this.bookings.clear();
    this.messages.clear();
    this.notices = [];
    this.activeCleanRooms.clear();
    this.activeRepairRoom = null;
    this.repairQueue = [];
    this.effectiveMaxCleaners = DEFAULT_MAX_CLEANERS;
    this.effectiveMaxRepairs = DEFAULT_MAX_REPAIRS;
    this.heldRooms.clear();
    this.blockedFloors.clear();
    this.pendingAmbiguousReplies.clear();
    this.pendingAmbiguousOps.clear();
    this.appliedMessageSideEffects.clear();
    this.hotelMinPerRealSec = null;
    this.mutationSeq = 0;
    this.roomVersions.clear();
    this.roomLastEventId.clear();
    this.roomLastRepairEventId.clear();
    this.bookingProvenance.clear();
    this.speedSamples = [];
  }
}
