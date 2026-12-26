import { redactSecrets } from '../config.js';
import {
  floorFromNumber,
  formatMinToHotelTime,
  isValidGregorianDate,
  normalizeRoomNumber,
  normalizeRoomType,
  parseHotelTimeToMin,
  roomTypeFromNumber,
  type AssignRequest,
  type BookingRecord,
  type BookingStatus,
  type CleanRequest,
  type EventsResponse,
  type HotelApiResult,
  type HotelEvent,
  type HotelStatus,
  type IHotelClient,
  type RateLimiterStats,
  type RepairRequest,
  type ReplyRequest,
  type RequestPriority,
  type RoomState,
} from '../types/contracts.js';
import {
  MAX_RATE_LIMIT_BURST,
  MAX_RATE_LIMIT_PER_SEC,
  PriorityRateLimiter,
  type RateLimiterLike,
} from './rateLimiter.js';

export interface HotelApiRawLogEntry {
  method: string;
  path: string;
  status: number | null;
  durationMs: number;
  attempt: number;
  error?: string;
  responseBody?: string;
}

export interface HotelApiClientOptions {
  baseUrl: string;
  apiKey: string;
  secretsToRedact?: Array<string | undefined>;
  maxPerSec?: number;
  burst?: number;
  limiter?: RateLimiterLike;
  requestTimeoutMs?: number;
  maxRetries?: number;
  maxBodyBytes?: number;
  maxRetryAfterMs?: number;
  fetchImpl?: typeof fetch;
  onRawLog?: (entry: HotelApiRawLogEntry) => void;
  onWarning?: (message: string) => void;
}

export class HotelApiError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  readonly body: string;
  readonly ambiguousOutcome: boolean;

  constructor(
    message: string,
    status: number,
    retryable: boolean,
    body = '',
    ambiguousOutcome = false,
  ) {
    super(message);
    this.name = 'HotelApiError';
    this.status = status;
    this.retryable = retryable;
    this.body = body;
    this.ambiguousOutcome = ambiguousOutcome;
  }
}

class ResponseTooLargeError extends Error {
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    super(`Response body exceeded maximum allowed size of ${maxBytes} bytes`);
    this.name = 'ResponseTooLargeError';
    this.maxBytes = maxBytes;
  }
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_RETRY_AFTER_MS = 30_000;
const BASE_BACKOFF_MS = 250;
const MAX_BACKOFF_MS = 10_000;
const MAX_LOG_BODY_LEN = 8_192;
const EVENTS_PAGE_HAS_MORE_THRESHOLD = 50;
const UNKNOWN_OCCUPANT_LABEL = 'Occupied (unknown guest)';
const UNKNOWN_OCCUPANCY_LABEL = 'Occupied (unknown occupancy)';

function isValidHotelTimeMin(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 1439
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function toBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
  }
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true' || lower === '1' || lower === 'yes') return true;
    if (lower === 'false' || lower === '0' || lower === 'no') return false;
  }
  return undefined;
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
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

function extractHotelTime(
  record: Record<string, unknown> | null,
  fallbackTime = '06:00',
  fallbackMin = 360,
  onWarning?: (msg: string) => void,
): { hotelTime: string; hotelTimeMin: number } {
  if (!record) {
    return { hotelTime: fallbackTime, hotelTimeMin: fallbackMin };
  }
  const candidate =
    record.hotel_time ??
    record.hotelTime ??
    record.current_time ??
    record.currentTime ??
    record.time ??
    record.clock ??
    record.now ??
    record.timestamp;

  if (typeof candidate === 'string' || typeof candidate === 'number') {
    const parsed = parseHotelTimeToMin(candidate);
    if (parsed !== null && isValidHotelTimeMin(parsed)) {
      return {
        hotelTime: formatMinToHotelTime(parsed),
        hotelTimeMin: parsed,
      };
    }
    onWarning?.(
      `Invalid hotel time value (${String(candidate)}); falling back to ${fallbackTime}.`,
    );
  }

  return { hotelTime: fallbackTime, hotelTimeMin: fallbackMin };
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }

  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }

  return null;
}

function normalizeBookingStatus(raw: unknown): BookingStatus {
  if (typeof raw !== 'string') return 'unknown';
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
  if (
    norm === 'arrived' ||
    norm === 'waiting' ||
    norm === 'at_desk' ||
    norm === 'checked_in_waiting'
  ) {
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
  if (
    norm === 'left_unserved' ||
    norm === 'unserved' ||
    norm === 'walked' ||
    norm === 'left' ||
    norm === 'lost'
  ) {
    return 'left_unserved';
  }
  return 'unknown';
}

function extractOccupiedBy(
  raw: Record<string, unknown>,
  onWarning?: (msg: string) => void,
  roomNum?: number,
): string | null {
  const occupiedEntries = [raw.occupied, raw.is_occupied, raw.isOccupied];
  const statusStr =
    typeof raw.status === 'string'
      ? raw.status.trim().toLowerCase().replace(/[_-]+/g, ' ')
      : '';
  const statusImpliesOccupied =
    /^(occupied|in house|staying|checked in|busy|unavailable)$/.test(statusStr);
  const statusImpliesVacant =
    /^(vacant|vacant clean|vacant dirty|available|free|empty|unoccupied|ready)$/.test(statusStr);

  const occupantFields = [
    raw.occupied_by,
    raw.occupiedBy,
    raw.guest,
    raw.guest_name,
    raw.guestName,
    raw.current_guest,
    raw.currentGuest,
  ];

  let sawOccupancyIndicator = false;
  let sawAmbiguousOccupied = false;

  for (const candidate of occupantFields) {
    if (candidate === undefined) continue;
    sawOccupancyIndicator = true;
    if (candidate === null) continue;
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed.length > 0) return trimmed;
    } else if (typeof candidate === 'boolean') {
      if (candidate) return UNKNOWN_OCCUPANT_LABEL;
    } else {
      const obj = asRecord(candidate);
      if (obj) {
        return (
          toNonEmptyString(obj.name ?? obj.guest ?? obj.guest_name ?? obj.guestName) ??
          UNKNOWN_OCCUPANT_LABEL
        );
      }
      sawAmbiguousOccupied = true;
    }
  }

  for (const rawOccupiedVal of occupiedEntries) {
    if (rawOccupiedVal === undefined || rawOccupiedVal === null) continue;
    sawOccupancyIndicator = true;
    const occupiedFlag = toBoolean(rawOccupiedVal);
    if (occupiedFlag === true) {
      return UNKNOWN_OCCUPANT_LABEL;
    }
    if (occupiedFlag === undefined) {
      sawAmbiguousOccupied = true;
    }
  }

  if (statusImpliesOccupied) {
    return UNKNOWN_OCCUPANT_LABEL;
  }

  if (statusImpliesVacant) {
    sawOccupancyIndicator = true;
  }

  if (sawAmbiguousOccupied) {
    onWarning?.(
      `Room ${String(roomNum ?? 'unknown')} had ambiguous occupied value; treating as occupied (fail-closed).`,
    );
    return UNKNOWN_OCCUPANT_LABEL;
  }

  if (!sawOccupancyIndicator) {
    onWarning?.(
      `Room ${String(roomNum ?? 'unknown')} omitted occupancy indicators; treating as occupied (fail-closed).`,
    );
    return UNKNOWN_OCCUPANCY_LABEL;
  }

  return null;
}

function extractRoomList(raw: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(raw)) {
    return raw.map(asRecord).filter((item): item is Record<string, unknown> => item !== null);
  }
  const obj = asRecord(raw);
  if (!obj) return [];

  const inner = obj.rooms ?? obj.data ?? obj.items;
  if (Array.isArray(inner)) {
    return inner.map(asRecord).filter((item): item is Record<string, unknown> => item !== null);
  }
  const innerMap = asRecord(inner);
  if (innerMap) {
    const out: Array<Record<string, unknown>> = [];
    for (const [key, value] of Object.entries(innerMap)) {
      const rec = asRecord(value);
      if (rec) {
        out.push({ room: key, ...rec });
      }
    }
    return out;
  }
  return [];
}

function extractWrappedArray(
  raw: unknown,
  keys: string[],
): Array<Record<string, unknown>> {
  if (Array.isArray(raw)) {
    return raw.map(asRecord).filter((item): item is Record<string, unknown> => item !== null);
  }
  const obj = asRecord(raw);
  if (!obj) return [];
  for (const key of keys) {
    const candidate = obj[key];
    if (Array.isArray(candidate)) {
      return candidate
        .map(asRecord)
        .filter((item): item is Record<string, unknown> => item !== null);
    }
  }
  return [];
}

function computeBackoffMs(attempt: number): number {
  const exp = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** attempt);
  const jitter = Math.floor(Math.random() * 150);
  return Math.min(MAX_BACKOFF_MS, exp + jitter);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createAbortError(message: string): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

async function readBoundedBody(
  response: Response,
  signal: AbortSignal,
  maxBytes: number,
): Promise<string> {
  if (signal.aborted) {
    void response.body?.cancel().catch(() => {});
    throw createAbortError('Request timed out while reading response body');
  }

  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader) {
    const declaredLength = Number(contentLengthHeader.trim());
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      void response.body?.cancel().catch(() => {});
      throw new ResponseTooLargeError(maxBytes);
    }
  }

  const body = response.body;
  if (!body) {
    return '';
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(createAbortError('Request timed out while reading response body'));
      void reader.cancel().catch(() => {});
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

  try {
    while (true) {
      const readPromise = reader.read();
      readPromise.catch(() => {});
      const result = await Promise.race([readPromise, abortPromise]);
      if (signal.aborted) {
        throw createAbortError('Request timed out while reading response body');
      }
      if (result.done) {
        break;
      }
      const chunk = result.value;
      if (!chunk || chunk.byteLength === 0) {
        continue;
      }
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new ResponseTooLargeError(maxBytes);
      }
      chunks.push(chunk);
    }
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
    try {
      reader.releaseLock();
    } catch {
      // Ignore release errors when the reader was already cancelled/errored.
    }
  }

  if (chunks.length === 0) {
    return '';
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(merged);
}

const EVENT_ENVELOPE_KEYS = new Set([
  'event_id',
  'eventId',
  'id',
  'seq',
  'sequence',
  'type',
  'event_type',
  'eventType',
  'kind',
  'name',
  'occurred_at',
  'occurredAt',
  'hotel_time',
  'hotelTime',
  'timestamp',
  'time',
  'at',
  'data',
  'payload',
]);

export class HotelApiClient implements IHotelClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly secretsToRedact: Array<string | undefined>;
  private readonly requestTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly maxBodyBytes: number;
  private readonly maxRetryAfterMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly onRawLog?: (entry: HotelApiRawLogEntry) => void;
  private readonly onWarning?: (message: string) => void;
  private readonly rateLimiter: RateLimiterLike;

  constructor(options: HotelApiClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.secretsToRedact = options.secretsToRedact ? [...options.secretsToRedact] : [];
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.maxRetryAfterMs = options.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.onRawLog = options.onRawLog;
    this.onWarning = options.onWarning;
    this.rateLimiter =
      options.limiter ??
      new PriorityRateLimiter({
        maxPerSec: options.maxPerSec ?? MAX_RATE_LIMIT_PER_SEC,
        burst: options.burst ?? MAX_RATE_LIMIT_BURST,
      });
  }

  getRateLimiterStats(): RateLimiterStats {
    return this.rateLimiter.getStats();
  }

  async getStatus(priority: RequestPriority = 3): Promise<HotelStatus> {
    const raw = await this.request('GET', '/status', undefined, priority);
    const obj = asRecord(raw) ?? {};
    const { hotelTime, hotelTimeMin } = extractHotelTime(
      obj,
      '06:00',
      360,
      (msg) => this.emitWarning(msg),
    );

    const statusStr = typeof obj.status === 'string' ? obj.status.trim().toLowerCase() : '';
    const stateStr = typeof obj.state === 'string' ? obj.state.trim().toLowerCase() : '';
    const finishedFlag =
      toBoolean(obj.finished) ??
      toBoolean(obj.day_finished) ??
      toBoolean(obj.dayFinished) ??
      toBoolean(obj.is_finished) ??
      toBoolean(obj.isFinished) ??
      toBoolean(obj.ended) ??
      toBoolean(obj.done) ??
      toBoolean(obj.complete) ??
      toBoolean(obj.completed) ??
      toBoolean(obj.simulation_ended) ??
      toBoolean(obj.simulationEnded);

    const dayActiveFlag =
      toBoolean(obj.day_active) ?? toBoolean(obj.dayActive) ?? toBoolean(obj.active);

    const stateImpliesFinished =
      /^(finished|ended|done|closed|complete|completed|stopped)$/.test(statusStr) ||
      /^(finished|ended|done|closed|complete|completed|stopped)$/.test(stateStr);

    const finished =
      finishedFlag === true || stateImpliesFinished || dayActiveFlag === false;

    return {
      hotelTime,
      hotelTimeMin,
      finished,
      dayActive: dayActiveFlag ?? !finished,
      raw: obj,
    };
  }

  async getRooms(
    priority: RequestPriority = 3,
  ): Promise<{ hotelTime: string; hotelTimeMin: number; rooms: RoomState[] }> {
    const raw = await this.request('GET', '/rooms', undefined, priority);
    const obj = asRecord(raw);
    const { hotelTime, hotelTimeMin } = extractHotelTime(
      obj,
      '06:00',
      360,
      (msg) => this.emitWarning(msg),
    );
    const items = extractRoomList(raw);

    const rooms: RoomState[] = [];
    for (const item of items) {
      const roomNum = normalizeRoomNumber(
        item.room ?? item.room_number ?? item.roomNumber ?? item.number ?? item.id,
      );
      if (roomNum === null) continue;

      // Always derive floor and type strictly from the room number topology.
      const floor = floorFromNumber(roomNum);
      const rawFloor = toFiniteNumber(item.floor);
      if (rawFloor !== null && rawFloor !== floor) {
        this.emitWarning(
          `Room ${roomNum} reported contradictory floor=${rawFloor}; enforcing derived floor=${floor}.`,
        );
      }

      const type = roomTypeFromNumber(roomNum);
      const rawType = item.type ?? item.room_type ?? item.roomType;
      if (rawType !== undefined && rawType !== null) {
        if (typeof rawType === 'string' && /^(single|double|family)$/i.test(rawType.trim())) {
          const parsedType = normalizeRoomType(rawType);
          if (parsedType !== type) {
            this.emitWarning(
              `Room ${roomNum} reported contradictory type='${rawType}'; enforcing derived type='${type}'.`,
            );
          }
        } else {
          this.emitWarning(
            `Room ${roomNum} reported unrecognized type=${String(rawType)}; enforcing derived type='${type}'.`,
          );
        }
      }

      const cleanFlagEntries = [item.clean, item.is_clean, item.isClean];
      const dirtyFlagEntries = [
        item.dirty,
        item.is_dirty,
        item.isDirty,
        item.needs_cleaning,
        item.needsCleaning,
        item.unclean,
      ];
      let sawCleanTrue = false;
      let sawCleanFalse = false;
      let sawCleanAmbiguous = false;
      for (const val of cleanFlagEntries) {
        if (val === undefined || val === null) continue;
        const parsed = toBoolean(val);
        if (parsed === true) sawCleanTrue = true;
        else if (parsed === false) sawCleanFalse = true;
        else sawCleanAmbiguous = true;
      }

      let sawDirtyTrue = false;
      let sawDirtyFalse = false;
      let sawDirtyAmbiguous = false;
      for (const val of dirtyFlagEntries) {
        if (val === undefined || val === null) continue;
        const parsed = toBoolean(val);
        if (parsed === true) sawDirtyTrue = true;
        else if (parsed === false) sawDirtyFalse = true;
        else sawDirtyAmbiguous = true;
      }

      const rawHousekeepingValues = [item.housekeeping_status, item.housekeepingStatus];
      for (const hk of rawHousekeepingValues) {
        if (hk !== undefined && hk !== null && typeof hk !== 'string') {
          sawCleanAmbiguous = true;
        }
      }

      const statusCandidates = [item.status, item.housekeeping_status, item.housekeepingStatus]
        .filter((v): v is string => typeof v === 'string')
        .map((v) => v.trim().toLowerCase().replace(/[_-]+/g, ' '))
        .filter((v) => v.length > 0);
      const statusImpliesDirty = statusCandidates.some((s) =>
        /\b(?:dirty|needs\s+clean(?:ing)?|soiled|unclean|checkout|not\s+clean)\b/.test(s),
      );
      const statusImpliesClean = statusCandidates.some((s) =>
        /^(?:clean|ready|vacant\s+clean|inspected)$/.test(s),
      );

      let clean = false;
      if (sawCleanAmbiguous || sawDirtyAmbiguous) {
        clean = false;
        this.emitWarning(
          `Room ${roomNum} reported ambiguous clean/dirty field; defaulting to clean=false (fail-closed).`,
        );
      } else if (sawDirtyTrue || statusImpliesDirty) {
        clean = false;
        if (sawCleanTrue || statusImpliesClean || sawDirtyFalse) {
          this.emitWarning(
            `Room ${roomNum} reported contradictory clean and dirty indicators; defaulting to clean=false (fail-closed).`,
          );
        }
      } else if (sawCleanFalse) {
        clean = false;
        if (sawCleanTrue || statusImpliesClean) {
          this.emitWarning(
            `Room ${roomNum} reported contradictory clean indicators; defaulting to clean=false (fail-closed).`,
          );
        }
      } else if (sawCleanTrue) {
        clean = true;
      } else if (sawDirtyFalse) {
        clean = true;
      } else if (statusImpliesClean) {
        clean = true;
      } else {
        clean = false;
        this.emitWarning(
          `Room ${roomNum} omitted clean status; defaulting to clean=false (fail-closed).`,
        );
      }

      const cleanerFlagEntries = [
        item.cleaner_inside,
        item.cleanerInside,
        item.is_cleaning,
        item.isCleaning,
        item.cleaning,
        item.cleaner_present,
        item.cleanerPresent,
      ];
      let sawCleanerField = false;
      let sawCleanerTrue = false;
      let sawCleanerAmbiguous = false;
      for (const val of cleanerFlagEntries) {
        if (val === undefined || val === null) continue;
        sawCleanerField = true;
        const parsed = toBoolean(val);
        if (parsed === true) {
          sawCleanerTrue = true;
        } else if (parsed === undefined) {
          sawCleanerAmbiguous = true;
        }
      }
      const statusImpliesCleaning = statusCandidates.some((s) =>
        /\b(?:cleaning|in\s+cleaning|cleaner\s+inside)\b/.test(s),
      );

      let cleanerInside: boolean;
      let cleanerStateKnown: boolean;
      if (sawCleanerTrue || statusImpliesCleaning) {
        cleanerInside = true;
        cleanerStateKnown = true;
      } else if (sawCleanerAmbiguous) {
        cleanerInside = true;
        cleanerStateKnown = false;
        this.emitWarning(
          `Room ${roomNum} reported ambiguous cleaner_inside value; defaulting to cleanerInside=true (fail-closed).`,
        );
      } else if (sawCleanerField) {
        cleanerInside = false;
        cleanerStateKnown = true;
      } else {
        cleanerInside = true;
        cleanerStateKnown = false;
        this.emitWarning(
          `Room ${roomNum} omitted cleaner_inside; defaulting to cleanerInside=true (fail-closed).`,
        );
      }

      const occupiedBy = extractOccupiedBy(
        item,
        (msg) => this.emitWarning(msg),
        roomNum,
      );

      rooms.push({
        room: roomNum,
        floor,
        type,
        occupiedBy,
        clean,
        cleanerInside,
        cleanerStateKnown,
        repairActive: false,
        repairPending: false,
        repairUrgent: false,
        repairReportedAtMin: null,
        repairReason: null,
        dirtySinceMin: null,
        cleaningStartedAtMin: null,
        blockedByNotice: false,
        blockReason: null,
        assignedBookingId: null,
      });
    }

    return { hotelTime, hotelTimeMin, rooms };
  }

  private parseEventId(raw: unknown): number | null {
    const numeric = toFiniteNumber(raw);
    if (numeric !== null && Number.isInteger(numeric) && numeric >= 0 && Number.isSafeInteger(numeric)) {
      return numeric;
    }
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      const match = trimmed.match(/^[A-Za-z]+[-_]?(\d+)$/);
      if (match?.[1]) {
        const parsed = Number(match[1]);
        if (Number.isInteger(parsed) && parsed >= 0 && Number.isSafeInteger(parsed)) {
          return parsed;
        }
      }
    }
    return null;
  }

  private parseBookingItems(items: Record<string, unknown>[]): BookingRecord[] {
    const bookings: BookingRecord[] = [];
    for (const item of items) {
      const bookingId = toNonEmptyString(item.booking_id ?? item.bookingId ?? item.id);
      if (!bookingId) continue;

      const guest =
        toNonEmptyString(item.guest ?? item.guest_name ?? item.guestName ?? item.name) ??
        'Unknown Guest';

      const roomType = normalizeRoomType(item.room_type ?? item.roomType ?? item.type);
      const rawChildren = toFiniteNumber(
        item.children ?? item.num_children ?? item.numChildren,
      );
      const children =
        rawChildren !== null && rawChildren >= 0 ? Math.floor(rawChildren) : 0;

      const stepFree =
        toBoolean(item.step_free) ??
        toBoolean(item.stepFree) ??
        toBoolean(item.accessible) ??
        toBoolean(item.wheelchair) ??
        false;

      const rawNights = toFiniteNumber(item.nights ?? item.num_nights ?? item.numNights);
      const nights = rawNights !== null && rawNights >= 1 ? Math.floor(rawNights) : 1;

      const status = normalizeBookingStatus(item.status ?? item.state);
      const room = normalizeRoomNumber(
        item.room ?? item.room_number ?? item.roomNumber ?? item.assigned_room ?? item.assignedRoom,
      );

      const commentRaw =
        item.comment ??
        item.comments ??
        item.note ??
        item.notes ??
        item.special_requests ??
        item.specialRequests;
      const comment = typeof commentRaw === 'string' ? commentRaw : '';

      const rawArrival =
        item.arrival_time ?? item.arrivalTime ?? item.arrival ?? item.check_in ?? item.checkIn ?? item.eta;
      const arrivalTimeMin =
        typeof rawArrival === 'string' || typeof rawArrival === 'number'
          ? parseHotelTimeToMin(rawArrival)
          : null;
      const arrivalTime =
        arrivalTimeMin !== null ? formatMinToHotelTime(arrivalTimeMin) : null;

      const rawCheckout =
        item.checkout_due ??
        item.checkoutDue ??
        item.check_out_due ??
        item.checkOutDue ??
        item.checkout_time ??
        item.checkoutTime ??
        item.departure_time ??
        item.departureTime;
      const checkoutDueMin =
        typeof rawCheckout === 'string' || typeof rawCheckout === 'number'
          ? parseHotelTimeToMin(rawCheckout)
          : null;
      const checkoutDue =
        checkoutDueMin !== null ? formatMinToHotelTime(checkoutDueMin) : null;

      bookings.push({
        bookingId,
        guest,
        roomType,
        children,
        stepFree,
        nights,
        status,
        room,
        comment,
        arrivalTime,
        arrivalTimeMin,
        checkoutDue,
        checkoutDueMin,
        arrivedAtMin: null,
        checkedOutAtMin: null,
        lastEventId: 0,
        constraints: null,
      });
    }
    return bookings;
  }

  async getBookings(
    priority: RequestPriority = 3,
  ): Promise<{ hotelTime: string; hotelTimeMin: number; bookings: BookingRecord[] }> {
    const raw = await this.request('GET', '/bookings', undefined, priority);
    const obj = asRecord(raw);
    let { hotelTime, hotelTimeMin } = extractHotelTime(
      obj,
      '06:00',
      360,
      (msg) => this.emitWarning(msg),
    );
    const byId = new Map<string, BookingRecord>();
    for (const booking of this.parseBookingItems(extractWrappedArray(raw, ['bookings', 'data', 'items']))) {
      byId.set(booking.bookingId, booking);
    }

    const rawPage = toFiniteNumber(obj?.page ?? obj?.current_page ?? obj?.currentPage);
    const currentPage = rawPage !== null && Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;
    const rawTotalPages = toFiniteNumber(obj?.pages ?? obj?.total_pages ?? obj?.totalPages);
    const maxPage = rawTotalPages !== null && Number.isFinite(rawTotalPages)
      ? Math.min(Math.floor(rawTotalPages), 50)
      : currentPage;

    for (let page = currentPage + 1; page <= maxPage; page++) {
      const pageRaw = await this.request('GET', `/bookings?page=${page}`, undefined, priority);
      const pageObj = asRecord(pageRaw);
      const pageTime = extractHotelTime(
        pageObj,
        hotelTime,
        hotelTimeMin,
        (msg) => this.emitWarning(msg),
      );
      if (pageTime.hotelTimeMin >= hotelTimeMin) {
        hotelTime = pageTime.hotelTime;
        hotelTimeMin = pageTime.hotelTimeMin;
      }
      for (const booking of this.parseBookingItems(extractWrappedArray(pageRaw, ['bookings', 'data', 'items']))) {
        byId.set(booking.bookingId, booking);
      }
    }

    return { hotelTime, hotelTimeMin, bookings: [...byId.values()] };
  }

  async getEvents(after: number, priority: RequestPriority = 3): Promise<EventsResponse> {
    const path = `/events?after=${encodeURIComponent(String(after))}`;
    const raw = await this.request('GET', path, undefined, priority);
    const obj = asRecord(raw);
    const { hotelTime, hotelTimeMin } = extractHotelTime(
      obj,
      '06:00',
      360,
      (msg) => this.emitWarning(msg),
    );
    const items = extractWrappedArray(raw, ['events', 'data', 'items']);

    const events: HotelEvent[] = [];
    const seenIds = new Set<number>();
    let maxEventId = after;

    for (const item of items) {
      const rawId = item.event_id ?? item.eventId ?? item.id ?? item.seq ?? item.sequence;
      const parsedId = this.parseEventId(rawId);
      if (parsedId === null) {
        continue;
      }
      if (parsedId > maxEventId) {
        maxEventId = parsedId;
      }
      if (seenIds.has(parsedId)) {
        continue;
      }
      seenIds.add(parsedId);

      const type =
        toNonEmptyString(item.type ?? item.event_type ?? item.eventType ?? item.kind ?? item.name) ??
        'unknown';

      const occurredRaw =
        item.occurred_at ??
        item.occurredAt ??
        item.hotel_time ??
        item.hotelTime ??
        item.timestamp ??
        item.time ??
        item.at;
      // Single validated parse so occurredAt and occurredAtMin never disagree and stay in 0..1439.
      const parsedOccurredMin =
        typeof occurredRaw === 'string' || typeof occurredRaw === 'number'
          ? parseHotelTimeToMin(occurredRaw)
          : null;
      const validOccurredMin =
        parsedOccurredMin !== null && isValidHotelTimeMin(parsedOccurredMin)
          ? parsedOccurredMin
          : null;
      if (occurredRaw !== undefined && occurredRaw !== null && validOccurredMin === null) {
        this.emitWarning(
          `Event ${parsedId} reported invalid occurred_at=${String(occurredRaw)}; falling back to response hotelTime ${hotelTime}.`,
        );
      }
      const occurredAtMin = validOccurredMin !== null ? validOccurredMin : hotelTimeMin;
      const occurredAt =
        validOccurredMin !== null ? formatMinToHotelTime(validOccurredMin) : hotelTime;

      const dataObj = asRecord(item.data) ?? asRecord(item.payload);
      const data: Record<string, unknown> = dataObj ? { ...dataObj } : {};
      if (!dataObj) {
        for (const [k, v] of Object.entries(item)) {
          if (!EVENT_ENVELOPE_KEYS.has(k)) {
            data[k] = v;
          }
        }
      }

      events.push({
        eventId: parsedId,
        type,
        occurredAt,
        occurredAtMin,
        data,
      });
    }

    events.sort((a, b) => a.eventId - b.eventId);

    const rawNext =
      obj?.next ??
      obj?.next_after ??
      obj?.nextAfter ??
      obj?.next_cursor ??
      obj?.nextCursor ??
      obj?.cursor;
    const parsedNext = this.parseEventId(rawNext);
    const next =
      parsedNext !== null && parsedNext >= after
        ? parsedNext
        : Math.max(after, maxEventId);

    const explicitHasMore =
      toBoolean(obj?.has_more) ??
      toBoolean(obj?.hasMore) ??
      toBoolean(obj?.has_next) ??
      toBoolean(obj?.hasNext) ??
      toBoolean(obj?.more);

    const serverIndicatedMore =
      explicitHasMore === true ||
      (explicitHasMore === undefined &&
        (events.length >= EVENTS_PAGE_HAS_MORE_THRESHOLD ||
          (parsedNext !== null && parsedNext > maxEventId)));
    // Only report hasMore when the cursor strictly advances to prevent infinite loops.
    const hasMore = next > after && serverIndicatedMore;

    return {
      hotelTime,
      hotelTimeMin,
      events,
      next,
      hasMore,
    };
  }

  async assign(
    req: AssignRequest,
    priority: RequestPriority = 1,
    beforeSend?: () => void,
  ): Promise<HotelApiResult> {
    const raw = await this.request('POST', '/assign', req, priority, beforeSend);
    return this.toApiResult(raw, '/assign', { bookingId: req.booking_id, room: req.room });
  }

  async clean(
    req: CleanRequest,
    priority: RequestPriority = 2,
    beforeSend?: () => void,
  ): Promise<HotelApiResult> {
    const raw = await this.request('POST', '/clean', req, priority, beforeSend);
    return this.toApiResult(raw, '/clean', { room: req.room });
  }

  async repair(
    req: RepairRequest,
    priority: RequestPriority = 1,
    beforeSend?: () => void,
  ): Promise<HotelApiResult> {
    const raw = await this.request('POST', '/repair', req, priority, beforeSend);
    return this.toApiResult(raw, '/repair', { room: req.room });
  }

  async reply(
    req: ReplyRequest,
    priority: RequestPriority = 1,
    beforeSend?: () => void,
  ): Promise<HotelApiResult> {
    const raw = await this.request('POST', '/reply', req, priority, beforeSend);
    return this.toApiResult(raw, '/reply', { messageId: req.message_id });
  }

  private toApiResult(
    raw: unknown,
    endpoint: '/assign' | '/clean' | '/repair' | '/reply',
    expected: { bookingId?: string; room?: number; messageId?: string },
  ): HotelApiResult {
    const obj = asRecord(raw);
    if (!obj) {
      const msg = this.redact(
        `Hotel API POST ${endpoint} returned unrecognized non-object acknowledgment`,
      );
      throw new HotelApiError(msg, 200, false, this.redact(JSON.stringify(raw)), true);
    }

    const { hotelTime, hotelTimeMin } = extractHotelTime(
      obj,
      '06:00',
      360,
      (msg) => this.emitWarning(msg),
    );

    const parseFlag = (field: string): { present: boolean; value: boolean | undefined } => {
      const rawVal = obj[field];
      if (rawVal === undefined || rawVal === null) {
        return { present: false, value: undefined };
      }
      return { present: true, value: toBoolean(rawVal) };
    };

    const okFlag = parseFlag('ok');
    const successFlag = parseFlag('success');
    const acceptedFlag = parseFlag('accepted');
    const dispatchedFlag = parseFlag('dispatched');
    const assignedFlag = endpoint === '/assign' ? parseFlag('assigned') : { present: false, value: undefined };
    const cleanedFlag = endpoint === '/clean' ? parseFlag('cleaned') : { present: false, value: undefined };
    const repairedFlag = endpoint === '/repair' ? parseFlag('repaired') : { present: false, value: undefined };
    const startedFlag =
      endpoint === '/clean' || endpoint === '/repair'
        ? parseFlag('started')
        : { present: false, value: undefined };
    const repliedFlag = endpoint === '/reply' ? parseFlag('replied') : { present: false, value: undefined };
    const sentFlag = endpoint === '/reply' ? parseFlag('sent') : { present: false, value: undefined };

    const allCheckedFlags = [
      okFlag,
      successFlag,
      acceptedFlag,
      dispatchedFlag,
      assignedFlag,
      cleanedFlag,
      repairedFlag,
      startedFlag,
      repliedFlag,
      sentFlag,
    ];

    const hasExplicitError =
      okFlag.value === false ||
      successFlag.value === false ||
      acceptedFlag.value === false ||
      dispatchedFlag.value === false ||
      assignedFlag.value === false ||
      cleanedFlag.value === false ||
      repairedFlag.value === false ||
      startedFlag.value === false ||
      repliedFlag.value === false ||
      sentFlag.value === false ||
      (typeof obj.error === 'string' && obj.error.trim().length > 0) ||
      (obj.error !== undefined && obj.error !== null && obj.error !== false && typeof obj.error !== 'string') ||
      (Array.isArray(obj.errors) && obj.errors.length > 0) ||
      (typeof obj.errors === 'string' && obj.errors.trim().length > 0) ||
      (obj.errors !== undefined &&
        obj.errors !== null &&
        obj.errors !== false &&
        !Array.isArray(obj.errors) &&
        typeof obj.errors !== 'string') ||
      (typeof obj.status === 'string' &&
        /^(?:error|fail|failed|failure|rejected|declined|denied|invalid)$/i.test(obj.status.trim())) ||
      (typeof obj.result === 'string' &&
        /^(?:error|fail|failed|failure|rejected|declined|denied|invalid)$/i.test(obj.result.trim()));

    if (hasExplicitError) {
      return {
        ok: false,
        hotelTime,
        hotelTimeMin,
        raw: obj,
      };
    }

    if (allCheckedFlags.some((flag) => flag.present && flag.value === undefined)) {
      const msg = this.redact(
        `Hotel API POST ${endpoint} returned unrecognized status flag value`,
      );
      throw new HotelApiError(msg, 200, false, this.redact(JSON.stringify(obj)), true);
    }

    const hasOwnDefined = (key: string): boolean =>
      Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined;
    const isNonEmptyString = (value: unknown): value is string =>
      typeof value === 'string' && value.trim().length > 0;

    // Validate ALL supplied aliases for each expected identifier, even if ok/success is true.
    // Explicit null values are treated as mismatches, never silently skipped.
    let echoedRoomMatched = false;
    if (expected.room !== undefined) {
      let sawRoomAlias = false;
      for (const key of ['room', 'room_number', 'roomNumber'] as const) {
        if (!hasOwnDefined(key)) continue;
        const val = obj[key];
        sawRoomAlias = true;
        const normalizedRoom = normalizeRoomNumber(val);
        if (normalizedRoom !== expected.room) {
          const msg = this.redact(
            `Hotel API POST ${endpoint} echoed mismatched ${key}=${String(val)} (expected ${expected.room})`,
          );
          throw new HotelApiError(msg, 200, false, this.redact(JSON.stringify(obj)), true);
        }
      }
      echoedRoomMatched = sawRoomAlias;
    }

    let echoedBookingMatched = false;
    if (expected.bookingId !== undefined) {
      let sawBookingAlias = false;
      for (const key of ['booking_id', 'bookingId'] as const) {
        if (!hasOwnDefined(key)) continue;
        const val = obj[key];
        sawBookingAlias = true;
        if (typeof val !== 'string' || val.trim() !== expected.bookingId) {
          const msg = this.redact(
            `Hotel API POST ${endpoint} echoed mismatched ${key}=${String(val)} (expected ${expected.bookingId})`,
          );
          throw new HotelApiError(msg, 200, false, this.redact(JSON.stringify(obj)), true);
        }
      }
      echoedBookingMatched = sawBookingAlias;
    }

    if (expected.messageId !== undefined) {
      for (const key of ['message_id', 'messageId'] as const) {
        if (!hasOwnDefined(key)) continue;
        const val = obj[key];
        if (typeof val !== 'string' || val.trim() !== expected.messageId) {
          const msg = this.redact(
            `Hotel API POST ${endpoint} echoed mismatched ${key}=${String(val)} (expected ${expected.messageId})`,
          );
          throw new HotelApiError(msg, 200, false, this.redact(JSON.stringify(obj)), true);
        }
      }
    }

    const rawReplyIdSnake = obj.reply_id;
    const rawReplyIdCamel = obj.replyId;
    const hasReplySnake = hasOwnDefined('reply_id');
    const hasReplyCamel = hasOwnDefined('replyId');
    if (
      hasReplySnake &&
      hasReplyCamel &&
      (!isNonEmptyString(rawReplyIdSnake) ||
        !isNonEmptyString(rawReplyIdCamel) ||
        rawReplyIdSnake.trim() !== rawReplyIdCamel.trim())
    ) {
      const msg = this.redact(
        `Hotel API POST ${endpoint} returned conflicting reply_id/replyId aliases`,
      );
      throw new HotelApiError(msg, 200, false, this.redact(JSON.stringify(obj)), true);
    }
    if (
      endpoint === '/reply' &&
      ((hasReplySnake && !isNonEmptyString(rawReplyIdSnake)) ||
        (hasReplyCamel && !isNonEmptyString(rawReplyIdCamel)))
    ) {
      const msg = this.redact(
        `Hotel API POST ${endpoint} returned invalid reply_id/replyId value`,
      );
      throw new HotelApiError(msg, 200, false, this.redact(JSON.stringify(obj)), true);
    }

    const isValidFinishTimeValue = (value: unknown): boolean => {
      if (typeof value !== 'string') return false;
      const trimmed = value.trim();
      const match = trimmed.match(
        /^(?:(\d{4})-(\d{2})-(\d{2})[T\s])?(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:(Z)|([+-])(\d{2}):?(\d{2}))?$/i,
      );
      if (!match) return false;
      const yearStr = match[1];
      const monthStr = match[2];
      const dayStr = match[3];
      const hour = Number(match[4]);
      const min = Number(match[5]);
      const secStr = match[6];
      const tzSign = match[9];
      const tzHourStr = match[10];
      const tzMinStr = match[11];

      if (!Number.isInteger(hour) || hour < 0 || hour > 23) return false;
      if (!Number.isInteger(min) || min < 0 || min > 59) return false;
      if (secStr !== undefined) {
        const sec = Number(secStr);
        if (!Number.isInteger(sec) || sec < 0 || sec > 59) return false;
      }
      if (yearStr !== undefined && monthStr !== undefined && dayStr !== undefined) {
        const year = Number(yearStr);
        const month = Number(monthStr);
        const day = Number(dayStr);
        if (!isValidGregorianDate(year, month, day)) {
          return false;
        }
      }
      if (tzSign !== undefined && tzHourStr !== undefined && tzMinStr !== undefined) {
        const tzHour = Number(tzHourStr);
        const tzMin = Number(tzMinStr);
        if (tzHour > 14 || tzMin > 59 || (tzHour === 14 && tzMin > 0)) return false;
      }
      return parseHotelTimeToMin(trimmed) !== null;
    };

    const rawFinishesSnake = obj.finishes_at;
    const rawFinishesCamel = obj.finishesAt;
    const hasFinishesSnake = hasOwnDefined('finishes_at');
    const hasFinishesCamel = hasOwnDefined('finishesAt');
    if (
      hasFinishesSnake &&
      hasFinishesCamel &&
      (!isValidFinishTimeValue(rawFinishesSnake) ||
        !isValidFinishTimeValue(rawFinishesCamel) ||
        (rawFinishesSnake as string).trim() !== (rawFinishesCamel as string).trim())
    ) {
      const msg = this.redact(
        `Hotel API POST ${endpoint} returned conflicting finishes_at/finishesAt aliases`,
      );
      throw new HotelApiError(msg, 200, false, this.redact(JSON.stringify(obj)), true);
    }
    if (
      (endpoint === '/clean' || endpoint === '/repair') &&
      ((hasFinishesSnake && !isValidFinishTimeValue(rawFinishesSnake)) ||
        (hasFinishesCamel && !isValidFinishTimeValue(rawFinishesCamel)))
    ) {
      const msg = this.redact(
        `Hotel API POST ${endpoint} returned invalid finishes_at/finishesAt value`,
      );
      throw new HotelApiError(msg, 200, false, this.redact(JSON.stringify(obj)), true);
    }

    const statusStr = typeof obj.status === 'string' ? obj.status.trim().toLowerCase() : '';
    const resultStr = typeof obj.result === 'string' ? obj.result.trim().toLowerCase() : '';
    const universalStatusOk =
      /^(?:ok|success|succeeded|accepted|done|completed)$/.test(statusStr) ||
      /^(?:ok|success|succeeded|accepted|done|completed)$/.test(resultStr);
    const hasValidFinishesAt =
      isValidFinishTimeValue(rawFinishesSnake) || isValidFinishTimeValue(rawFinishesCamel);
    const hasReplyId =
      (typeof rawReplyIdSnake === 'string' && rawReplyIdSnake.trim().length > 0) ||
      (typeof rawReplyIdCamel === 'string' && rawReplyIdCamel.trim().length > 0);

    let hasExplicitConfirmation =
      okFlag.value === true ||
      successFlag.value === true ||
      acceptedFlag.value === true ||
      universalStatusOk;

    if (!hasExplicitConfirmation) {
      switch (endpoint) {
        case '/assign':
          hasExplicitConfirmation =
            assignedFlag.value === true ||
            statusStr === 'assigned' ||
            resultStr === 'assigned' ||
            (echoedBookingMatched && echoedRoomMatched);
          break;
        case '/clean':
          hasExplicitConfirmation =
            cleanedFlag.value === true ||
            dispatchedFlag.value === true ||
            startedFlag.value === true ||
            /^(?:cleaned|dispatched|started|cleaning)$/.test(statusStr) ||
            /^(?:cleaned|dispatched|started|cleaning)$/.test(resultStr) ||
            hasValidFinishesAt;
          break;
        case '/repair':
          hasExplicitConfirmation =
            repairedFlag.value === true ||
            dispatchedFlag.value === true ||
            startedFlag.value === true ||
            /^(?:repaired|dispatched|started|repairing)$/.test(statusStr) ||
            /^(?:repaired|dispatched|started|repairing)$/.test(resultStr) ||
            hasValidFinishesAt;
          break;
        case '/reply':
          hasExplicitConfirmation =
            repliedFlag.value === true ||
            sentFlag.value === true ||
            /^(?:replied|sent)$/.test(statusStr) ||
            /^(?:replied|sent)$/.test(resultStr) ||
            hasReplyId;
          break;
      }
    }

    if (!hasExplicitConfirmation) {
      const msg = this.redact(
        `Hotel API POST ${endpoint} returned unconfirmed acknowledgment`,
      );
      throw new HotelApiError(msg, 200, false, this.redact(JSON.stringify(obj)), true);
    }

    return {
      ok: true,
      hotelTime,
      hotelTimeMin,
      raw: obj,
    };
  }

  private redact(text: string): string {
    return redactSecrets(text, [this.apiKey, ...this.secretsToRedact]);
  }

  private emitWarning(message: string): void {
    const safe = this.redact(message);
    if (this.onWarning) {
      this.onWarning(safe);
    } else {
      console.warn(safe);
    }
  }

  private emitRawLog(entry: HotelApiRawLogEntry): void {
    if (!this.onRawLog) return;
    this.onRawLog({
      ...entry,
      path: this.redact(entry.path),
      error: entry.error ? this.redact(entry.error) : undefined,
      responseBody: entry.responseBody
        ? this.redact(entry.responseBody).slice(0, MAX_LOG_BODY_LEN)
        : undefined,
    });
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    priority: RequestPriority,
    beforeSend?: () => void,
  ): Promise<unknown> {
    const isPost = method === 'POST';
    const url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: 'application/json',
    };
    const serializedBody = body !== undefined ? JSON.stringify(body) : undefined;
    if (serializedBody !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const startMs = Date.now();
      let fetchInvoked = false;
      let controller: AbortController | null = null;
      let timeoutId: NodeJS.Timeout | null = null;
      const clearRequestTimer = (): void => {
        if (timeoutId !== null) {
          clearTimeout(timeoutId);
          timeoutId = null;
        }
      };

      let response: Response;
      try {
        // Keep the single AbortController timeout active across BOTH headers and body read.
        response = await this.rateLimiter.schedule(async () => {
          // Revalidate preconditions right after rate-limiter admission, before invoking fetch.
          beforeSend?.();
          fetchInvoked = true;
          controller = new AbortController();
          timeoutId = setTimeout(() => controller?.abort(), this.requestTimeoutMs);
          try {
            return await this.fetchImpl(url, {
              method,
              headers,
              body: serializedBody,
              signal: controller.signal,
            });
          } catch (err) {
            clearRequestTimer();
            throw err;
          }
        }, priority);
      } catch (err) {
        clearRequestTimer();
        const durationMs = Date.now() - startMs;
        const rawErr = err instanceof Error ? err.message : String(err);
        const isAbort = err instanceof Error && err.name === 'AbortError';
        const message = this.redact(
          isAbort
            ? `Hotel API ${method} ${path} timed out after ${this.requestTimeoutMs}ms`
            : `Hotel API ${method} ${path} network error: ${rawErr}`,
        );
        this.rateLimiter.recordError(message);
        this.emitRawLog({
          method,
          path,
          status: null,
          durationMs,
          attempt,
          error: message,
        });

        // Request never left the process (e.g. limiter cleared) -> not ambiguous, do not retry.
        if (!fetchInvoked) {
          throw new HotelApiError(message, 0, false, message, false);
        }

        // POST mutations may have already committed upstream -> never retry on network/timeout.
        if (isPost) {
          throw new HotelApiError(message, 0, false, message, true);
        }

        if (attempt < this.maxRetries) {
          this.rateLimiter.recordRetry();
          await sleep(computeBackoffMs(attempt));
          continue;
        }
        throw new HotelApiError(message, 0, true, message, false);
      }

      const activeSignal = controller!.signal;
      const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));

      try {
        // Handle 429 immediately so Retry-After cooldown starts BEFORE waiting on slow bodies.
        if (response.status === 429) {
          if (retryAfterMs !== null && retryAfterMs > this.maxRetryAfterMs) {
            void response.body?.cancel().catch(() => {});
            clearRequestTimer();
            this.rateLimiter.penalize(retryAfterMs);
            const message = this.redact(
              `Hotel API ${method} ${path} rate limited (429) with Retry-After ${retryAfterMs}ms exceeding maxRetryAfterMs (${this.maxRetryAfterMs}ms)`,
            );
            this.rateLimiter.recordError(message);
            this.emitRawLog({
              method,
              path,
              status: 429,
              durationMs: Date.now() - startMs,
              attempt,
              error: message,
            });
            throw new HotelApiError(message, 429, false, message, false);
          }

          const delayMs = retryAfterMs ?? computeBackoffMs(attempt);
          this.rateLimiter.penalize(delayMs);

          let redactedBody = '';
          try {
            redactedBody = this.redact(
              await readBoundedBody(response, activeSignal, this.maxBodyBytes),
            );
          } catch (readErr) {
            const rawReadErr = readErr instanceof Error ? readErr.message : String(readErr);
            redactedBody = this.redact(`failed reading 429 body: ${rawReadErr}`);
          } finally {
            clearRequestTimer();
          }

          const message = this.redact(
            `Hotel API ${method} ${path} rate limited (429), retry delay ${delayMs}ms`,
          );
          this.rateLimiter.recordError(message);
          this.emitRawLog({
            method,
            path,
            status: 429,
            durationMs: Date.now() - startMs,
            attempt,
            error: message,
            responseBody: redactedBody,
          });

          // Explicit 429 means rejected before execution -> safe to retry for both GET and POST.
          if (attempt < this.maxRetries) {
            this.rateLimiter.recordRetry();
            continue;
          }
          throw new HotelApiError(message, 429, true, redactedBody, false);
        }

        // Handle all 5xx responses with Retry-After promptly BEFORE waiting on slow bodies.
        if (response.status >= 500 && response.status <= 599 && retryAfterMs !== null) {
          if (retryAfterMs > this.maxRetryAfterMs) {
            void response.body?.cancel().catch(() => {});
            clearRequestTimer();
            this.rateLimiter.penalize(retryAfterMs);
            const message = this.redact(
              `Hotel API ${method} ${path} failed with HTTP ${response.status} and Retry-After ${retryAfterMs}ms exceeding maxRetryAfterMs (${this.maxRetryAfterMs}ms)`,
            );
            this.rateLimiter.recordError(message);
            this.emitRawLog({
              method,
              path,
              status: response.status,
              durationMs: Date.now() - startMs,
              attempt,
              error: message,
            });
            throw new HotelApiError(message, response.status, false, message, isPost);
          }

          this.rateLimiter.penalize(retryAfterMs);

          let redactedBody = '';
          try {
            redactedBody = this.redact(
              await readBoundedBody(response, activeSignal, this.maxBodyBytes),
            );
          } catch (readErr) {
            const rawReadErr = readErr instanceof Error ? readErr.message : String(readErr);
            redactedBody = this.redact(`failed reading ${response.status} body: ${rawReadErr}`);
          } finally {
            clearRequestTimer();
          }

          const message = this.redact(
            `Hotel API ${method} ${path} failed with HTTP ${response.status} (Retry-After ${retryAfterMs}ms)${redactedBody ? `: ${redactedBody.slice(0, 200)}` : ''}`,
          );
          this.rateLimiter.recordError(message);
          this.emitRawLog({
            method,
            path,
            status: response.status,
            durationMs: Date.now() - startMs,
            attempt,
            error: message,
            responseBody: redactedBody,
          });

          // Never retry POST mutations on 5xx even with Retry-After.
          if (!isPost && attempt < this.maxRetries) {
            this.rateLimiter.recordRetry();
            continue;
          }
          throw new HotelApiError(message, response.status, !isPost, redactedBody, isPost);
        }

        let rawText = '';
        try {
          rawText = await readBoundedBody(response, activeSignal, this.maxBodyBytes);
        } catch (err) {
          const durationMs = Date.now() - startMs;
          const isTooLarge = err instanceof ResponseTooLargeError;
          const isAbort = err instanceof Error && err.name === 'AbortError';
          const rawErr = err instanceof Error ? err.message : String(err);
          const message = this.redact(
            isAbort
              ? `Hotel API ${method} ${path} timed out reading body after ${this.requestTimeoutMs}ms`
              : `Hotel API ${method} ${path} failed reading body: ${rawErr}`,
          );
          this.rateLimiter.recordError(message);
          this.emitRawLog({
            method,
            path,
            status: response.status,
            durationMs,
            attempt,
            error: message,
          });

          if (isPost) {
            throw new HotelApiError(message, response.status, false, message, true);
          }

          const canRetryGet = !isTooLarge && attempt < this.maxRetries;
          if (canRetryGet) {
            this.rateLimiter.recordRetry();
            await sleep(computeBackoffMs(attempt));
            continue;
          }
          throw new HotelApiError(message, response.status, !isTooLarge, message, false);
        } finally {
          clearRequestTimer();
        }

        const durationMs = Date.now() - startMs;
        const redactedBody = this.redact(rawText);

        if (response.ok) {
          this.emitRawLog({
            method,
            path,
            status: response.status,
            durationMs,
            attempt,
            responseBody: redactedBody,
          });

          if (!rawText.trim()) {
            if (response.status === 204) {
              return { ok: true };
            }
            if (isPost) {
              const message = this.redact(
                `Hotel API ${method} ${path} returned empty HTTP ${response.status} body`,
              );
              this.rateLimiter.recordError(message);
              throw new HotelApiError(message, response.status, false, redactedBody, true);
            }
            return {};
          }
          try {
            return JSON.parse(rawText) as unknown;
          } catch (err) {
            const rawErr = err instanceof Error ? err.message : String(err);
            const message = this.redact(
              `Hotel API ${method} ${path} returned invalid JSON: ${rawErr}`,
            );
            this.rateLimiter.recordError(message);
            // A 2xx response on POST with malformed JSON may still have committed.
            throw new HotelApiError(message, response.status, false, redactedBody, isPost);
          }
        }

        const isServerError = response.status >= 500 && response.status <= 599;
        const retryable = !isPost && isServerError;
        const ambiguousOutcome = isPost && isServerError;
        const message = this.redact(
          `Hotel API ${method} ${path} failed with HTTP ${response.status}${redactedBody ? `: ${redactedBody.slice(0, 200)}` : ''}`,
        );
        this.rateLimiter.recordError(message);
        this.emitRawLog({
          method,
          path,
          status: response.status,
          durationMs,
          attempt,
          error: message,
          responseBody: redactedBody,
        });

        if (retryable && attempt < this.maxRetries) {
          this.rateLimiter.recordRetry();
          await sleep(computeBackoffMs(attempt));
          continue;
        }

        throw new HotelApiError(
          message,
          response.status,
          retryable,
          redactedBody,
          ambiguousOutcome,
        );
      } finally {
        clearRequestTimer();
      }
    }

    throw new HotelApiError(
      this.redact(`Hotel API ${method} ${path} exhausted retries`),
      0,
      !isPost,
      '',
      isPost,
    );
  }
}
