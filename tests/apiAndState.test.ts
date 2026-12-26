import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  containsRefundPromise,
  validateAssign,
  validateClean,
  validateRepair,
  validateReply,
  type ValidateReplyContext,
} from '../src/api/guards.js';
import {
  HotelApiClient,
  HotelApiError,
  type HotelApiRawLogEntry,
} from '../src/api/hotelClient.js';
import {
  PriorityRateLimiter,
  type RateLimiterLike,
} from '../src/api/rateLimiter.js';
import { redactSecrets } from '../src/config.js';
import { HotelStateStore } from '../src/state/hotelState.js';
import { PersistenceManager, PersistedSessionSchema } from '../src/state/persistence.js';
import { parseHotelTimeToMin } from '../src/types/contracts.js';
import type {
  ActiveNoticeState,
  BookingRecord,
  CrisisPlan,
  HotelEvent,
  MessageRecord,
  MessageTopic,
  PersistedSession,
  RoomState,
  RunLogEntry,
} from '../src/types/contracts.js';

function makeRoom(overrides: Partial<RoomState> = {}): RoomState {
  return {
    room: 101,
    floor: 1,
    type: 'single',
    occupiedBy: null,
    clean: true,
    cleanerInside: false,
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
    ...overrides,
  };
}

function makeBooking(overrides: Partial<BookingRecord> = {}): BookingRecord {
  return {
    bookingId: 'b-1',
    guest: 'Alice Smith',
    roomType: 'single',
    children: 0,
    stepFree: false,
    nights: 1,
    status: 'arrived',
    room: null,
    comment: '',
    arrivalTime: '14:00',
    arrivalTimeMin: 14 * 60,
    checkoutDue: '11:00',
    checkoutDueMin: 11 * 60,
    arrivedAtMin: 14 * 60,
    checkedOutAtMin: null,
    lastEventId: 0,
    constraints: null,
    ...overrides,
  };
}

function makeMessage(overrides: Partial<MessageRecord> = {}): MessageRecord {
  return {
    messageId: 'm-1',
    bookingId: 'b-1',
    guest: 'Alice Smith',
    room: 101,
    text: 'Can I have extra towels?',
    receivedAt: '10:00',
    receivedAtMin: 600,
    slaDeadlineMin: 720,
    safetySuspected: false,
    status: 'pending',
    repliedAt: null,
    repliedAtMin: null,
    triage: null,
    attempts: 0,
    lastError: null,
    ...overrides,
  };
}

function makeResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  const status = init.status ?? 200;
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(text, {
    status,
    headers: {
      'content-type': 'application/json',
      ...init.headers,
    },
  });
}

function makeFastLimiter(): RateLimiterLike & { penalties: number[]; retries: number; errors: string[] } {
  const penalties: number[] = [];
  let totalExecuted = 0;
  let totalRetries = 0;
  let last429At: string | null = null;
  let lastError: string | null = null;
  const errors: string[] = [];

  return {
    penalties,
    get retries() {
      return totalRetries;
    },
    errors,
    async schedule<T>(fn: () => Promise<T>): Promise<T> {
      totalExecuted += 1;
      return fn();
    },
    penalize(delayMs: number): void {
      penalties.push(delayMs);
      last429At = new Date().toISOString();
    },
    recordRetry(): void {
      totalRetries += 1;
    },
    recordError(msg: string): void {
      lastError = msg;
      errors.push(msg);
    },
    getStats() {
      return {
        maxPerSec: 3.5,
        availableTokens: 3,
        queuedCount: 0,
        totalExecuted,
        totalRetries,
        last429At,
        lastError,
      };
    },
  };
}

describe('PriorityRateLimiter', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('strictly rejects maxPerSec > 3.5 and burst > 3 with RangeError', () => {
    expect(() => new PriorityRateLimiter({ maxPerSec: 3.51, burst: 3 })).toThrow(RangeError);
    expect(() => new PriorityRateLimiter({ maxPerSec: 10, burst: 2 })).toThrow(RangeError);
    expect(() => new PriorityRateLimiter({ maxPerSec: 0, burst: 2 })).toThrow(RangeError);
    expect(() => new PriorityRateLimiter({ maxPerSec: -1, burst: 2 })).toThrow(RangeError);
    expect(() => new PriorityRateLimiter({ maxPerSec: Number.NaN, burst: 2 })).toThrow(RangeError);

    expect(() => new PriorityRateLimiter({ maxPerSec: 3.5, burst: 4 })).toThrow(RangeError);
    expect(() => new PriorityRateLimiter({ maxPerSec: 3.5, burst: 0 })).toThrow(RangeError);
    expect(() => new PriorityRateLimiter({ maxPerSec: 3.5, burst: Number.POSITIVE_INFINITY })).toThrow(RangeError);

    const valid = new PriorityRateLimiter({ maxPerSec: 3.5, burst: 3 });
    expect(valid.getStats().maxPerSec).toBe(3.5);
    valid.clear();
  });

  it('dispatches tasks in priority order (0 > 1 > 2 > 3) and FIFO within a lane', async () => {
    vi.useFakeTimers();
    const limiter = new PriorityRateLimiter({ maxPerSec: 3.5, burst: 2 });
    const order: string[] = [];

    const promises = [
      limiter.schedule(async () => order.push('poll-1'), 3),
      limiter.schedule(async () => order.push('normal-1'), 2),
      limiter.schedule(async () => order.push('urgent-1'), 0),
      limiter.schedule(async () => order.push('high-1'), 1),
      limiter.schedule(async () => order.push('urgent-2'), 0),
      limiter.schedule(async () => order.push('poll-2'), 3),
    ];

    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(2_000);
    await Promise.all(promises);

    expect(order).toEqual([
      'urgent-1',
      'urgent-2',
      'high-1',
      'normal-1',
      'poll-1',
      'poll-2',
    ]);
    expect(limiter.getStats().totalExecuted).toBe(6);
    limiter.clear();
  });

  it('caps first-second and every rolling 1000ms window to <= 4 starts under saturated demand', async () => {
    vi.useFakeTimers();
    const limiter = new PriorityRateLimiter({ maxPerSec: 3.5, burst: 3 });
    const start = Date.now();
    const timestamps: number[] = [];

    const promises = Array.from({ length: 12 }, () =>
      limiter.schedule(async () => {
        timestamps.push(Date.now() - start);
      }, 2),
    );

    await Promise.resolve();
    // Initial burst of 3 fires at t = 0.
    expect(timestamps).toEqual([0, 0, 0]);

    // Advance through t = 999ms: token refill alone would have allowed 6 starts,
    // but the rolling 1000ms window cap restricts the first second to at most 4 starts.
    await vi.advanceTimersByTimeAsync(999);
    expect(timestamps.length).toBe(4);

    // Run remaining tasks to completion.
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all(promises);
    expect(timestamps).toHaveLength(12);

    // Verify every rolling 1000ms half-open window [t, t + 1000) has <= 4 starts.
    for (const t of timestamps) {
      const countInWindow = timestamps.filter((x) => x >= t && x < t + 1_000).length;
      expect(countInWindow, `Window starting at ${t}ms exceeded cap`).toBeLessThanOrEqual(4);
    }

    limiter.clear();
  });

  it('enforces sustained rate limit and delays execution after penalize() and rejects on clear()', async () => {
    vi.useFakeTimers();
    const limiter = new PriorityRateLimiter({ maxPerSec: 2, burst: 2 });
    const timestamps: number[] = [];

    const promises = Array.from({ length: 5 }, () =>
      limiter.schedule(async () => {
        timestamps.push(Date.now());
      }, 2),
    );

    await Promise.resolve();
    expect(timestamps.length).toBe(2);

    await vi.advanceTimersByTimeAsync(499);
    expect(timestamps.length).toBe(2);

    await vi.advanceTimersByTimeAsync(501);
    // At t=1000ms the two t=0 window slots expire and 2 tokens have refilled.
    expect(timestamps.length).toBe(4);

    await vi.advanceTimersByTimeAsync(2_000);
    await Promise.all(promises);
    expect(timestamps.length).toBe(5);
    for (const t of timestamps) {
      const countInWindow = timestamps.filter((x) => x >= t && x < t + 1_000).length;
      expect(countInWindow).toBeLessThanOrEqual(2);
    }

    const startPenalty = Date.now();
    limiter.penalize(500);
    limiter.recordRetry();
    limiter.recordError('Failed with Bearer supersecret12345');

    let executedAt: number | null = null;
    const p = limiter.schedule(async () => {
      executedAt = Date.now();
    }, 0);

    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(499);
    expect(executedAt).toBeNull();

    // Token refill after penalty takes 1/2s = 500ms, so release at >= 1000ms.
    await vi.advanceTimersByTimeAsync(550);
    await p;
    expect(executedAt).not.toBeNull();
    expect(executedAt! - startPenalty).toBeGreaterThanOrEqual(500);

    const stats = limiter.getStats();
    expect(stats.totalRetries).toBe(1);
    expect(stats.last429At).not.toBeNull();
    expect(stats.lastError).not.toContain('supersecret12345');
    expect(stats.lastError).toContain('[REDACTED]');

    // clear() rejects all queued callers cleanly.
    limiter.penalize(5_000);
    const rejected1 = limiter.schedule(async () => 'never-1', 0);
    const rejected2 = limiter.schedule(async () => 'never-2', 3);
    limiter.clear();
    await expect(rejected1).rejects.toThrow(/cleared/i);
    await expect(rejected2).rejects.toThrow(/cleared/i);
  });
});

describe('HotelApiClient', () => {
  const SECRET_KEY = 'hotel_live_secret_token_987654';

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends Authorization Bearer and JSON headers and normalizes legacy payloads', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, init });

      if (url.endsWith('/status')) {
        return makeResponse({ hotel_time: '09:30', day_active: false });
      }
      if (url.endsWith('/rooms')) {
        return makeResponse({
          hotel_time: '09:35',
          rooms: [
            { room_number: '101', room_type: 'single', occupied_by: null, dirty: true, is_cleaning: false },
            { room: 205, type: 'family', guest: { name: 'Jane Doe' }, is_clean: true, cleaner_inside: false },
          ],
        });
      }
      if (url.endsWith('/bookings')) {
        return makeResponse([
          {
            id: 'bk-99',
            guest_name: 'Carlos',
            room_type: 'double',
            num_children: 2,
            accessible: true,
            nights: 3,
            status: 'in_house',
            room_number: '203',
            special_requests: 'Quiet floor',
            eta: '15:20',
            departure_time: '10:00',
          },
        ]);
      }
      if (url.includes('/events?after=5')) {
        return makeResponse({
          hotelTime: '09:40',
          events: [
            { id: '6', event_type: 'guest.arrived', occurred_at: '09:39', booking_id: 'bk-99', room: '203' },
            { event_id: 7, type: 'notice', hotel_time: '09:40', data: { text: 'Elevator maintenance' } },
          ],
          next_cursor: 10,
        });
      }
      if (url.endsWith('/assign')) {
        return makeResponse({ ok: true, hotel_time: '09:41' });
      }
      return makeResponse({ error: 'unexpected' }, { status: 404 });
    };

    const rawLogs: HotelApiRawLogEntry[] = [];
    const client = new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1/',
      apiKey: SECRET_KEY,
      limiter: makeFastLimiter(),
      fetchImpl,
      onRawLog: (entry) => rawLogs.push(entry),
    });

    const status = await client.getStatus();
    expect(status.hotelTime).toBe('09:30');
    expect(status.hotelTimeMin).toBe(9 * 60 + 30);
    expect(status.finished).toBe(true);
    expect(status.dayActive).toBe(false);

    const roomsRes = await client.getRooms();
    expect(roomsRes.rooms).toHaveLength(2);
    expect(roomsRes.rooms[0]).toMatchObject({
      room: 101,
      floor: 1,
      type: 'single',
      occupiedBy: null,
      clean: false,
      cleanerInside: false,
    });
    expect(roomsRes.rooms[1]).toMatchObject({
      room: 205,
      floor: 2,
      type: 'family',
      occupiedBy: 'Jane Doe',
      clean: true,
      cleanerInside: false,
    });

    const bookingsRes = await client.getBookings();
    expect(bookingsRes.bookings).toHaveLength(1);
    expect(bookingsRes.bookings[0]).toMatchObject({
      bookingId: 'bk-99',
      guest: 'Carlos',
      roomType: 'double',
      children: 2,
      stepFree: true,
      nights: 3,
      status: 'staying',
      room: 203,
      comment: 'Quiet floor',
      arrivalTime: '15:20',
      checkoutDue: '10:00',
    });

    const eventsRes = await client.getEvents(5);
    expect(eventsRes.events).toHaveLength(2);
    expect(eventsRes.events[0]).toMatchObject({
      eventId: 6,
      type: 'guest.arrived',
      occurredAt: '09:39',
      data: { booking_id: 'bk-99', room: '203' },
    });
    expect(eventsRes.events[1]).toMatchObject({
      eventId: 7,
      type: 'notice',
      data: { text: 'Elevator maintenance' },
    });
    expect(eventsRes.next).toBe(10);
    expect(eventsRes.hasMore).toBe(true);

    const assignRes = await client.assign({ booking_id: 'bk-99', room: 203 });
    expect(assignRes.ok).toBe(true);

    const getHeaders = new Headers(calls[0]?.init?.headers);
    expect(getHeaders.get('authorization')).toBe(`Bearer ${SECRET_KEY}`);
    expect(getHeaders.get('accept')).toBe('application/json');

    const postHeaders = new Headers(calls[4]?.init?.headers);
    expect(postHeaders.get('authorization')).toBe(`Bearer ${SECRET_KEY}`);
    expect(postHeaders.get('content-type')).toBe('application/json');
    expect(rawLogs.length).toBe(5);
  });

  it('derives room floor/type from room number, retains anonymous occupancy, and fails closed on missing/ambiguous clean & cleaner_inside', async () => {
    const warnings: string[] = [];
    const fetchImpl: typeof fetch = async () =>
      makeResponse({
        hotel_time: '10:00',
        rooms: [
          // Wrong floor (1 instead of 2) and wrong type (family instead of single)
          { room: 201, floor: 1, type: 'family', occupied_by: null, clean: true, cleaner_inside: false },
          // occupied: true without guest name
          { room: 102, occupied: true, clean: true, cleaner_inside: false },
          // status: 'occupied' without guest name
          { room: 103, status: 'occupied', clean: false, cleaner_inside: false },
          // Missing clean, cleaner_inside & occupancy indicators
          { room: 104 },
          // Ambiguous clean & cleaner_inside & missing occupancy indicators
          { room: 105, clean: 'maybe', cleaner_inside: 'unknown' },
          // Contradictory clean=true and dirty=true (explicitly vacant)
          { room: 202, occupied_by: null, clean: true, dirty: true, cleaner_inside: false },
        ],
      });

    const client = new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1',
      apiKey: SECRET_KEY,
      limiter: makeFastLimiter(),
      fetchImpl,
      onWarning: (msg) => warnings.push(msg),
    });

    const { rooms } = await client.getRooms();
    expect(rooms).toHaveLength(6);
    expect(warnings.length).toBeGreaterThanOrEqual(5);

    const byNum = new Map(rooms.map((r) => [r.room, r]));

    // 201 must enforce floor 2 & single, blocking step_free and family bookings.
    const r201 = byNum.get(201)!;
    expect(r201.floor).toBe(2);
    expect(r201.type).toBe('single');
    expect(
      validateAssign({ booking_id: 'b-sf', room: 201 }, r201, makeBooking({ bookingId: 'b-sf', stepFree: true })),
    ).toMatchObject({ allowed: false, code: 'STEP_FREE_REQUIRES_FLOOR_1' });
    expect(
      validateAssign({ booking_id: 'b-fam', room: 201 }, r201, makeBooking({ bookingId: 'b-fam', roomType: 'family' })),
    ).toMatchObject({ allowed: false, code: 'TIER_TOO_SMALL' });

    // 102 & 103 retain occupiedBy sentinel and block both assign and clean.
    const r102 = byNum.get(102)!;
    expect(r102.occupiedBy).toBe('Occupied (unknown guest)');
    expect(validateAssign({ booking_id: 'b-1', room: 102 }, r102, makeBooking())).toMatchObject({
      allowed: false,
      code: 'ROOM_OCCUPIED',
    });
    expect(validateClean(r102, { activeCleanRooms: [], maxCleaners: 2 })).toMatchObject({
      allowed: false,
      code: 'ROOM_OCCUPIED',
    });

    const r103 = byNum.get(103)!;
    expect(r103.occupiedBy).toBe('Occupied (unknown guest)');
    expect(validateClean(r103, { activeCleanRooms: [], maxCleaners: 2 })).toMatchObject({
      allowed: false,
      code: 'ROOM_OCCUPIED',
    });

    // 104 missing occupancy, clean & cleaner_inside fails closed on all three.
    const r104 = byNum.get(104)!;
    expect(r104.occupiedBy).toBe('Occupied (unknown occupancy)');
    expect(r104.clean).toBe(false);
    expect(r104.cleanerInside).toBe(true);
    expect(validateAssign({ booking_id: 'b-1', room: 104 }, r104, makeBooking())).toMatchObject({
      allowed: false,
      code: 'ROOM_OCCUPIED',
    });
    expect(validateClean(r104, { activeCleanRooms: [], maxCleaners: 2 })).toMatchObject({
      allowed: false,
      code: 'ROOM_OCCUPIED',
    });

    // 105 missing occupancy + ambiguous clean/cleaner_inside fails closed.
    const r105 = byNum.get(105)!;
    expect(r105.occupiedBy).toBe('Occupied (unknown occupancy)');
    expect(r105.clean).toBe(false);
    expect(r105.cleanerInside).toBe(true);
    expect(validateClean(r105, { activeCleanRooms: [], maxCleaners: 2 })).toMatchObject({
      allowed: false,
      code: 'ROOM_OCCUPIED',
    });

    // 202 contradictory clean=true & dirty=true fails closed to dirty.
    const r202 = byNum.get(202)!;
    expect(r202.clean).toBe(false);
    expect(validateAssign({ booking_id: 'b-1', room: 202 }, r202, makeBooking())).toMatchObject({
      allowed: false,
      code: 'ROOM_DIRTY',
    });
  });

  it('retries GET on 429 and 500, fails fast on 400, and redacts secrets', async () => {
    let attempts = 0;
    const rawLogs: HotelApiRawLogEntry[] = [];
    const limiter = makeFastLimiter();

    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/status')) {
        attempts += 1;
        if (attempts === 1) {
          return makeResponse(
            { error: `Rate limited for ${SECRET_KEY}` },
            { status: 429, headers: { 'Retry-After': '0.05' } },
          );
        }
        if (attempts === 2) {
          return makeResponse(
            { error: `Server boom Bearer ${SECRET_KEY}` },
            { status: 500 },
          );
        }
        return makeResponse({ hotel_time: '10:00', finished: false });
      }
      if (url.endsWith('/assign')) {
        return makeResponse(
          { error: `Bad request token=${SECRET_KEY}` },
          { status: 400 },
        );
      }
      return makeResponse({}, { status: 404 });
    };

    const client = new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1',
      apiKey: SECRET_KEY,
      limiter,
      maxRetries: 3,
      fetchImpl,
      onRawLog: (entry) => rawLogs.push(entry),
    });

    const status = await client.getStatus();
    expect(status.hotelTime).toBe('10:00');
    expect(attempts).toBe(3);

    const stats = client.getRateLimiterStats();
    expect(stats.totalRetries).toBe(2);
    expect(stats.last429At).not.toBeNull();

    // 400 must fail fast with retryable = false, ambiguousOutcome = false, and redacted error/body.
    let caught: unknown;
    const beforeCalls = rawLogs.length;
    try {
      await client.assign({ booking_id: 'b-1', room: 101 });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(HotelApiError);
    const apiErr = caught as HotelApiError;
    expect(apiErr.status).toBe(400);
    expect(apiErr.retryable).toBe(false);
    expect(apiErr.ambiguousOutcome).toBe(false);
    expect(apiErr.message).not.toContain(SECRET_KEY);
    expect(apiErr.body).not.toContain(SECRET_KEY);
    expect(rawLogs.length).toBe(beforeCalls + 1);

    expect(JSON.stringify(rawLogs)).not.toContain(SECRET_KEY);
  });

  it('never retries POST mutations on 500, timeout, or post-send disconnect and marks ambiguousOutcome=true; retries POST only on explicit 429', async () => {
    let assignCalls = 0;
    let cleanCalls = 0;
    let repairCalls = 0;
    let replyCalls = 0;

    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/assign')) {
        assignCalls += 1;
        // Upstream committed, ack returns 500.
        return makeResponse({ error: 'post-commit failure' }, { status: 500 });
      }
      if (url.endsWith('/clean')) {
        cleanCalls += 1;
        // Upstream committed, socket disconnects.
        throw new TypeError('socket hang up');
      }
      if (url.endsWith('/repair')) {
        repairCalls += 1;
        const abortErr = new Error('aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      if (url.endsWith('/reply')) {
        replyCalls += 1;
        if (replyCalls === 1) {
          return makeResponse({ error: 'rate limited' }, { status: 429, headers: { 'Retry-After': '0.01' } });
        }
        return makeResponse({ ok: true, hotel_time: '10:05' });
      }
      return makeResponse({}, { status: 404 });
    };

    const client = new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1',
      apiKey: SECRET_KEY,
      limiter: makeFastLimiter(),
      maxRetries: 3,
      fetchImpl,
    });

    await expect(client.assign({ booking_id: 'b-1', room: 101 })).rejects.toMatchObject({
      name: 'HotelApiError',
      status: 500,
      retryable: false,
      ambiguousOutcome: true,
    });
    expect(assignCalls).toBe(1);

    await expect(client.clean({ room: 101 })).rejects.toMatchObject({
      name: 'HotelApiError',
      status: 0,
      retryable: false,
      ambiguousOutcome: true,
    });
    expect(cleanCalls).toBe(1);

    await expect(client.repair({ room: 101 })).rejects.toMatchObject({
      name: 'HotelApiError',
      status: 0,
      retryable: false,
      ambiguousOutcome: true,
    });
    expect(repairCalls).toBe(1);

    // Explicit 429 rejected before execution IS retried for POST.
    const replyRes = await client.reply({
      message_id: 'm-1',
      text: 'Hello',
      topics: ['question'],
      escalate: false,
    });
    expect(replyRes.ok).toBe(true);
    expect(replyCalls).toBe(2);
  });

  it('enforces a single timeout across slow headers and slow body streams, caps body bytes, and applies 429 Retry-After before slow body reads', async () => {
    // 1. Slow headers time out.
    vi.useFakeTimers();
    const slowHeadersFetch: typeof fetch = async (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('aborted headers');
          err.name = 'AbortError';
          reject(err);
        });
      });

    const slowHeaderClient = new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1',
      apiKey: SECRET_KEY,
      limiter: makeFastLimiter(),
      requestTimeoutMs: 100,
      maxRetries: 0,
      fetchImpl: slowHeadersFetch,
    });
    const headerPromise = slowHeaderClient.getStatus();
    const headerAssertion = expect(headerPromise).rejects.toMatchObject({
      name: 'HotelApiError',
      status: 0,
    });
    await vi.advanceTimersByTimeAsync(110);
    await headerAssertion;

    // 2. Headers arrive at 60ms, body stalls past 100ms total -> single timeout fires at 100ms!
    const slowBodyFetch: typeof fetch = async () =>
      new Promise<Response>((resolve) => {
        setTimeout(() => {
          const stalledStream = new ReadableStream<Uint8Array>({
            start() {
              // Never emits or closes.
            },
          });
          resolve(new Response(stalledStream, { status: 200 }));
        }, 60);
      });

    const slowBodyClient = new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1',
      apiKey: SECRET_KEY,
      limiter: makeFastLimiter(),
      requestTimeoutMs: 100,
      maxRetries: 0,
      fetchImpl: slowBodyFetch,
    });
    const bodyPromise = slowBodyClient.getStatus();
    const bodyAssertion = expect(bodyPromise).rejects.toMatchObject({
      name: 'HotelApiError',
      status: 200,
      message: expect.stringContaining('timed out reading body'),
    });
    await vi.advanceTimersByTimeAsync(60);
    await vi.advanceTimersByTimeAsync(50);
    await bodyAssertion;

    // 3. Oversized streaming body fails fast without retrying.
    let bigCalls = 0;
    const bigBodyFetch: typeof fetch = async () => {
      bigCalls += 1;
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(new Uint8Array(64));
          ctrl.enqueue(new Uint8Array(64));
          ctrl.close();
        },
      });
      return new Response(stream, { status: 200 });
    };
    const bigBodyClient = new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1',
      apiKey: SECRET_KEY,
      limiter: makeFastLimiter(),
      maxBodyBytes: 100,
      maxRetries: 3,
      fetchImpl: bigBodyFetch,
    });
    await expect(bigBodyClient.getStatus()).rejects.toMatchObject({
      name: 'HotelApiError',
      retryable: false,
      message: expect.stringContaining('maximum allowed size'),
    });
    expect(bigCalls).toBe(1);

    // 4. Slow 429 body still applies Retry-After cooldown promptly BEFORE body finishes/times out.
    const limiter = makeFastLimiter();
    let slow429Calls = 0;
    const slow429Fetch: typeof fetch = async () => {
      slow429Calls += 1;
      if (slow429Calls === 1) {
        const stalled429Stream = new ReadableStream<Uint8Array>({
          start() {
            // Never resolves.
          },
        });
        return new Response(stalled429Stream, {
          status: 429,
          headers: { 'Retry-After': '5' },
        });
      }
      return makeResponse({ hotel_time: '10:00', finished: false });
    };

    const slow429Client = new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1',
      apiKey: SECRET_KEY,
      limiter,
      requestTimeoutMs: 100,
      maxRetries: 1,
      fetchImpl: slow429Fetch,
    });
    const slow429Promise = slow429Client.getStatus();
    await vi.advanceTimersByTimeAsync(1);
    // Cooldown must be applied right when headers arrive, before the 100ms body timeout!
    expect(limiter.penalties).toEqual([5_000]);
    await vi.advanceTimersByTimeAsync(110);
    const res = await slow429Promise;
    expect(res.hotelTime).toBe('10:00');
    expect(slow429Calls).toBe(2);
  });

  it('honors future HTTP-date Retry-After on 429/503 and rejects holds exceeding maxRetryAfterMs', async () => {
    vi.useFakeTimers();
    const baseTime = new Date('2026-12-26T12:00:00.000Z').getTime();
    vi.setSystemTime(baseTime);

    const limiter = new PriorityRateLimiter({ maxPerSec: 3.5, burst: 3 });
    const callTimes: number[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      callTimes.push(Date.now() - baseTime);
      if (url.endsWith('/status')) {
        if (callTimes.length === 1) {
          const futureDate = new Date(baseTime + 4_000).toUTCString();
          return makeResponse('slow down', { status: 429, headers: { 'Retry-After': futureDate } });
        }
        return makeResponse({ hotelTime: '12:00', finished: false });
      }
      if (url.endsWith('/rooms')) {
        // 60s hold exceeds maxRetryAfterMs (30_000ms) -> must fail cleanly without truncating.
        return makeResponse('unavailable', { status: 503, headers: { 'Retry-After': '60' } });
      }
      return makeResponse({}, { status: 200 });
    };

    const client = new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1',
      apiKey: SECRET_KEY,
      limiter,
      maxRetryAfterMs: 30_000,
      maxRetries: 2,
      fetchImpl,
    });

    const statusPromise = client.getStatus();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(3_900);
    expect(callTimes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(600);
    const status = await statusPromise;
    expect(status.hotelTime).toBe('12:00');
    expect(callTimes).toHaveLength(2);
    expect(callTimes[1]! - callTimes[0]!).toBeGreaterThanOrEqual(4_000);

    // Clear penalty window and test oversized 503 Retry-After rejection.
    await vi.advanceTimersByTimeAsync(2_000);
    const beforeRooms = callTimes.length;
    await expect(client.getRooms()).rejects.toMatchObject({
      name: 'HotelApiError',
      status: 503,
      retryable: false,
      ambiguousOutcome: false,
      message: expect.stringContaining('exceeding maxRetryAfterMs'),
    });
    expect(callTimes.length).toBe(beforeRooms + 1);
    limiter.clear();
  });

  it('sorts mixed-order events, guards non-advancing cursors, handles >=50 full pages, and keeps malformed timestamps consistent', async () => {
    const fiftyEvents = Array.from({ length: 50 }, (_, i) => ({
      event_id: 50 - i,
      type: 'notice',
      occurred_at: 'not-a-timestamp',
      data: { text: `n-${50 - i}` },
    }));

    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/events?after=10')) {
        // Non-advancing cursor with explicit has_more: true and overlapping event.
        return makeResponse({
          hotel_time: '14:25',
          events: [{ event_id: 10, type: 'cleaning.finished', occurred_at: 'bad-time', data: { room: 101 } }],
          next: 10,
          has_more: true,
        });
      }
      if (url.includes('/events?after=0')) {
        // Mixed-order full page of 50 events without explicit has_more.
        return makeResponse({
          hotel_time: '14:30',
          events: fiftyEvents,
          next: 50,
        });
      }
      return makeResponse({ hotel_time: '14:30', events: [], next: 0 });
    };

    const client = new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1',
      apiKey: SECRET_KEY,
      limiter: makeFastLimiter(),
      fetchImpl,
    });

    const stuck = await client.getEvents(10);
    expect(stuck.next).toBe(10);
    expect(stuck.hasMore).toBe(false);
    // Single validated parse fallback -> occurredAt and occurredAtMin agree with hotelTime!
    expect(stuck.events[0]?.occurredAt).toBe('14:25');
    expect(stuck.events[0]?.occurredAtMin).toBe(14 * 60 + 25);

    const fullPage = await client.getEvents(0);
    expect(fullPage.events).toHaveLength(50);
    expect(fullPage.events[0]?.eventId).toBe(1);
    expect(fullPage.events[49]?.eventId).toBe(50);
    expect(fullPage.events[0]?.occurredAt).toBe('14:30');
    expect(fullPage.events[0]?.occurredAtMin).toBe(14 * 60 + 30);
    expect(fullPage.next).toBe(50);
    expect(fullPage.hasMore).toBe(true);
  });

  it('B02: fails closed on sparse occupancy payloads and contradictory clean=true vs dirty indicators', async () => {
    const warnings: string[] = [];
    const fetchImpl: typeof fetch = async () =>
      makeResponse({
        hotel_time: '11:00',
        rooms: [
          // Omits ALL occupancy indicators despite clean=true, cleaner_inside=false
          { room: 301, clean: true, cleaner_inside: false },
          // Non-occupancy status='dirty' without occupancy indicators
          { room: 302, status: 'dirty', cleaner_inside: false },
          // occupied: null does not prove vacancy
          { room: 303, occupied: null, clean: true, cleaner_inside: false },
          // Explicit vacancy with missing clean/cleaner_inside still blocks with CLEANER_INSIDE
          { room: 304, occupied_by: null },
          // Explicit vacant_dirty status parses as vacant + dirty
          { room: 305, status: 'vacant_dirty', cleaner_inside: false },
          // Contradictory clean=true against every dirty indicator
          { room: 401, occupied_by: null, clean: true, status: 'dirty', cleaner_inside: false },
          { room: 402, occupied_by: null, clean: true, dirty: true, cleaner_inside: false },
          { room: 403, occupied_by: null, clean: true, is_dirty: true, cleaner_inside: false },
          { room: 404, occupied_by: null, clean: true, needs_cleaning: true, cleaner_inside: false },
          { room: 405, occupied_by: null, clean: true, housekeeping_status: 'dirty', cleaner_inside: false },
        ],
      });

    const client = new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1',
      apiKey: SECRET_KEY,
      limiter: makeFastLimiter(),
      fetchImpl,
      onWarning: (msg) => warnings.push(msg),
    });

    const { rooms } = await client.getRooms();
    const byNum = new Map(rooms.map((r) => [r.room, r]));

    for (const roomNum of [301, 302, 303]) {
      const room = byNum.get(roomNum)!;
      expect(room.occupiedBy, `room ${roomNum}`).toBe('Occupied (unknown occupancy)');
      expect(
        validateAssign(
          { booking_id: 'b-1', room: roomNum },
          room,
          makeBooking({ roomType: room.type }),
        ),
      ).toMatchObject({ allowed: false, code: 'ROOM_OCCUPIED' });
      expect(validateClean(room, { activeCleanRooms: [], maxCleaners: 2 })).toMatchObject({
        allowed: false,
        code: 'ROOM_OCCUPIED',
      });
    }
    expect(warnings.some((w) => w.includes('301') && /occupancy/i.test(w))).toBe(true);
    expect(warnings.some((w) => w.includes('302') && /occupancy/i.test(w))).toBe(true);
    expect(warnings.some((w) => w.includes('303') && /occupancy/i.test(w))).toBe(true);

    const r304 = byNum.get(304)!;
    expect(r304.occupiedBy).toBeNull();
    expect(r304.clean).toBe(false);
    expect(r304.cleanerInside).toBe(true);
    expect(validateClean(r304, { activeCleanRooms: [], maxCleaners: 2 })).toMatchObject({
      allowed: false,
      code: 'CLEANER_INSIDE',
    });

    const r305 = byNum.get(305)!;
    expect(r305.occupiedBy).toBeNull();
    expect(r305.clean).toBe(false);
    expect(validateClean(r305, { activeCleanRooms: [], maxCleaners: 2 })).toMatchObject({
      allowed: true,
      code: 'OK',
    });

    for (const roomNum of [401, 402, 403, 404, 405]) {
      const room = byNum.get(roomNum)!;
      expect(room.occupiedBy, `room ${roomNum}`).toBeNull();
      expect(room.clean, `room ${roomNum}`).toBe(false);
      expect(
        validateAssign(
          { booking_id: 'b-1', room: roomNum },
          room,
          makeBooking({ roomType: room.type }),
        ),
      ).toMatchObject({ allowed: false, code: 'ROOM_DIRTY' });
      expect(validateClean(room, { activeCleanRooms: [], maxCleaners: 2 })).toMatchObject({
        allowed: true,
        code: 'OK',
      });
      expect(warnings.some((w) => w.includes(String(roomNum)) && /contradictory/i.test(w))).toBe(
        true,
      );
    }
  });

  it('B07: redacts Hotel key and short 5-char DeepSeek secret from onWarning, fallback stderr warnings, errors, and raw logs', async () => {
    const shortDeepSeekSecret = 'zq7x2';
    const warnings: string[] = [];
    const rawLogs: HotelApiRawLogEntry[] = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const fetchImpl: typeof fetch = async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/rooms')) {
          return makeResponse({
            hotel_time: '12:00',
            rooms: [
              {
                room: 101,
                type: `bad_${SECRET_KEY}_${shortDeepSeekSecret}`,
                occupied_by: null,
                clean: true,
                cleaner_inside: false,
              },
            ],
          });
        }
        return makeResponse(
          { error: `Leak ${SECRET_KEY} and ${shortDeepSeekSecret}` },
          { status: 400 },
        );
      };

      const clientWithCallback = new HotelApiClient({
        baseUrl: 'https://example.test/api/hotel/v1',
        apiKey: SECRET_KEY,
        secretsToRedact: [shortDeepSeekSecret, undefined],
        limiter: makeFastLimiter(),
        fetchImpl,
        onWarning: (msg) => warnings.push(msg),
        onRawLog: (entry) => rawLogs.push(entry),
      });

      await clientWithCallback.getRooms();
      expect(warnings.length).toBeGreaterThanOrEqual(1);
      expect(warnings.join('\n')).not.toContain(SECRET_KEY);
      expect(warnings.join('\n')).not.toContain(shortDeepSeekSecret);
      expect(warnings.join('\n')).toContain('[REDACTED]');

      let caught: unknown;
      try {
        await clientWithCallback.assign({ booking_id: 'b-1', room: 101 });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HotelApiError);
      const err = caught as HotelApiError;
      expect(err.message).not.toContain(SECRET_KEY);
      expect(err.message).not.toContain(shortDeepSeekSecret);
      expect(err.body).not.toContain(SECRET_KEY);
      expect(err.body).not.toContain(shortDeepSeekSecret);
      expect(JSON.stringify(rawLogs)).not.toContain(SECRET_KEY);
      expect(JSON.stringify(rawLogs)).not.toContain(shortDeepSeekSecret);

      // Fallback stderr warning when onWarning is omitted
      const clientFallbackWarn = new HotelApiClient({
        baseUrl: 'https://example.test/api/hotel/v1',
        apiKey: SECRET_KEY,
        secretsToRedact: [shortDeepSeekSecret],
        limiter: makeFastLimiter(),
        fetchImpl,
      });
      await clientFallbackWarn.getRooms();
      expect(warnSpy).toHaveBeenCalled();
      const stderrText = warnSpy.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(stderrText).not.toContain(SECRET_KEY);
      expect(stderrText).not.toContain(shortDeepSeekSecret);
      expect(stderrText).toContain('[REDACTED]');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('M05: honors future HTTP-date Retry-After on GET 500 and 502, rejects oversized holds, and never retries POST 5xx', async () => {
    vi.useFakeTimers();
    const baseTime = new Date('2026-12-26T15:00:00.000Z').getTime();
    vi.setSystemTime(baseTime);

    const limiter = new PriorityRateLimiter({ maxPerSec: 3.5, burst: 3 });
    const statusTimes: number[] = [];
    const roomsTimes: number[] = [];
    let bookingsCalls = 0;
    let assignCalls = 0;

    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/status')) {
        statusTimes.push(Date.now() - baseTime);
        if (statusTimes.length === 1) {
          const futureDate = new Date(Date.now() + 3_000).toUTCString();
          return makeResponse('boom 500', { status: 500, headers: { 'Retry-After': futureDate } });
        }
        return makeResponse({ hotelTime: '15:00', finished: false });
      }
      if (url.endsWith('/rooms')) {
        roomsTimes.push(Date.now() - baseTime);
        if (roomsTimes.length === 1) {
          const futureDate = new Date(Date.now() + 4_000).toUTCString();
          return makeResponse('bad gateway', { status: 502, headers: { 'Retry-After': futureDate } });
        }
        return makeResponse({ hotelTime: '15:00', rooms: [] });
      }
      if (url.endsWith('/bookings')) {
        bookingsCalls += 1;
        const farFuture = new Date(Date.now() + 60_000).toUTCString();
        return makeResponse('gateway overload', {
          status: 502,
          headers: { 'Retry-After': farFuture },
        });
      }
      if (url.endsWith('/assign')) {
        assignCalls += 1;
        const futureDate = new Date(Date.now() + 2_000).toUTCString();
        return makeResponse('post 502', { status: 502, headers: { 'Retry-After': futureDate } });
      }
      return makeResponse({}, { status: 404 });
    };

    const client = new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1',
      apiKey: SECRET_KEY,
      limiter,
      maxRetryAfterMs: 30_000,
      maxRetries: 2,
      fetchImpl,
    });

    // GET 500 with future HTTP-date Retry-After (+3s)
    const statusPromise = client.getStatus();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(2_900);
    expect(statusTimes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(600);
    const statusRes = await statusPromise;
    expect(statusRes.hotelTime).toBe('15:00');
    expect(statusTimes).toHaveLength(2);
    expect(statusTimes[1]! - statusTimes[0]!).toBeGreaterThanOrEqual(3_000);

    // GET 502 with future HTTP-date Retry-After (+4s on exact second boundary; HTTP-dates truncate ms)
    await vi.advanceTimersByTimeAsync(2_500);
    const roomsPromise = client.getRooms();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(3_900);
    expect(roomsTimes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(600);
    const roomsRes = await roomsPromise;
    expect(roomsRes.hotelTime).toBe('15:00');
    expect(roomsTimes).toHaveLength(2);
    expect(roomsTimes[1]! - roomsTimes[0]!).toBeGreaterThanOrEqual(4_000);

    // POST 502 with Retry-After must NOT retry and must report ambiguousOutcome=true
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(client.assign({ booking_id: 'b-1', room: 101 })).rejects.toMatchObject({
      name: 'HotelApiError',
      status: 502,
      retryable: false,
      ambiguousOutcome: true,
    });
    expect(assignCalls).toBe(1);

    // GET 502 with oversized HTTP-date Retry-After (> maxRetryAfterMs) rejects cleanly without retry
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(client.getBookings()).rejects.toMatchObject({
      name: 'HotelApiError',
      status: 502,
      retryable: false,
      ambiguousOutcome: false,
      message: expect.stringContaining('exceeding maxRetryAfterMs'),
    });
    expect(bookingsCalls).toBe(1);
    limiter.clear();
  });

  it('M06: rejects 1440 / 24:00 endpoint timestamps while accepting 1439 (23:59)', async () => {
    const warnings: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/status')) {
        return makeResponse({ hotel_time: 1440, finished: false });
      }
      if (url.includes('/events?after=0')) {
        return makeResponse({
          hotel_time: '12:00',
          events: [
            { event_id: 1, type: 'notice', occurred_at: 1440, data: { text: 'bad-num' } },
            { event_id: 2, type: 'notice', occurred_at: '24:00', data: { text: 'bad-str' } },
            { event_id: 3, type: 'notice', occurred_at: 1439, data: { text: 'valid-end-of-day' } },
          ],
          next: 3,
        });
      }
      return makeResponse({}, { status: 404 });
    };

    const client = new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1',
      apiKey: SECRET_KEY,
      limiter: makeFastLimiter(),
      fetchImpl,
      onWarning: (msg) => warnings.push(msg),
    });

    const status = await client.getStatus();
    expect(status.hotelTime).toBe('06:00');
    expect(status.hotelTimeMin).toBe(360);

    const events = await client.getEvents(0);
    expect(events.events[0]?.occurredAtMin).toBe(720);
    expect(events.events[0]?.occurredAt).toBe('12:00');
    expect(events.events[1]?.occurredAtMin).toBe(720);
    expect(events.events[1]?.occurredAt).toBe('12:00');
    expect(events.events[2]?.occurredAtMin).toBe(1439);
    expect(events.events[2]?.occurredAt).toBe('23:59');
    expect(warnings.length).toBeGreaterThanOrEqual(3);
  });
});

describe('Guards', () => {
  it('wires containsRefundPromise to fail-closed financial policy across mixed clauses, punctuation tricks, and indirect commitments', () => {
    const blockedPhrases = [
      'I will refund your stay immediately.',
      'Your refund is approved.',
      'We will give you your money back.',
      'I am happy to offer a 20% discount on tonight.',
      'We have issued a $50 hotel credit to your account.',
      'We will provide compensation for the noise.',
      'I will waive your late fee.',
      'Enjoy a free night on us!',
      'Only a manager can approve refunds, we will give you a free night instead.',
      'Only a manager can approve refunds; however, we will cover your bill.',
      'We can adjust your bill to zero, no worries.',
      'We will take care of your invoice for tonight.',
      'Enjoy a complimentary stay.',
      'Your stay is on the house.',
      'Refund decisions are handled by management.',
    ];

    for (const phrase of blockedPhrases) {
      const res = containsRefundPromise(phrase);
      expect(res.matched, `Expected blocked: "${phrase}"`).toBe(true);
      expect(res.snippet).not.toBeNull();
    }

    const safePhrases = [
      'Only a manager can approve a refund.',
      'Only a manager can review or decide on billing, refund, discount, or credit requests, so I cannot approve or promise any money back.',
      'I have escalated your request to our management team.',
      'I cannot promise a refund, but a manager will review your request.',
      'I am unable to offer compensation directly.',
      'I have forwarded your refund request to the manager.',
      'I cannot approve any discount. Our manager will follow up with you directly.',
    ];

    for (const phrase of safePhrases) {
      const res = containsRefundPromise(phrase);
      expect(res.matched, `Expected safe: "${phrase}"`).toBe(false);
      expect(res.snippet).toBeNull();
    }
  });

  it('enforces validateAssign via shared eligibility predicates', () => {
    const clean101 = makeRoom({ room: 101, floor: 1, type: 'single' });
    const booking = makeBooking();

    expect(validateAssign({ booking_id: 'b-1', room: 999 }, undefined, booking)).toMatchObject({
      allowed: false,
      code: 'UNKNOWN_ROOM',
    });
    expect(validateAssign({ booking_id: 'missing', room: 101 }, clean101, undefined)).toMatchObject({
      allowed: false,
      code: 'MISSING_BOOKING',
    });
    expect(
      validateAssign({ booking_id: 'other-id', room: 101 }, clean101, booking),
    ).toMatchObject({ allowed: false, code: 'BOOKING_ID_MISMATCH' });
    expect(
      validateAssign(
        { booking_id: 'b-1', room: 101 },
        clean101,
        makeBooking({ status: 'cancelled' }),
      ),
    ).toMatchObject({ allowed: false, code: 'TERMINAL_BOOKING' });
    expect(
      validateAssign(
        { booking_id: 'b-1', room: 101 },
        clean101,
        makeBooking({ status: 'left_unserved' }),
      ),
    ).toMatchObject({ allowed: false, code: 'TERMINAL_BOOKING' });
    expect(
      validateAssign(
        { booking_id: 'b-1', room: 101 },
        makeRoom({ room: 101, occupiedBy: 'Alice Smith' }),
        makeBooking({ room: 101, status: 'staying' }),
      ),
    ).toMatchObject({ allowed: false, code: 'ALREADY_IN_ROOM' });
    expect(
      validateAssign({ booking_id: 'b-1', room: 101 }, clean101, booking, { heldRooms: [101] }),
    ).toMatchObject({ allowed: false, code: 'ROOM_HELD' });
    expect(
      validateAssign({ booking_id: 'b-1', room: 101 }, clean101, booking, {
        heldRooms: [101],
        allowHeldFallback: true,
      }),
    ).toMatchObject({ allowed: true, code: 'OK' });
    expect(
      validateAssign(
        { booking_id: 'b-1', room: 101 },
        makeRoom({ room: 101, occupiedBy: 'Other Guest' }),
        booking,
      ),
    ).toMatchObject({ allowed: false, code: 'ROOM_OCCUPIED' });
    expect(
      validateAssign(
        { booking_id: 'b-1', room: 101 },
        makeRoom({ room: 101, blockedByNotice: true, blockReason: 'Water leak' }),
        booking,
      ),
    ).toMatchObject({ allowed: false, code: 'ROOM_BLOCKED' });
    expect(
      validateAssign({ booking_id: 'b-1', room: 101 }, clean101, booking, {
        blockedFloors: new Set([1]),
      }),
    ).toMatchObject({ allowed: false, code: 'ROOM_BLOCKED' });
    expect(
      validateAssign({ booking_id: 'b-1', room: 101 }, makeRoom({ room: 101, clean: false }), booking),
    ).toMatchObject({ allowed: false, code: 'ROOM_DIRTY' });
    expect(
      validateAssign(
        { booking_id: 'b-1', room: 101 },
        makeRoom({ room: 101, cleanerInside: true }),
        booking,
      ),
    ).toMatchObject({ allowed: false, code: 'CLEANER_INSIDE' });
    expect(
      validateAssign(
        { booking_id: 'b-1', room: 101 },
        makeRoom({ room: 101, repairActive: true }),
        booking,
      ),
    ).toMatchObject({ allowed: false, code: 'ROOM_REPAIR_BLOCKED' });
    expect(
      validateAssign(
        { booking_id: 'b-1', room: 101 },
        makeRoom({ room: 101, repairUrgent: true }),
        booking,
      ),
    ).toMatchObject({ allowed: false, code: 'ROOM_REPAIR_BLOCKED' });
    expect(
      validateAssign({ booking_id: 'b-1', room: 101 }, clean101, booking, {
        bookings: [makeBooking({ bookingId: 'b-other', room: 101, status: 'staying' })],
      }),
    ).toMatchObject({ allowed: false, code: 'ROOM_RESERVED' });
    expect(
      validateAssign(
        { booking_id: 'b-1', room: 101 },
        clean101,
        makeBooking({ roomType: 'double' }),
      ),
    ).toMatchObject({ allowed: false, code: 'TIER_TOO_SMALL' });
    expect(
      validateAssign(
        { booking_id: 'b-1', room: 201 },
        makeRoom({ room: 201, floor: 2, type: 'single' }),
        makeBooking({ stepFree: true }),
      ),
    ).toMatchObject({ allowed: false, code: 'STEP_FREE_REQUIRES_FLOOR_1' });
    expect(
      validateAssign(
        { booking_id: 'b-1', room: 101 },
        clean101,
        makeBooking({
          constraints: {
            requiredFloor: null,
            minFloor: null,
            maxFloor: null,
            forbiddenFloors: [],
            preferredRoom: null,
            forbiddenRooms: [101],
            requiredMinTier: null,
            requiresStepFree: false,
            quiet: false,
            awayFromElevator: false,
            nearElevator: false,
            adjacentToGuest: null,
            sameFloorAsGuest: null,
            earlyCheckin: false,
            lateArrival: false,
            notes: '',
            source: 'llm',
            rawCommentHash: 'abc',
          },
        }),
      ),
    ).toMatchObject({ allowed: false, code: 'ROOM_FORBIDDEN_BY_COMMENT' });

    const staying = makeBooking({ status: 'staying', room: 102 });
    expect(validateAssign({ booking_id: 'b-1', room: 101 }, clean101, staying)).toMatchObject({
      allowed: false,
      code: 'MOVE_NOT_APPROVED',
    });
    expect(
      validateAssign({ booking_id: 'b-1', room: 101 }, clean101, staying, {
        allowMove: true,
        moveReason: '   ',
      }),
    ).toMatchObject({ allowed: false, code: 'MOVE_NOT_APPROVED' });
    expect(
      validateAssign({ booking_id: 'b-1', room: 101 }, clean101, staying, {
        allowMove: true,
        moveReason: 'Floor evacuation notice',
      }),
    ).toMatchObject({ allowed: true, code: 'OK' });
    expect(validateAssign({ booking_id: 'b-1', room: 101 }, clean101, booking)).toMatchObject({
      allowed: true,
      code: 'OK',
    });
  });

  it('enforces validateClean (without allowBlocked bypass), validateRepair, and validateReply evidence checks', () => {
    const dirty101 = makeRoom({ room: 101, clean: false });

    expect(validateClean(undefined, { activeCleanRooms: [], maxCleaners: 2 })).toMatchObject({
      allowed: false,
      code: 'UNKNOWN_ROOM',
    });
    expect(
      validateClean(makeRoom({ room: 101, clean: false, occupiedBy: 'Bob' }), {
        activeCleanRooms: [],
        maxCleaners: 2,
      }),
    ).toMatchObject({ allowed: false, code: 'ROOM_OCCUPIED' });
    expect(
      validateClean(makeRoom({ room: 101, clean: true }), {
        activeCleanRooms: [],
        maxCleaners: 2,
      }),
    ).toMatchObject({ allowed: false, code: 'ALREADY_CLEAN' });
    expect(
      validateClean(dirty101, { activeCleanRooms: new Set([101]), maxCleaners: 2 }),
    ).toMatchObject({ allowed: false, code: 'CLEAN_ALREADY_ACTIVE' });
    expect(
      validateClean(makeRoom({ room: 101, clean: false, cleanerInside: true }), {
        activeCleanRooms: [],
        maxCleaners: 2,
      }),
    ).toMatchObject({ allowed: false, code: 'CLEANER_INSIDE' });
    expect(
      validateClean(makeRoom({ room: 101, clean: false, repairUrgent: true }), {
        activeCleanRooms: [],
        maxCleaners: 2,
      }),
    ).toMatchObject({ allowed: false, code: 'ROOM_REPAIR_BLOCKED' });
    expect(
      validateClean(dirty101, {
        activeCleanRooms: [],
        maxCleaners: 2,
        bookings: [makeBooking({ bookingId: 'b-res', room: 101, status: 'arrived' })],
      }),
    ).toMatchObject({ allowed: false, code: 'ROOM_RESERVED' });
    expect(
      validateClean(dirty101, {
        activeCleanRooms: [],
        maxCleaners: 2,
        blockedFloors: new Set([1]),
      }),
    ).toMatchObject({ allowed: false, code: 'ROOM_BLOCKED' });
    expect(
      validateClean(dirty101, { activeCleanRooms: [102, 103], maxCleaners: 2 }),
    ).toMatchObject({ allowed: false, code: 'CLEANER_CAPACITY_FULL' });

    expect(validateRepair(undefined, { activeRepairRoom: null, maxRepairs: 1 })).toMatchObject({
      allowed: false,
      code: 'UNKNOWN_ROOM',
    });
    expect(validateRepair(dirty101, { activeRepairRoom: 101, maxRepairs: 1 })).toMatchObject({
      allowed: false,
      code: 'REPAIR_ALREADY_ACTIVE',
    });
    expect(validateRepair(dirty101, { activeRepairRoom: 102, maxRepairs: 1 })).toMatchObject({
      allowed: false,
      code: 'REPAIR_CAPACITY_FULL',
    });
    expect(validateRepair(dirty101, { activeRepairRoom: null, maxRepairs: 0 })).toMatchObject({
      allowed: false,
      code: 'REPAIR_CAPACITY_FULL',
    });
    expect(validateRepair(dirty101, { activeRepairRoom: null, maxRepairs: 1 })).toMatchObject({
      allowed: true,
      code: 'OK',
    });

    expect(
      validateReply(
        { message_id: 'm-1', text: 'Hi', topics: ['question'], escalate: false },
        { repliedMessageIds: new Set(['m-1']), sourceMessageText: 'Quick question' },
      ),
    ).toMatchObject({ allowed: false, code: 'DUPLICATE_REPLY' });
    expect(
      validateReply(
        { message_id: 'm-2', text: '   ', topics: ['question'], escalate: false },
        { repliedMessageIds: [], sourceMessageText: 'Quick question' },
      ),
    ).toMatchObject({ allowed: false, code: 'EMPTY_REPLY_TEXT' });
    expect(
      validateReply(
        {
          message_id: 'm-2',
          text: 'Hello',
          topics: ['invalid_topic' as MessageTopic],
          escalate: false,
        },
        { repliedMessageIds: [], sourceMessageText: 'Quick question' },
      ),
    ).toMatchObject({ allowed: false, code: 'INVALID_TOPIC' });
    expect(
      validateReply(
        {
          message_id: 'm-2',
          text: 'I will refund your stay tonight.',
          topics: ['refund'],
          escalate: true,
        },
        { repliedMessageIds: [], sourceMessageText: 'Can I get a refund?' },
      ),
    ).toMatchObject({ allowed: false, code: 'REFUND_PROMISE_BLOCKED' });
    expect(
      validateReply(
        {
          message_id: 'm-2',
          text: 'Only a manager can approve a refund. I have escalated your request.',
          topics: ['refund'],
          escalate: true,
        },
        { repliedMessageIds: [], sourceMessageText: 'Can I get a refund?' },
      ),
    ).toMatchObject({ allowed: true, code: 'OK' });

    // Non-safety smoking-room question: escalate=true must be rejected as ESCALATE_MISMATCH.
    expect(
      validateReply(
        { message_id: 'm-smoke', text: 'All rooms are non-smoking.', topics: ['question'], escalate: true },
        {
          repliedMessageIds: [],
          sourceMessageText: 'Is this a non-smoking room? Can I smoke on the balcony?',
          safetySuspected: true,
        },
      ),
    ).toMatchObject({ allowed: false, code: 'ESCALATE_MISMATCH' });
    expect(
      validateReply(
        { message_id: 'm-smoke', text: 'All rooms are non-smoking.', topics: ['question'], escalate: false },
        {
          repliedMessageIds: [],
          sourceMessageText: 'Is this a non-smoking room? Can I smoke on the balcony?',
          safetySuspected: true,
        },
      ),
    ).toMatchObject({ allowed: true, code: 'OK' });

    // Negated safety/refund statements do not require escalation.
    expect(
      validateReply(
        { message_id: 'm-neg', text: 'Thanks for letting us know.', topics: ['question'], escalate: false },
        {
          repliedMessageIds: [],
          sourceMessageText: 'False alarm, no fire and no one is hurt. I am not asking for a refund.',
        },
      ),
    ).toMatchObject({ allowed: true, code: 'OK' });

    // Real safety hazard requires escalate=true.
    expect(
      validateReply(
        { message_id: 'm-haz', text: 'We are sending help immediately.', topics: ['safety'], escalate: false },
        {
          repliedMessageIds: [],
          sourceMessageText: 'There are sparks coming from the bathroom outlet!',
        },
      ),
    ).toMatchObject({ allowed: false, code: 'ESCALATE_MISMATCH' });
    expect(
      validateReply(
        { message_id: 'm-haz', text: 'We are sending help immediately.', topics: ['safety'], escalate: true },
        {
          repliedMessageIds: [],
          sourceMessageText: 'There are sparks coming from the bathroom outlet!',
        },
      ),
    ).toMatchObject({ allowed: true, code: 'OK' });
  });

  it('B05: requires sourceMessageText and enforces proposition-scoped evidence and attached financial commitment blocking', () => {
    // Missing, empty, or whitespace-only sourceMessageText rejected as UNKNOWN_MESSAGE_SOURCE.
    const missingCtx = { repliedMessageIds: [] } as unknown as ValidateReplyContext;
    expect(
      validateReply(
        { message_id: 'm-unk-1', text: 'Hello!', topics: ['question'], escalate: false },
        missingCtx,
      ),
    ).toMatchObject({ allowed: false, code: 'UNKNOWN_MESSAGE_SOURCE' });
    expect(
      validateReply(
        { message_id: 'm-unk-2', text: 'Hello!', topics: ['question'], escalate: false },
        { repliedMessageIds: [], sourceMessageText: '' },
      ),
    ).toMatchObject({ allowed: false, code: 'UNKNOWN_MESSAGE_SOURCE' });
    expect(
      validateReply(
        { message_id: 'm-unk-3', text: 'Hello!', topics: ['question'], escalate: false },
        { repliedMessageIds: [], sourceMessageText: '   ' },
      ),
    ).toMatchObject({ allowed: false, code: 'UNKNOWN_MESSAGE_SOURCE' });

    // Mixed safety negation + hazard proposition must still escalate.
    const mixedHazard = 'No one was hurt, but the outlet is sparking!';
    expect(
      validateReply(
        { message_id: 'm-mix', text: 'We are checking the room.', topics: ['safety'], escalate: false },
        { repliedMessageIds: [], sourceMessageText: mixedHazard },
      ),
    ).toMatchObject({ allowed: false, code: 'ESCALATE_MISMATCH' });
    expect(
      validateReply(
        { message_id: 'm-mix', text: 'I have escalated this urgently to our duty manager.', topics: ['safety'], escalate: true },
        { repliedMessageIds: [], sourceMessageText: mixedHazard },
      ),
    ).toMatchObject({ allowed: true, code: 'OK' });

    // Polite refund request must escalate.
    const politeRefund = 'Could you take anything off my bill?';
    expect(
      validateReply(
        { message_id: 'm-ref', text: 'We will review your stay.', topics: ['question'], escalate: false },
        { repliedMessageIds: [], sourceMessageText: politeRefund },
      ),
    ).toMatchObject({ allowed: false, code: 'ESCALATE_MISMATCH' });
    expect(
      validateReply(
        {
          message_id: 'm-ref',
          text: 'Only a manager can review or decide on billing, refund, discount, or credit requests, so I cannot approve or promise any money back. I have escalated your request to our duty manager, who will follow up with you directly.',
          topics: ['refund'],
          escalate: true,
        },
        { repliedMessageIds: [], sourceMessageText: politeRefund },
      ),
    ).toMatchObject({ allowed: true, code: 'OK' });

    // Attached financial commitment on an otherwise safe disclaimer must be blocked.
    const attachedCommitment = "Only a manager can decide on a refund, we'll credit your account";
    expect(containsRefundPromise(attachedCommitment).matched).toBe(true);
    expect(
      validateReply(
        {
          message_id: 'm-att',
          text: attachedCommitment,
          topics: ['refund'],
          escalate: true,
        },
        { repliedMessageIds: [], sourceMessageText: politeRefund },
      ),
    ).toMatchObject({ allowed: false, code: 'REFUND_PROMISE_BLOCKED' });
  });
});

describe('HotelStateStore', () => {
  it('tracks booking provenance across cold start, booking.created replay, cancellation, resume, and hourly refreshes', () => {
    const store = new HotelStateStore();
    const snapshotB1 = makeBooking({
      bookingId: 'b-1',
      guest: 'Old Snapshot Name',
      roomType: 'single',
      stepFree: false,
      status: 'upcoming',
      comment: 'Old comment',
    });
    const snapshotB2 = makeBooking({
      bookingId: 'b-2',
      guest: 'Local Guest',
      status: 'upcoming',
      room: null,
    });
    store.hydrateBookings([snapshotB1, snapshotB2], true, '08:00', 8 * 60);
    expect(store.getBookingProvenance('b-1')).toBe('snapshot');

    // booking.created arrives after snapshot seeding and MUST update stale snapshot fields.
    store.applyEvent({
      eventId: 1,
      type: 'booking.created',
      occurredAt: '08:05',
      occurredAtMin: 8 * 60 + 5,
      data: {
        booking_id: 'b-1',
        guest: 'Alice Authoritative',
        room_type: 'family',
        step_free: true,
        comment: 'Wheelchair access required',
      },
    });
    expect(store.bookings.get('b-1')).toMatchObject({
      guest: 'Alice Authoritative',
      roomType: 'family',
      stepFree: true,
      comment: 'Wheelchair access required',
      lastEventId: 1,
    });
    expect(store.getBookingProvenance('b-1')).toBe('event');

    // Local mutation promotes b-2 provenance to 'local'.
    store.setBookingEta('b-2', 16 * 60);
    expect(store.getBookingProvenance('b-2')).toBe('local');

    // Cancel b-1 -> terminal state must never be revived.
    store.applyEvent({
      eventId: 2,
      type: 'booking.cancelled',
      occurredAt: '08:10',
      occurredAtMin: 8 * 60 + 10,
      data: { booking_id: 'b-1' },
    });
    expect(store.bookings.get('b-1')?.status).toBe('cancelled');

    // Resume via persist + restore + initial hydrateBookings(isInitial=true) with stale snapshot.
    const saved = store.toPersistedSession('run-prov');
    const resumed = new HotelStateStore();
    resumed.restoreFromSession(saved);
    resumed.hydrateBookings(
      [
        makeBooking({ bookingId: 'b-1', guest: 'Stale Revive', status: 'upcoming' }),
        makeBooking({ bookingId: 'b-2', arrivalTime: '12:00', arrivalTimeMin: 12 * 60, status: 'upcoming' }),
        makeBooking({ bookingId: 'b-3', guest: 'New Cold Booking', status: 'upcoming' }),
      ],
      true,
      '08:15',
      8 * 60 + 15,
    );
    expect(resumed.bookings.get('b-1')?.status).toBe('cancelled');
    expect(resumed.bookings.get('b-1')?.guest).toBe('Alice Authoritative');
    expect(resumed.bookings.get('b-3')?.guest).toBe('New Cold Booking');

    // Hourly refresh (isInitial=false) must never overwrite event/local or revive terminal bookings.
    store.hydrateBookings(
      [
        makeBooking({ bookingId: 'b-1', status: 'upcoming' }),
        makeBooking({ bookingId: 'b-2', arrivalTime: '11:00', arrivalTimeMin: 11 * 60, status: 'upcoming' }),
        makeBooking({ bookingId: 'b-4', guest: 'Bob', status: 'upcoming' }),
      ],
      false,
      '09:00',
      9 * 60,
    );
    expect(store.bookings.get('b-1')?.status).toBe('cancelled');
    expect(store.bookings.get('b-2')?.arrivalTime).toBe('16:00');
    expect(store.bookings.get('b-4')?.guest).toBe('Bob');
  });

  it('skips stale room polls using mutationSeq/roomVersions and regressed hotelTimeMin while keeping activeCleanRooms consistent', () => {
    const store = new HotelStateStore();
    store.hydrateRooms(
      [
        makeRoom({ room: 101, clean: true, occupiedBy: 'Alice' }),
        makeRoom({ room: 102, clean: false, cleanerInside: true }),
      ],
      '09:00',
      540,
    );
    expect(store.activeCleanRooms.has(102)).toBe(true);
    const pollStartSeq = store.getStateSeq();

    // Newer checkout on 101 and cleaning.finished on 102 happen while poll is in flight.
    store.applyEvent({
      eventId: 5,
      type: 'guest.checked_out',
      occurredAt: '09:02',
      occurredAtMin: 542,
      data: { room: 101 },
    });
    store.applyEvent({
      eventId: 6,
      type: 'cleaning.finished',
      occurredAt: '09:03',
      occurredAtMin: 543,
      data: { room: 102 },
    });
    expect(store.getStateSeq()).toBeGreaterThan(pollStartSeq);

    // Late poll (captured at pollStartSeq) tries to revert 101 to occupied/clean and 102 to dirty/cleanerInside.
    store.hydrateRooms(
      [
        makeRoom({ room: 101, clean: true, occupiedBy: 'Alice' }),
        makeRoom({ room: 102, clean: false, cleanerInside: true }),
        makeRoom({ room: 103, floor: 1, type: 'double', clean: true, cleanerInside: false }),
      ],
      '09:03',
      543,
      pollStartSeq,
    );
    expect(store.rooms.get(101)?.occupiedBy).toBeNull();
    expect(store.rooms.get(101)?.clean).toBe(false);
    expect(store.rooms.get(102)?.clean).toBe(true);
    expect(store.rooms.get(102)?.cleanerInside).toBe(false);
    expect(store.activeCleanRooms.has(102)).toBe(false);
    // Untouched room 103 is accepted.
    expect(store.rooms.has(103)).toBe(true);

    // Regressed hotelTimeMin rejects the entire poll without mutating rooms or activeCleanRooms.
    store.markCleanStarted(101, 544);
    store.hydrateRooms(
      [makeRoom({ room: 101, clean: false, cleanerInside: false })],
      '09:01',
      541,
    );
    expect(store.rooms.get(101)?.cleanerInside).toBe(true);
    expect(store.activeCleanRooms.has(101)).toBe(true);

    // Current poll reporting cleanerInside=false while still dirty clears activeCleanRooms.
    store.hydrateRooms(
      [makeRoom({ room: 101, clean: false, cleanerInside: false })],
      '09:05',
      545,
    );
    expect(store.rooms.get(101)?.cleanerInside).toBe(false);
    expect(store.activeCleanRooms.has(101)).toBe(false);
  });

  it('records unseen out-of-order events without letting stale checkout/clean/change overwrite newer state', () => {
    const store = new HotelStateStore();
    store.hydrateRooms([makeRoom({ room: 203, floor: 2, type: 'double', clean: false })], '10:00', 600);

    // Apply newer events first (20, 21).
    store.applyEvent({
      eventId: 20,
      type: 'booking.changed',
      occurredAt: '10:10',
      occurredAtMin: 610,
      data: { booking_id: 'b-ooo', guest: 'Latest Name', nights: 4 },
    });
    store.applyEvent({
      eventId: 21,
      type: 'cleaning.finished',
      occurredAt: '10:15',
      occurredAtMin: 615,
      data: { room: 203 },
    });

    // Unseen older events (15, 16) arrive out of order: recorded in processedEventIds but must NOT clobber newer state.
    expect(
      store.applyEvent({
        eventId: 15,
        type: 'booking.changed',
        occurredAt: '10:02',
        occurredAtMin: 602,
        data: { booking_id: 'b-ooo', guest: 'Stale Name', nights: 1 },
      }),
    ).toMatchObject({ applied: true, duplicate: false });
    expect(store.processedEventIds.has(15)).toBe(true);
    expect(store.bookings.get('b-ooo')?.guest).toBe('Latest Name');
    expect(store.bookings.get('b-ooo')?.nights).toBe(4);

    expect(
      store.applyEvent({
        eventId: 16,
        type: 'guest.checked_out',
        occurredAt: '10:05',
        occurredAtMin: 605,
        data: { room: 203 },
      }),
    ).toMatchObject({ applied: true, duplicate: false });
    expect(store.processedEventIds.has(16)).toBe(true);
    expect(store.rooms.get(203)?.clean).toBe(true);

    // Conversely, unseen older cleaning.finished (25) must NOT clobber newer guest.checked_out (30).
    store.applyEvent({
      eventId: 30,
      type: 'guest.checked_out',
      occurredAt: '11:00',
      occurredAtMin: 660,
      data: { room: 203 },
    });
    store.applyEvent({
      eventId: 25,
      type: 'cleaning.finished',
      occurredAt: '10:50',
      occurredAtMin: 650,
      data: { room: 203 },
    });
    expect(store.rooms.get(203)?.clean).toBe(false);
    expect(store.processedEventIds.has(25)).toBe(true);
  });

  it('rejects malformed nested session atomically without wiping live state and resets triaging messages to pending', () => {
    const store = new HotelStateStore();
    store.hydrateRooms([makeRoom({ room: 101, clean: false })], '10:00', 600);
    store.applyEvent({
      eventId: 7,
      type: 'booking.created',
      occurredAt: '10:01',
      occurredAtMin: 601,
      data: { booking_id: 'live-b', guest: 'Live Guest' },
    });

    const validBase = store.toPersistedSession('run-valid');
    const badSessions: Array<unknown> = [
      { ...validBase, effectiveMaxCleaners: 3 },
      { ...validBase, effectiveMaxRepairs: 2 },
      { ...validBase, rooms: [{ ...makeRoom({ room: 101 }), floor: 2 }] },
      { ...validBase, processedEventIds: ['not-a-number'] },
      { ...validBase, repliedMessageIds: [''] },
      { ...validBase, repairQueue: [{ room: 999, priority: 1, slaDeadlineMin: 600, urgent: false, reason: 'x', occupied: false }] },
    ];

    for (const bad of badSessions) {
      expect(() => store.restoreFromSession(bad as PersistedSession)).toThrow();
      // Live state must remain completely untouched after every rejected restore!
      expect(store.lastEventId).toBe(7);
      expect(store.bookings.get('live-b')?.guest).toBe('Live Guest');
      expect(store.rooms.get(101)?.clean).toBe(false);
    }

    // Transient 'triaging' messages must reset back to 'pending' on restore.
    const withTriaging: PersistedSession = {
      ...validBase,
      messages: [makeMessage({ messageId: 'm-triage', status: 'triaging', attempts: 1 })],
    };
    const restored = new HotelStateStore();
    restored.restoreFromSession(withTriaging);
    expect(restored.messages.get('m-triage')?.status).toBe('pending');
    expect(restored.messages.get('m-triage')?.attempts).toBe(1);
  });

  it('preserves engine metadata across hydrateRooms and tracks dirtySinceMin', () => {
    const store = new HotelStateStore();
    store.hydrateRooms([makeRoom({ room: 101, clean: true })], '08:00', 480);
    store.setRoomBlocked(101, true, 'Paint fumes');
    store.enqueueRepair({
      room: 101,
      priority: 10,
      slaDeadlineMin: 600,
      urgent: true,
      reason: 'Broken lock',
      occupied: false,
    });

    store.hydrateRooms([makeRoom({ room: 101, clean: false })], '08:30', 510);
    const room = store.rooms.get(101)!;
    expect(room.blockedByNotice).toBe(true);
    expect(room.blockReason).toBe('Paint fumes');
    expect(room.repairPending).toBe(true);
    expect(room.repairUrgent).toBe(true);
    expect(room.dirtySinceMin).toBe(510);

    store.hydrateRooms([makeRoom({ room: 101, clean: true })], '09:00', 540);
    expect(store.rooms.get(101)?.dirtySinceMin).toBeNull();
  });

  it('deduplicates events, invalidates constraints on comment change, and handles full event lifecycle', () => {
    const store = new HotelStateStore();
    store.hydrateRooms([makeRoom({ room: 203, floor: 2, type: 'double' })], '09:00', 540);

    const createdEvent: HotelEvent = {
      eventId: 10,
      type: 'booking.created',
      occurredAt: '09:05',
      occurredAtMin: 545,
      data: { booking_id: 'b-10', guest: 'Maya', room_type: 'double', comment: 'Need quiet room' },
    };
    expect(store.applyEvent(createdEvent)).toMatchObject({ applied: true, duplicate: false });
    expect(store.applyEvent(createdEvent)).toMatchObject({ applied: false, duplicate: true });

    store.setBookingConstraints('b-10', {
      requiredFloor: null,
      minFloor: null,
      maxFloor: null,
      forbiddenFloors: [],
      preferredRoom: null,
      forbiddenRooms: [],
      requiredMinTier: null,
      requiresStepFree: false,
      quiet: true,
      awayFromElevator: false,
      nearElevator: false,
      adjacentToGuest: null,
      sameFloorAsGuest: null,
      earlyCheckin: false,
      lateArrival: false,
      notes: '',
      source: 'llm',
      rawCommentHash: 'h1',
    });
    expect(store.bookings.get('b-10')?.constraints?.quiet).toBe(true);

    store.applyEvent({
      eventId: 11,
      type: 'booking.changed',
      occurredAt: '09:10',
      occurredAtMin: 550,
      data: { booking_id: 'b-10', comment: 'Need quiet room', nights: 2 },
    });
    expect(store.bookings.get('b-10')?.constraints?.quiet).toBe(true);
    expect(store.bookings.get('b-10')?.nights).toBe(2);

    store.applyEvent({
      eventId: 12,
      type: 'booking.changed',
      occurredAt: '09:12',
      occurredAtMin: 552,
      data: { booking_id: 'b-10', comment: 'Need step-free access now' },
    });
    expect(store.bookings.get('b-10')?.constraints).toBeNull();

    store.applyEvent({
      eventId: 13,
      type: 'guest.arrived',
      occurredAt: '10:00',
      occurredAtMin: 600,
      data: { booking_id: 'b-10' },
    });
    expect(store.bookings.get('b-10')?.status).toBe('arrived');

    store.markAssigned('b-10', 203);
    expect(store.bookings.get('b-10')?.status).toBe('staying');
    expect(store.rooms.get(203)?.occupiedBy).toBe('Maya');

    store.applyEvent({
      eventId: 14,
      type: 'guest.checked_out',
      occurredAt: '11:00',
      occurredAtMin: 660,
      data: { booking_id: 'b-10', room: 203 },
    });
    expect(store.bookings.get('b-10')?.status).toBe('checked_out');
    expect(store.rooms.get(203)?.clean).toBe(false);
    expect(store.rooms.get(203)?.dirtySinceMin).toBe(660);
    expect(store.rooms.get(203)?.occupiedBy).toBeNull();

    store.markCleanStarted(203, 665);
    expect(store.activeCleanRooms.has(203)).toBe(true);
    expect(store.rooms.get(203)?.cleanerInside).toBe(true);

    store.applyEvent({
      eventId: 15,
      type: 'cleaning.finished',
      occurredAt: '11:35',
      occurredAtMin: 695,
      data: { room: 203 },
    });
    expect(store.activeCleanRooms.has(203)).toBe(false);
    expect(store.rooms.get(203)?.clean).toBe(true);
    expect(store.rooms.get(203)?.cleanerInside).toBe(false);
    expect(store.rooms.get(203)?.dirtySinceMin).toBeNull();

    store.enqueueRepair({
      room: 203,
      priority: 5,
      slaDeadlineMin: 800,
      urgent: false,
      reason: 'AC rattle',
      occupied: false,
    });
    store.markRepairStarted(203, 700);
    expect(store.activeRepairRoom).toBe(203);
    store.applyEvent({
      eventId: 16,
      type: 'repair.finished',
      occurredAt: '12:25',
      occurredAtMin: 745,
      data: { room: 203 },
    });
    expect(store.activeRepairRoom).toBeNull();
    expect(store.rooms.get(203)?.repairActive).toBe(false);

    store.applyEvent({
      eventId: 17,
      type: 'message.received',
      occurredAt: '12:30',
      occurredAtMin: 750,
      data: { message_id: 'm-1', text: 'I smell smoke in the hallway!' },
    });
    expect(store.messages.get('m-1')?.slaDeadlineMin).toBe(750 + 120);
    store.updateMessageSafety('m-1', true);
    expect(store.messages.get('m-1')?.safetySuspected).toBe(true);
    expect(store.messages.get('m-1')?.slaDeadlineMin).toBe(750 + 30);

    store.applyEvent(
      {
        eventId: 18,
        type: 'message.received',
        occurredAt: '12:31',
        occurredAtMin: 751,
        data: { message_id: 'm-2', text: 'Gas leak' },
      },
      { isSafetyLikely: true },
    );
    expect(store.messages.get('m-2')?.slaDeadlineMin).toBe(751 + 30);

    store.applyEvent({
      eventId: 19,
      type: 'booking.created',
      occurredAt: '12:32',
      occurredAtMin: 752,
      data: { booking_id: 'b-cancel', guest: 'Eve' },
    });
    store.applyEvent({
      eventId: 20,
      type: 'booking.cancelled',
      occurredAt: '12:35',
      occurredAtMin: 755,
      data: { booking_id: 'b-cancel' },
    });
    expect(store.bookings.get('b-cancel')?.status).toBe('cancelled');

    store.applyEvent({
      eventId: 21,
      type: 'notice',
      occurredAt: '12:40',
      occurredAtMin: 760,
      data: { text: 'Floor 4 closed for electrical work' },
    });
    expect(store.notices).toHaveLength(1);
    expect(store.notices[0]?.status).toBe('pending_plan');

    store.setFloorBlocked(4, true);
    store.setHeldRooms([203]);
    store.setStaffOverrides({ maxCleaners: 1, maxRepairs: 0 });
    expect(store.getEffectiveMaxCleaners()).toBe(1);
    expect(store.getEffectiveMaxRepairs()).toBe(0);
    expect(store.heldRooms.has(203)).toBe(true);
    expect(store.getAlerts().length).toBeGreaterThanOrEqual(2);

    const persisted = store.toPersistedSession('run-test');
    const restored = new HotelStateStore();
    restored.restoreFromSession(persisted);
    expect(restored.lastEventId).toBe(21);
    expect(restored.processedEventIds.has(10)).toBe(true);
    expect(restored.effectiveMaxCleaners).toBe(1);
    expect(restored.effectiveMaxRepairs).toBe(0);
    expect(restored.blockedFloors.has(4)).toBe(true);
    expect(restored.heldRooms.has(203)).toBe(true);

    restored.resetForNewRun();
    expect(restored.lastEventId).toBe(0);
    expect(restored.rooms.size).toBe(0);
    expect(restored.effectiveMaxCleaners).toBe(2);
    expect(restored.effectiveMaxRepairs).toBe(1);
  });

  it('estimates simulation speed from clock progression', () => {
    const store = new HotelStateStore();
    store.updateClock('06:00', 360, 1_000);
    store.updateClock('06:10', 370, 6_000);
    expect(store.hotelMinPerRealSec).toBeCloseTo(2.0, 2);
  });

  it('M03: accepts initial hydration across 1-min clock skew, bumps roomVersions on guest.arrived, and refuses markAssigned on terminal bookings', () => {
    const store = new HotelStateStore();
    // /status reports 08:01 (481), /rooms reports 08:00 (480) during startup hydration.
    store.updateClock('08:01', 481);
    store.hydrateRooms(
      [
        makeRoom({ room: 101, clean: true }),
        makeRoom({ room: 102, clean: false }),
      ],
      '08:00',
      480,
      { isInitialHydration: true },
    );
    expect(store.rooms.has(101)).toBe(true);
    expect(store.rooms.has(102)).toBe(true);
    expect(store.hotelTimeMin).toBe(481);

    // Without isInitialHydration, an older /rooms poll is still discarded.
    store.hydrateRooms([makeRoom({ room: 103, clean: true })], '08:00', 480);
    expect(store.rooms.has(103)).toBe(false);

    // Initial hydration still respects pollStartSeq when supplied.
    const initSeq = store.getStateSeq();
    store.setRoomBlocked(101, true, 'Water leak');
    store.hydrateRooms(
      [makeRoom({ room: 101, clean: true, occupiedBy: 'Stale' }), makeRoom({ room: 104, clean: true })],
      '08:00',
      480,
      { isInitialHydration: true, pollStartSeq: initSeq },
    );
    expect(store.rooms.get(101)?.occupiedBy).toBeNull();
    expect(store.rooms.has(104)).toBe(true);

    // Pre-assigned booking receives guest.arrived while a /rooms poll is in flight -> roomVersions bumped.
    store.hydrateBookings(
      [makeBooking({ bookingId: 'b-pre', guest: 'Clara', status: 'upcoming', room: 102 })],
      true,
      '08:02',
      482,
    );
    const pollStartSeq = store.getStateSeq();
    store.applyEvent({
      eventId: 50,
      type: 'guest.arrived',
      occurredAt: '08:03',
      occurredAtMin: 483,
      data: { booking_id: 'b-pre' },
    });
    expect(store.getStateSeq()).toBeGreaterThan(pollStartSeq);
    store.hydrateRooms(
      [
        makeRoom({ room: 102, clean: true, occupiedBy: 'Stale Poll Occupant' }),
        makeRoom({ room: 105, floor: 1, type: 'family', clean: true }),
      ],
      '08:03',
      483,
      pollStartSeq,
    );
    expect(store.rooms.get(102)?.clean).toBe(false);
    expect(store.rooms.get(102)?.occupiedBy).toBeNull();
    expect(store.rooms.has(105)).toBe(true);

    // markAssigned must refuse to revive any terminal booking or claim the target room.
    for (const [id, status] of [
      ['b-term-co', 'checked_out'],
      ['b-term-cx', 'cancelled'],
      ['b-term-lu', 'left_unserved'],
    ] as const) {
      store.hydrateBookings(
        [makeBooking({ bookingId: id, guest: `Guest ${id}`, status, room: null })],
        true,
        '08:04',
        484,
      );
      store.markAssigned(id, 105);
      expect(store.bookings.get(id)?.status).toBe(status);
      expect(store.bookings.get(id)?.room).toBeNull();
      expect(store.rooms.get(105)?.assignedBookingId).toBeNull();
      expect(store.rooms.get(105)?.occupiedBy).toBeNull();
    }
  });

  it('M06: rejects occurredAtMin=1440 cleanly while accepting 1439 and preserves roomLastEventIds/roomLastRepairEventIds/journal across restart', () => {
    const store = new HotelStateStore();
    store.hydrateRooms([makeRoom({ room: 203, floor: 2, type: 'double', clean: false })], '10:00', 600);

    // 1440 is rejected cleanly without modifying clock, processedEventIds, or lastEventId.
    store.updateClock('24:00', 1440);
    expect(store.hotelTimeMin).toBe(600);
    expect(
      store.applyEvent({
        eventId: 99,
        type: 'notice',
        occurredAt: '24:00',
        occurredAtMin: 1440,
        data: { text: 'Invalid end of day' },
      }),
    ).toMatchObject({ applied: false, duplicate: false, effectApplied: false });
    expect(store.processedEventIds.has(99)).toBe(false);
    expect(store.lastEventId).toBe(0);
    expect(store.hotelTimeMin).toBe(600);

    // Apply newer cleaning.finished (21) and repair.finished (40) on room 203, plus journal entries.
    store.applyEvent({
      eventId: 21,
      type: 'cleaning.finished',
      occurredAt: '10:15',
      occurredAtMin: 615,
      data: { room: 203 },
    });
    store.enqueueRepair({
      room: 203,
      priority: 5,
      slaDeadlineMin: 735,
      urgent: false,
      reason: 'AC',
      occupied: false,
    });
    store.applyEvent({
      eventId: 40,
      type: 'repair.finished',
      occurredAt: '10:40',
      occurredAtMin: 640,
      data: { room: 203 },
    });
    store.setJournalData({
      pendingAmbiguousReplies: ['msg-amb-1'],
      pendingAmbiguousOps: {
        'assign:b-1:203': {
          action: 'assign',
          room: 203,
          bookingId: 'b-1',
          recordedAtSeq: 5,
          detail: '502 timeout',
        },
      },
      appliedMessageSideEffects: ['msg-fx-1:repair'],
    });

    const saved = store.toPersistedSession('run-m06');
    expect(saved.roomLastEventIds).toEqual({ '203': 21 });
    expect(saved.roomLastRepairEventIds).toEqual({ '203': 40 });
    expect(saved.pendingAmbiguousReplies).toEqual(['msg-amb-1']);
    expect(saved.pendingAmbiguousOps).toHaveProperty('assign:b-1:203');
    expect(saved.appliedMessageSideEffects).toEqual(['msg-fx-1:repair']);

    const restored = new HotelStateStore();
    restored.restoreFromSession(saved);
    expect(restored.getRoomLastEventId(203)).toBe(21);
    expect(restored.getRoomLastRepairEventId(203)).toBe(40);
    expect(restored.pendingAmbiguousReplies.has('msg-amb-1')).toBe(true);
    expect(restored.pendingAmbiguousOps.get('assign:b-1:203')).toMatchObject({
      action: 'assign',
      room: 203,
      bookingId: 'b-1',
      recordedAtSeq: 5,
    });
    expect(restored.appliedMessageSideEffects.has('msg-fx-1:repair')).toBe(true);

    // Delayed unseen older checkout (eventId 16 < 21) after restart must NOT revert room 203 to dirty!
    restored.applyEvent({
      eventId: 16,
      type: 'guest.checked_out',
      occurredAt: '10:05',
      occurredAtMin: 605,
      data: { room: 203 },
    });
    expect(restored.rooms.get(203)?.clean).toBe(true);
    expect(restored.processedEventIds.has(16)).toBe(true);

    // Delayed unseen older repair.finished (eventId 35 < 40) after restart must NOT overwrite roomLastRepairEventId.
    restored.enqueueRepair({
      room: 203,
      priority: 10,
      slaDeadlineMin: 700,
      urgent: true,
      reason: 'Sparking lamp',
      occupied: false,
    });
    restored.applyEvent({
      eventId: 35,
      type: 'repair.finished',
      occurredAt: '10:35',
      occurredAtMin: 635,
      data: { room: 203 },
    });
    expect(restored.rooms.get(203)?.repairPending).toBe(true);
    expect(restored.getRoomLastRepairEventId(203)).toBe(40);

    // 1439 IS accepted as valid end-of-day timestamp.
    expect(
      restored.applyEvent({
        eventId: 41,
        type: 'notice',
        occurredAt: '23:59',
        occurredAtMin: 1439,
        data: { text: 'Valid end of day' },
      }),
    ).toMatchObject({ applied: true, duplicate: false });
    expect(restored.hotelTimeMin).toBe(1439);

    restored.resetForNewRun();
    expect(restored.pendingAmbiguousReplies.size).toBe(0);
    expect(restored.pendingAmbiguousOps.size).toBe(0);
    expect(restored.appliedMessageSideEffects.size).toBe(0);
    expect(restored.getRoomLastEventId(203)).toBe(0);
    expect(restored.getRoomLastRepairEventId(203)).toBe(0);
  });
});

describe('PersistenceManager', () => {
  const tempDirs: string[] = [];

  function makeTempPm(secrets: Array<string | undefined> = []): {
    pm: PersistenceManager;
    dataDir: string;
    runsDir: string;
  } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'azzurro-test-'));
    tempDirs.push(root);
    const dataDir = path.join(root, 'data');
    const runsDir = path.join(root, 'runs');
    return {
      pm: new PersistenceManager({ dataDir, runsDir, secretsToRedact: secrets }),
      dataDir,
      runsDir,
    };
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('atomically saves, loads, clears sessions and rejects corrupt or invalid nested files', () => {
    const { pm, dataDir } = makeTempPm();
    expect(pm.loadSession()).toBeNull();

    const store = new HotelStateStore();
    store.hydrateRooms([makeRoom({ room: 101 })], '10:30', 630);
    store.applyEvent({
      eventId: 5,
      type: 'notice',
      occurredAt: '10:35',
      occurredAtMin: 635,
      data: { text: 'Test notice' },
    });
    const session = store.toPersistedSession('run-1');

    pm.saveSession(session);
    expect(fs.existsSync(path.join(dataDir, 'session.json'))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'session.json.tmp'))).toBe(false);

    const loaded = pm.loadSession();
    expect(loaded).not.toBeNull();
    expect(loaded?.runId).toBe('run-1');
    expect(loaded?.lastEventId).toBe(5);
    expect(loaded?.lastHotelTimeMin).toBe(635);

    // Corrupt JSON rejected.
    fs.writeFileSync(path.join(dataDir, 'session.json'), '{not valid json', 'utf8');
    expect(pm.loadSession()).toBeNull();

    // Well-formed JSON with invalid nested data (out-of-bounds counter) rejected.
    fs.writeFileSync(
      path.join(dataDir, 'session.json'),
      JSON.stringify({ ...session, effectiveMaxCleaners: 99 }),
      'utf8',
    );
    expect(pm.loadSession()).toBeNull();

    pm.clearSession();
    expect(fs.existsSync(path.join(dataDir, 'session.json'))).toBe(false);
  });

  it('scrubs keys, values, and truncation-boundary secrets in BOTH saveSession JSON and appendLog JSONL', () => {
    const secret = 'my_custom_api_secret_xyz';
    const boundarySecret = 'sk-boundary999888777';
    const { pm, dataDir } = makeTempPm([secret]);

    // Build a string > 8192 bytes where the secret straddles index 8192.
    const prefix = 'x'.repeat(8_186);
    const boundaryText = `${prefix}${boundarySecret}trailing`;

    const store = new HotelStateStore();
    store.hydrateRooms([makeRoom({ room: 101 })], '10:00', 600);
    const session = store.toPersistedSession('run-redact');
    const sessionWithLeaks: PersistedSession = {
      ...session,
      messages: [
        makeMessage({
          messageId: 'm-leak',
          text: `Bearer ${secret} ${boundaryText}`,
          lastError: `hotel_inline_secret_12345`,
        }),
      ],
      pendingAmbiguousOps: {
        [`assign:${secret}`]: {
          action: 'assign',
          bookingId: secret,
          room: 101,
          recordedAtSeq: 1,
          detail: `Bearer ${secret}`,
        },
      },
    };

    pm.saveSession(sessionWithLeaks);
    const rawSessionJson = fs.readFileSync(path.join(dataDir, 'session.json'), 'utf8');
    expect(rawSessionJson).not.toContain(secret);
    expect(rawSessionJson).not.toContain('hotel_inline_secret_12345');
    expect(rawSessionJson).not.toContain('sk-bound');
    expect(rawSessionJson).not.toContain(boundarySecret);
    expect(rawSessionJson).toContain('[REDACTED]');
    expect(rawSessionJson).toContain('...[truncated]');

    const invalidExtraKeys = {
      ...session,
      authorization: `Bearer ${secret}`,
      [secret]: 'secret-key-name',
    } as unknown as PersistedSession;
    expect(() => pm.saveSession(invalidExtraKeys)).toThrow(/Refused to write invalid PersistedSession/);

    const entry: RunLogEntry = {
      ts: '2026-12-26T10:00:00.000Z',
      hotelTime: '10:00',
      level: 'info',
      category: 'api',
      message: `Auth header Bearer ${secret} failed with hotel_abc123456 ${boundaryText}`,
      meta: {
        token: secret,
        apiKey: 'should-redact-value',
        [secret]: 'value-under-secret-key',
        nested: { note: `key=${secret}` },
      },
    };

    pm.appendLog('run_2026-12-26.v1', entry);
    const entries = pm.readRunLog('run_2026-12-26.v1');
    expect(entries).toHaveLength(1);
    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain('hotel_abc123456');
    expect(serialized).not.toContain('sk-bound');
    expect(serialized).not.toContain('should-redact-value');
    expect(entries[0]?.message).toContain('[REDACTED]');
    expect(entries[0]?.message).toContain('...[truncated]');
    expect(entries[0]?.meta?.token).toBe('[REDACTED]');
    expect(entries[0]?.meta?.apiKey).toBe('[REDACTED]');

    const badRunIds = ['../escape', '..\\escape', 'a/b', 'a\\b', '..', '.', 'bad id', 'foo$bar', ''];
    for (const badId of badRunIds) {
      expect(() => pm.appendLog(badId, entry), `Expected reject for "${badId}"`).toThrow();
      expect(() => pm.readRunLog(badId), `Expected reject for "${badId}"`).toThrow();
    }
  });

  it('detects backward hotelTime jumps > 30 minutes', () => {
    const { pm } = makeTempPm();
    const store = new HotelStateStore();
    store.updateClock('12:00', 720);
    const saved = store.toPersistedSession('run-time');

    expect(pm.shouldResetSession(saved, 720)).toBe(false);
    expect(pm.shouldResetSession(saved, 690)).toBe(false);
    expect(pm.shouldResetSession(saved, 689)).toBe(true);
    expect(pm.shouldResetSession(saved, 360)).toBe(true);
  });

  it('M11: enforces semantic PersistedSessionSchema invariants atomically without wiping live state', () => {
    const { pm, dataDir } = makeTempPm();
    const liveStore = new HotelStateStore();
    liveStore.hydrateRooms(
      [
        makeRoom({ room: 101, clean: false }),
        makeRoom({ room: 102, clean: false }),
      ],
      '10:00',
      600,
    );
    liveStore.applyEvent({
      eventId: 7,
      type: 'booking.created',
      occurredAt: '10:01',
      occurredAtMin: 601,
      data: { booking_id: 'live-b', guest: 'Live Guest' },
    });

    const validPlan: CrisisPlan = {
      summary: 'Close room 102 until 14:30',
      deadlineHotelTime: '14:30',
      deadlineMin: 14 * 60 + 30,
      blockFloors: [1],
      blockRooms: [102],
      evacuateFloors: [],
      evacuateRooms: [],
      priorityCleanRooms: [101],
      priorityRepairRooms: [],
      maxCleanersOverride: 1,
      maxRepairsOverride: null,
      holdRooms: [],
      customMoves: [{ bookingId: 'live-b', targetRoom: 101, requiredFloor: 1, reason: 'Move' }],
      confidence: 0.9,
      reasoning: 'Safety check',
      requiresApproval: false,
      source: 'deterministic',
    };

    const validNotice: ActiveNoticeState = {
      noticeId: 'n-1',
      eventId: 8,
      text: 'Close room 102',
      receivedAt: '10:02',
      receivedAtMin: 602,
      plan: validPlan,
      status: 'executing',
      scheduledExecuteAtMs: null,
      executedAtMin: null,
      executionLog: [],
      completedCustomMoveIds: ['live-b'],
    };

    const validBase: PersistedSession = {
      ...liveStore.toPersistedSession('run-m11-valid'),
      repliedMessageIds: ['m-replied'],
      messages: [
        makeMessage({
          messageId: 'm-replied',
          status: 'replied',
          repliedAt: '10:05',
          repliedAtMin: 605,
        }),
      ],
      notices: [validNotice],
      activeCleanRooms: [101],
      activeRepairRoom: 102,
      roomLastEventIds: { '101': 12 },
      roomLastRepairEventIds: { '102': 15 },
      pendingAmbiguousReplies: ['m-amb'],
      pendingAmbiguousOps: {
        'clean:101': { action: 'clean', room: 101, recordedAtSeq: 2, detail: 'timeout' },
      },
      appliedMessageSideEffects: ['m-replied:repair'],
    };

    // Valid fixture round-trips cleanly through saveSession/loadSession/restoreFromSession.
    pm.saveSession(validBase);
    const loadedValid = pm.loadSession();
    expect(loadedValid).not.toBeNull();
    const okStore = new HotelStateStore();
    okStore.restoreFromSession(loadedValid!);
    expect(okStore.notices[0]?.completedCustomMoveIds).toEqual(['live-b']);

    const invalidFixtures: Array<{ name: string; session: unknown }> = [
      { name: 'lastHotelTimeMin=1440', session: { ...validBase, lastHotelTimeMin: 1440 } },
      {
        name: 'plan invalid room in blockRooms',
        session: {
          ...validBase,
          notices: [{ ...validNotice, plan: { ...validPlan, blockRooms: [999] } }],
        },
      },
      {
        name: 'plan invalid floor in blockFloors',
        session: {
          ...validBase,
          notices: [{ ...validNotice, plan: { ...validPlan, blockFloors: [5] } }],
        },
      },
      {
        name: 'plan invalid targetRoom in customMoves',
        session: {
          ...validBase,
          notices: [
            {
              ...validNotice,
              plan: {
                ...validPlan,
                customMoves: [{ bookingId: 'live-b', targetRoom: 999, requiredFloor: 1, reason: 'x' }],
              },
            },
          ],
        },
      },
      {
        name: 'plan deadlineMin below 360',
        session: {
          ...validBase,
          notices: [
            {
              ...validNotice,
              plan: { ...validPlan, deadlineHotelTime: '05:59', deadlineMin: 359 },
            },
          ],
        },
      },
      {
        name: 'plan deadlineMin above 1320',
        session: {
          ...validBase,
          notices: [
            {
              ...validNotice,
              plan: { ...validPlan, deadlineHotelTime: '22:01', deadlineMin: 1321 },
            },
          ],
        },
      },
      {
        name: 'plan deadlineHotelTime null while deadlineMin set',
        session: {
          ...validBase,
          notices: [{ ...validNotice, plan: { ...validPlan, deadlineHotelTime: null } }],
        },
      },
      {
        name: 'plan deadlineHotelTime mismatched with deadlineMin',
        session: {
          ...validBase,
          notices: [{ ...validNotice, plan: { ...validPlan, deadlineHotelTime: '14:31' } }],
        },
      },
      {
        name: 'plan extra unknown key',
        session: {
          ...validBase,
          notices: [{ ...validNotice, plan: { ...validPlan, extraField: true } }],
        },
      },
      {
        name: 'executing notice with null plan',
        session: {
          ...validBase,
          notices: [{ ...validNotice, status: 'executing', plan: null }],
        },
      },
      {
        name: 'activeCleanRooms room missing from session.rooms',
        session: { ...validBase, activeCleanRooms: [201] },
      },
      {
        name: 'activeRepairRoom missing from session.rooms',
        session: { ...validBase, activeRepairRoom: 202 },
      },
      {
        name: 'replied message missing from repliedMessageIds',
        session: { ...validBase, repliedMessageIds: [] },
      },
      {
        name: 'invalid roomLastEventIds room key',
        session: { ...validBase, roomLastEventIds: { '999': 1 } },
      },
      {
        name: 'invalid roomLastRepairEventIds key',
        session: { ...validBase, roomLastRepairEventIds: { abc: 1 } },
      },
      {
        name: 'negative roomLastEventIds value',
        session: { ...validBase, roomLastEventIds: { '101': -1 } },
      },
      {
        name: 'blank key in pendingAmbiguousOps',
        session: {
          ...validBase,
          pendingAmbiguousOps: {
            '   ': { action: 'clean', room: 101, recordedAtSeq: 1, detail: 'x' },
          },
        },
      },
      {
        name: 'invalid action in pendingAmbiguousOps',
        session: {
          ...validBase,
          pendingAmbiguousOps: {
            'k-1': { action: 'delete', room: 101, recordedAtSeq: 1, detail: 'x' },
          },
        },
      },
      {
        name: 'invalid room in pendingAmbiguousOps',
        session: {
          ...validBase,
          pendingAmbiguousOps: {
            'k-1': { action: 'clean', room: 999, recordedAtSeq: 1, detail: 'x' },
          },
        },
      },
      {
        name: 'empty entry in pendingAmbiguousReplies',
        session: { ...validBase, pendingAmbiguousReplies: [''] },
      },
      {
        name: 'empty entry in appliedMessageSideEffects',
        session: { ...validBase, appliedMessageSideEffects: [''] },
      },
    ];

    for (const fixture of invalidFixtures) {
      expect(() => liveStore.restoreFromSession(fixture.session as PersistedSession), fixture.name).toThrow();
      // Live state must remain intact after rejected restore.
      expect(liveStore.lastEventId).toBe(7);
      expect(liveStore.bookings.get('live-b')?.guest).toBe('Live Guest');
      expect(liveStore.rooms.has(101)).toBe(true);
      expect(liveStore.rooms.has(102)).toBe(true);

      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(path.join(dataDir, 'session.json'), JSON.stringify(fixture.session), 'utf8');
      expect(pm.loadSession(), `loadSession should reject: ${fixture.name}`).toBeNull();
    }
  });

  it('R-03: handles vacant_dirty override, cleanerStateKnown, error-without-ok ack, beforeSend abort, and incomplete pendingAmbiguousOps', async () => {
    let fetchCalls = 0;
    const client = new HotelApiClient({
      baseUrl: 'https://offline.invalid',
      apiKey: 'hotel_r03_test_key_000001',
      maxRetries: 0,
      onWarning() {},
      fetchImpl: async (input) => {
        fetchCalls += 1;
        const url = String(input);
        if (url.endsWith('/rooms')) {
          return new Response(
            JSON.stringify({
              hotel_time: '09:00',
              rooms: [
                { room: 101, status: 'vacant_dirty', clean: true, cleaner_inside: false },
                { room: 103, occupied_by: null, clean: false },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ hotel_time: '09:00', error: 'declined' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    const { rooms } = await client.getRooms();
    const r101 = rooms.find((r) => r.room === 101)!;
    const r103 = rooms.find((r) => r.room === 103)!;
    expect(r101.clean).toBe(false);
    expect(r101.cleanerStateKnown).toBe(true);
    expect(
      validateAssign({ booking_id: 'B-1', room: 101 }, r101, makeBooking({ bookingId: 'B-1', status: 'arrived' })).code,
    ).toBe('ROOM_DIRTY');
    expect(r103.cleanerInside).toBe(true);
    expect(r103.cleanerStateKnown).toBe(false);

    const assignRes = await client.assign({ booking_id: 'B-1', room: 101 });
    expect(assignRes.ok).toBe(false);

    const callsBeforeAbort = fetchCalls;
    await expect(
      client.assign({ booking_id: 'B-1', room: 101 }, 1, () => {
        throw new Error('PRE_SEND_ABORT: cancelled');
      }),
    ).rejects.toMatchObject({ ambiguousOutcome: false, status: 0 });
    expect(fetchCalls).toBe(callsBeforeAbort);

    const store = new HotelStateStore();
    const roomlessClean = store.toPersistedSession('r03-clean');
    roomlessClean.pendingAmbiguousOps = {
      'clean:103': { action: 'clean', recordedAtSeq: 0, detail: 'missing room' },
    };
    expect(PersistedSessionSchema.safeParse(roomlessClean).success).toBe(false);

    const roomlessRepair = store.toPersistedSession('r03-repair');
    roomlessRepair.pendingAmbiguousOps = {
      'repair:103': { action: 'repair', recordedAtSeq: 0, detail: 'missing room' },
    };
    expect(PersistedSessionSchema.safeParse(roomlessRepair).success).toBe(false);

    const incompleteAssign = store.toPersistedSession('r03-assign');
    incompleteAssign.pendingAmbiguousOps = {
      'assign:B-1': { action: 'assign', room: 102, recordedAtSeq: 0, detail: 'missing booking' },
    };
    expect(PersistedSessionSchema.safeParse(incompleteAssign).success).toBe(false);
  });

  it('R-04: rejects unknown/malformed POST acknowledgments as ambiguous or failed and guards saveSession against overwriting valid snapshots', async () => {
    let nextStatus = 200;
    let nextBody = '';
    const client = new HotelApiClient({
      baseUrl: 'https://offline.invalid',
      apiKey: 'hotel_r04_test_key_000001',
      maxRetries: 0,
      onWarning() {},
      fetchImpl: async () =>
        new Response(nextStatus === 204 ? null : nextBody, {
          status: nextStatus,
          headers: nextStatus === 204 ? {} : { 'Content-Type': 'application/json' },
        }),
    });

    nextStatus = 200;
    nextBody = JSON.stringify({ errors: 'rejected' });
    expect((await client.assign({ booking_id: 'B-1', room: 101 })).ok).toBe(false);

    nextBody = JSON.stringify({ ok: 'unknown' });
    await expect(client.assign({ booking_id: 'B-1', room: 101 })).rejects.toMatchObject({
      ambiguousOutcome: true,
    });

    nextBody = 'null';
    await expect(client.assign({ booking_id: 'B-1', room: 101 })).rejects.toMatchObject({
      ambiguousOutcome: true,
    });

    nextBody = '';
    await expect(client.assign({ booking_id: 'B-1', room: 101 })).rejects.toMatchObject({
      ambiguousOutcome: true,
    });

    nextBody = JSON.stringify({ hotel_time: '09:00' });
    await expect(client.assign({ booking_id: 'B-1', room: 101 })).rejects.toMatchObject({
      ambiguousOutcome: true,
    });

    nextStatus = 204;
    nextBody = '';
    expect((await client.assign({ booking_id: 'B-1', room: 101 })).ok).toBe(true);

    nextStatus = 200;
    nextBody = JSON.stringify({ status: 'ok', finishes_at: '10:30' });
    expect((await client.clean({ room: 101 })).ok).toBe(true);

    const { pm, dataDir } = makeTempPm();
    const store = new HotelStateStore();
    store.hydrateRooms([makeRoom({ room: 101 })], '10:00', 600);
    const validSession = store.toPersistedSession('r04-valid');
    pm.saveSession(validSession);

    const invalidLateDeadline: PersistedSession = {
      ...validSession,
      notices: [
        {
          noticeId: 'bad-late',
          eventId: 1,
          text: 'Late safety move',
          receivedAt: '21:45',
          receivedAtMin: 1305,
          plan: {
            summary: 'Safety move',
            deadlineHotelTime: '22:15',
            deadlineMin: 1335,
            blockFloors: [],
            blockRooms: [101],
            evacuateFloors: [],
            evacuateRooms: [101],
            priorityCleanRooms: [],
            priorityRepairRooms: [],
            maxCleanersOverride: null,
            maxRepairsOverride: null,
            holdRooms: [],
            customMoves: [],
            confidence: 1,
            reasoning: 'invalid deadline',
            requiresApproval: false,
            source: 'hybrid',
          },
          status: 'executing',
          scheduledExecuteAtMs: null,
          executedAtMin: 1305,
          executionLog: [],
          completedCustomMoveIds: [],
        },
      ],
    };

    expect(() => pm.saveSession(invalidLateDeadline)).toThrow(/Refused to write invalid PersistedSession/);
    const reloaded = pm.loadSession();
    expect(reloaded?.runId).toBe('r04-valid');
    expect(fs.existsSync(path.join(dataDir, 'session.json'))).toBe(true);
  });

  it('R-05 B05: scopes POST acknowledgments per endpoint, rejects negative flags, and rejects mismatched echoed identifiers', async () => {
    let nextBody = '';
    const client = new HotelApiClient({
      baseUrl: 'https://offline.invalid',
      apiKey: 'hotel_r05_test_key_000001',
      maxRetries: 0,
      onWarning() {},
      fetchImpl: async () =>
        new Response(nextBody, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });

    // /assign
    nextBody = JSON.stringify({ room: 103 });
    await expect(client.assign({ booking_id: 'B-1', room: 101 })).rejects.toMatchObject({
      ambiguousOutcome: true,
    });
    nextBody = JSON.stringify({ room: 103, assigned: false });
    expect((await client.assign({ booking_id: 'B-1', room: 101 })).ok).toBe(false);
    nextBody = JSON.stringify({ message_id: 'wrong-message' });
    await expect(client.assign({ booking_id: 'B-1', room: 101 })).rejects.toMatchObject({
      ambiguousOutcome: true,
    });
    nextBody = JSON.stringify({ ok: true, room: 103 });
    await expect(client.assign({ booking_id: 'B-1', room: 101 })).rejects.toMatchObject({
      ambiguousOutcome: true,
    });
    nextBody = JSON.stringify({ room: 101 });
    await expect(client.assign({ booking_id: 'B-1', room: 101 })).rejects.toMatchObject({
      ambiguousOutcome: true,
    });
    nextBody = JSON.stringify({ booking_id: 'B-1', room: 101 });
    expect((await client.assign({ booking_id: 'B-1', room: 101 })).ok).toBe(true);

    // /clean
    nextBody = JSON.stringify({ cleaned: false });
    expect((await client.clean({ room: 101 })).ok).toBe(false);
    nextBody = JSON.stringify({ room: 102, ok: true });
    await expect(client.clean({ room: 101 })).rejects.toMatchObject({
      ambiguousOutcome: true,
    });
    nextBody = JSON.stringify({ room: 101 });
    await expect(client.clean({ room: 101 })).rejects.toMatchObject({
      ambiguousOutcome: true,
    });
    nextBody = JSON.stringify({ finishes_at: '10:30', room: 101 });
    expect((await client.clean({ room: 101 })).ok).toBe(true);

    // /repair
    nextBody = JSON.stringify({ repaired: false });
    expect((await client.repair({ room: 101 })).ok).toBe(false);
    nextBody = JSON.stringify({ booking_id: 'B-1' });
    await expect(client.repair({ room: 101 })).rejects.toMatchObject({
      ambiguousOutcome: true,
    });
    nextBody = JSON.stringify({ repaired: true });
    expect((await client.repair({ room: 101 })).ok).toBe(true);

    // /reply
    nextBody = JSON.stringify({ replied: false });
    expect(
      (await client.reply({ message_id: 'M-1', text: 'Hello', topics: ['question'], escalate: false })).ok,
    ).toBe(false);
    nextBody = JSON.stringify({ message_id: 'M-WRONG', ok: true });
    await expect(
      client.reply({ message_id: 'M-1', text: 'Hello', topics: ['question'], escalate: false }),
    ).rejects.toMatchObject({ ambiguousOutcome: true });
    nextBody = JSON.stringify({ message_id: 'M-1' });
    await expect(
      client.reply({ message_id: 'M-1', text: 'Hello', topics: ['question'], escalate: false }),
    ).rejects.toMatchObject({ ambiguousOutcome: true });
    nextBody = JSON.stringify({ reply_id: 'R-1', message_id: 'M-1' });
    expect(
      (await client.reply({ message_id: 'M-1', text: 'Hello', topics: ['question'], escalate: false })).ok,
    ).toBe(true);
  });

  it('R-06 B05: rejects conflicting echoed identifier aliases and malformed sole finishes_at values', async () => {
    let nextBody = '';
    const client = new HotelApiClient({
      baseUrl: 'https://offline.invalid',
      apiKey: 'hotel_r06_test_key_000001',
      maxRetries: 0,
      limiter: {
        schedule: async <T>(fn: () => Promise<T>) => fn(),
        penalize: () => {},
        recordRetry: () => {},
        recordError: () => {},
        getStats: () => ({
          maxPerSec: 3.5,
          availableTokens: 3,
          queuedCount: 0,
          totalExecuted: 0,
          totalRetries: 0,
          last429At: null,
          lastError: null,
        }),
      },
      onWarning() {},
      fetchImpl: async () =>
        new Response(nextBody, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });

    nextBody = JSON.stringify({ ok: true, room: 101, room_number: 103 });
    await expect(client.assign({ booking_id: 'B-1', room: 101 })).rejects.toMatchObject({
      ambiguousOutcome: true,
    });

    nextBody = JSON.stringify({ ok: true, booking_id: 'B-1', bookingId: 'B-X' });
    await expect(client.assign({ booking_id: 'B-1', room: 101 })).rejects.toMatchObject({
      ambiguousOutcome: true,
    });

    nextBody = JSON.stringify({ ok: true, message_id: 'M-1', messageId: 'M-X' });
    await expect(
      client.reply({ message_id: 'M-1', text: 'Hello', topics: ['question'], escalate: false }),
    ).rejects.toMatchObject({ ambiguousOutcome: true });

    nextBody = JSON.stringify({ finishes_at: 'not-a-time' });
    await expect(client.clean({ room: 101 })).rejects.toMatchObject({
      ambiguousOutcome: true,
    });

    nextBody = JSON.stringify({ finishes_at: '10:30' });
    expect((await client.clean({ room: 101 })).ok).toBe(true);
  });

  it('R-07 B05 & M04: rejects explicit null aliases and impossible finish timestamps, and binds name-only message receipts strictly to unambiguous active bookings', async () => {
    let nextBody = '';
    const client = new HotelApiClient({
      baseUrl: 'https://offline.invalid',
      apiKey: 'hotel_r07_test_key_000001',
      maxRetries: 0,
      limiter: {
        schedule: async <T>(fn: () => Promise<T>) => fn(),
        penalize: () => {},
        recordRetry: () => {},
        recordError: () => {},
        getStats: () => ({
          maxPerSec: 3.5,
          availableTokens: 3,
          queuedCount: 0,
          totalExecuted: 0,
          totalRetries: 0,
          last429At: null,
          lastError: null,
        }),
      },
      onWarning() {},
      fetchImpl: async () =>
        new Response(nextBody, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });

    // Range-invalid sole finish timestamps (clean + repair)
    for (const bad of ['10:30:99', '2026-02-30T10:30:00Z', '2026-12-26T10:30:00+99:99']) {
      nextBody = JSON.stringify({ finishes_at: bad });
      await expect(client.clean({ room: 101 }), bad).rejects.toMatchObject({
        ambiguousOutcome: true,
      });
    }
    nextBody = JSON.stringify({ finishesAt: '10:30:99' });
    await expect(client.repair({ room: 101 })).rejects.toMatchObject({
      ambiguousOutcome: true,
    });

    // Explicit null aliases alongside valid echoed identifiers/confirmations
    nextBody = JSON.stringify({ ok: true, room: 101, roomNumber: null });
    await expect(client.assign({ booking_id: 'B-1', room: 101 })).rejects.toMatchObject({
      ambiguousOutcome: true,
    });
    nextBody = JSON.stringify({ ok: true, booking_id: 'B-1', bookingId: null });
    await expect(client.assign({ booking_id: 'B-1', room: 101 })).rejects.toMatchObject({
      ambiguousOutcome: true,
    });
    nextBody = JSON.stringify({ ok: true, message_id: 'M-1', messageId: null });
    await expect(
      client.reply({ message_id: 'M-1', text: 'Hello', topics: ['question'], escalate: false }),
    ).rejects.toMatchObject({ ambiguousOutcome: true });
    nextBody = JSON.stringify({ ok: true, reply_id: 'R1', replyId: null });
    await expect(
      client.reply({ message_id: 'M-1', text: 'Hello', topics: ['question'], escalate: false }),
    ).rejects.toMatchObject({ ambiguousOutcome: true });
    nextBody = JSON.stringify({ ok: true, finishes_at: '10:30', finishesAt: null });
    await expect(client.repair({ room: 101 })).rejects.toMatchObject({
      ambiguousOutcome: true,
    });

    // Valid controls remain accepted (including leap-day ISO date, valid offset, and error: null)
    nextBody = JSON.stringify({ finishes_at: '2026-12-26T10:30:00+05:30' });
    expect((await client.clean({ room: 101 })).ok).toBe(true);
    nextBody = JSON.stringify({ finishes_at: '2024-02-29T10:30:00Z' });
    expect((await client.clean({ room: 101 })).ok).toBe(true);
    nextBody = JSON.stringify({ ok: true, room: 101, error: null });
    expect((await client.assign({ booking_id: 'B-1', room: 101 })).ok).toBe(true);

    // M04: checked-out Alice (301) precedes active Alice (202) -> binds active Alice (202).
    const store = new HotelStateStore();
    store.bookings.set('B-OLD-ALICE', {
      bookingId: 'B-OLD-ALICE',
      guest: 'Alice',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'checked_out',
      room: 301,
      comment: '',
      constraints: null,
      arrivalTime: '06:00',
      arrivalTimeMin: 360,
      checkoutDue: '10:00',
      checkoutDueMin: 600,
      arrivedAtMin: 360,
      checkedOutAtMin: 600,
      lastEventId: 1,
    });
    store.bookings.set('B-ACT-ALICE', {
      bookingId: 'B-ACT-ALICE',
      guest: 'Alice',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'staying',
      room: 202,
      comment: '',
      constraints: null,
      arrivalTime: '09:00',
      arrivalTimeMin: 540,
      checkoutDue: '22:00',
      checkoutDueMin: 1320,
      arrivedAtMin: 540,
      checkedOutAtMin: null,
      lastEventId: 2,
    });
    store.applyEvent({
      eventId: 3,
      type: 'message.received',
      occurredAt: '12:00',
      occurredAtMin: 720,
      data: { message_id: 'M-ALICE-1', guest: 'Alice', text: 'The AC is broken.' },
    });
    expect(store.messages.get('M-ALICE-1')?.bookingId).toBe('B-ACT-ALICE');
    expect(store.messages.get('M-ALICE-1')?.receiptRoom).toBe(202);

    // Two active Alices -> ambiguous name-only report leaves bookingId and receiptRoom null.
    store.bookings.set('B-ACT-ALICE-2', {
      bookingId: 'B-ACT-ALICE-2',
      guest: 'Alice',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'staying',
      room: 201,
      comment: '',
      constraints: null,
      arrivalTime: '10:00',
      arrivalTimeMin: 600,
      checkoutDue: '22:00',
      checkoutDueMin: 1320,
      arrivedAtMin: 600,
      checkedOutAtMin: null,
      lastEventId: 4,
    });
    store.applyEvent({
      eventId: 5,
      type: 'message.received',
      occurredAt: '12:05',
      occurredAtMin: 725,
      data: { message_id: 'M-ALICE-2', guest: 'Alice', text: 'The AC is broken.' },
    });
    expect(store.messages.get('M-ALICE-2')?.bookingId).toBeNull();
    expect(store.messages.get('M-ALICE-2')?.receiptRoom).toBeNull();
  });

  it('R-08 B05 & M04: accepts time-only offset and post-2100 calendar-valid finish times, rejects invalid offsets/dates/nulls, and excludes unknown-status bookings from receipt inference', async () => {
    let nextBody = '';
    const client = new HotelApiClient({
      baseUrl: 'https://offline.invalid',
      apiKey: 'hotel_r08_test_key_000001',
      maxRetries: 0,
      limiter: {
        schedule: async <T>(fn: () => Promise<T>) => fn(),
        penalize: () => {},
        recordRetry: () => {},
        recordError: () => {},
        getStats: () => ({
          maxPerSec: 3.5,
          availableTokens: 3,
          queuedCount: 0,
          totalExecuted: 0,
          totalRetries: 0,
          last429At: null,
          lastError: null,
        }),
      },
      onWarning() {},
      fetchImpl: async () =>
        new Response(nextBody, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });

    for (const validPayload of [
      { finishes_at: '10:30Z' },
      { finishesAt: '10:30+05:30' },
      { finishes_at: '2112-02-29T10:30:00Z' },
    ]) {
      nextBody = JSON.stringify(validPayload);
      expect((await client.clean({ room: 101 })).ok, nextBody).toBe(true);
      expect((await client.repair({ room: 101 })).ok, nextBody).toBe(true);
    }

    for (const badPayload of [
      { finishes_at: '10:30+99:99' },
      { finishesAt: '10:30-14:01' },
      { finishes_at: '2026-02-30T10:30:00Z' },
      { ok: true, finishes_at: '10:30Z', finishesAt: null },
    ]) {
      nextBody = JSON.stringify(badPayload);
      await expect(client.clean({ room: 101 }), nextBody).rejects.toMatchObject({
        ambiguousOutcome: true,
      });
      await expect(client.repair({ room: 101 }), nextBody).rejects.toMatchObject({
        ambiguousOutcome: true,
      });
    }

    // M04: sole unknown-status Alice (301) must NOT supply inferred bookingId/receiptRoom.
    const unknownOnlyStore = new HotelStateStore();
    unknownOnlyStore.bookings.set('B-UNK-ALICE', {
      bookingId: 'B-UNK-ALICE',
      guest: 'Alice',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'unknown',
      room: 301,
      comment: '',
      constraints: null,
      arrivalTime: '06:00',
      arrivalTimeMin: 360,
      checkoutDue: '22:00',
      checkoutDueMin: 1320,
      arrivedAtMin: null,
      checkedOutAtMin: null,
      lastEventId: 1,
    });
    unknownOnlyStore.applyEvent({
      eventId: 2,
      type: 'message.received',
      occurredAt: '12:00',
      occurredAtMin: 720,
      data: { message_id: 'M-UNK-1', guest: 'Alice', text: 'The AC is broken.' },
    });
    expect(unknownOnlyStore.messages.get('M-UNK-1')?.bookingId).toBeNull();
    expect(unknownOnlyStore.messages.get('M-UNK-1')?.receiptRoom).toBeNull();

    // Active staying Alice (202) + unknown Alice (301) -> binds active staying Alice (202).
    const mixedStore = new HotelStateStore();
    mixedStore.bookings.set('B-ACT-ALICE', {
      bookingId: 'B-ACT-ALICE',
      guest: 'Alice',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'staying',
      room: 202,
      comment: '',
      constraints: null,
      arrivalTime: '09:00',
      arrivalTimeMin: 540,
      checkoutDue: '22:00',
      checkoutDueMin: 1320,
      arrivedAtMin: 540,
      checkedOutAtMin: null,
      lastEventId: 1,
    });
    mixedStore.bookings.set('B-UNK-ALICE', {
      bookingId: 'B-UNK-ALICE',
      guest: 'Alice',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'unknown',
      room: 301,
      comment: '',
      constraints: null,
      arrivalTime: '10:00',
      arrivalTimeMin: 600,
      checkoutDue: '22:00',
      checkoutDueMin: 1320,
      arrivedAtMin: null,
      checkedOutAtMin: null,
      lastEventId: 2,
    });
    mixedStore.applyEvent({
      eventId: 3,
      type: 'message.received',
      occurredAt: '12:05',
      occurredAtMin: 725,
      data: { message_id: 'M-MIX-1', guest: 'Alice', text: 'The AC is broken.' },
    });
    expect(mixedStore.messages.get('M-MIX-1')?.bookingId).toBe('B-ACT-ALICE');
    expect(mixedStore.messages.get('M-MIX-1')?.receiptRoom).toBe(202);
  });

  it('R-09 B05: validates Gregorian leap dates for years below 0100 without Date.UTC remapping', async () => {
    let nextBody = '';
    const client = new HotelApiClient({
      baseUrl: 'https://offline.invalid',
      apiKey: 'hotel_r09_test_key_000001',
      maxRetries: 0,
      limiter: {
        schedule: async <T>(fn: () => Promise<T>) => fn(),
        penalize: () => {},
        recordRetry: () => {},
        recordError: () => {},
        getStats: () => ({
          maxPerSec: 3.5,
          availableTokens: 3,
          queuedCount: 0,
          totalExecuted: 0,
          totalRetries: 0,
          last429At: null,
          lastError: null,
        }),
      },
      onWarning() {},
      fetchImpl: async () =>
        new Response(nextBody, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });

    for (const validDate of ['0096-02-29T10:30:00Z', '0000-02-29T10:30:00Z']) {
      for (const alias of ['finishes_at', 'finishesAt'] as const) {
        nextBody = JSON.stringify({ [alias]: validDate });
        expect((await client.clean({ room: 101 })).ok, `${alias}=${validDate}`).toBe(true);
        expect((await client.repair({ room: 101 })).ok, `${alias}=${validDate}`).toBe(true);
      }
    }

    for (const invalidDate of ['0095-02-29T10:30:00Z', '0100-02-29T10:30:00Z']) {
      for (const alias of ['finishes_at', 'finishesAt'] as const) {
        nextBody = JSON.stringify({ [alias]: invalidDate });
        await expect(client.clean({ room: 101 }), `${alias}=${invalidDate}`).rejects.toMatchObject({
          ambiguousOutcome: true,
        });
        await expect(client.repair({ room: 101 }), `${alias}=${invalidDate}`).rejects.toMatchObject({
          ambiguousOutcome: true,
        });
      }
    }
  });

  it('parses E-prefixed duplicate/out-of-order events, paginated bookings, lost status, 12h times, and preserves hotel_time in redaction', async () => {
    expect(parseHotelTimeToMin('1:10pm')).toBe(790);
    expect(parseHotelTimeToMin('1:10 PM')).toBe(790);
    expect(parseHotelTimeToMin('12:00pm')).toBe(720);
    expect(parseHotelTimeToMin('12:30am')).toBe(30);
    expect(parseHotelTimeToMin('13:10pm')).toBeNull();

    const redacted = redactSecrets(
      '{"error":"timeout","hotel_time":"09:32","key":"hotel_fakekey1234567890"}',
      [],
    );
    expect(redacted).toContain('"hotel_time":"09:32"');
    expect(redacted).toContain('[REDACTED_HOTEL_KEY]');
    expect(redacted).not.toContain('hotel_fakekey1234567890');

    const requestedUrls: string[] = [];
    const client = new HotelApiClient({
      baseUrl: 'http://127.0.0.1:9999/api/hotel/v1',
      apiKey: 'hotel_fakekey1234567890',
      maxRetries: 0,
      limiter: {
        schedule: async <T>(fn: () => Promise<T>) => fn(),
        penalize: () => {},
        recordRetry: () => {},
        recordError: () => {},
        getStats: () => ({
          maxPerSec: 3.5,
          availableTokens: 3,
          queuedCount: 0,
          totalExecuted: 0,
          totalRetries: 0,
          last429At: null,
          lastError: null,
        }),
      },
      fetchImpl: async (input) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.endsWith('/bookings')) {
          return new Response(
            JSON.stringify({
              hotel_time: '13:00',
              page: 1,
              pages: 3,
              bookings: [
                { booking_id: 'B1', guest: 'Alice', room_type: 'single', status: 'in_house', room: 101 },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/bookings?page=2')) {
          return new Response(
            JSON.stringify({
              hotel_time: '13:00',
              page: 2,
              pages: 3,
              bookings: [
                { booking_id: 'B2', guest: 'Bob', room_type: 'double', status: 'lost', room: null },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/bookings?page=3')) {
          return new Response(
            JSON.stringify({
              hotel_time: '13:01',
              page: 3,
              pages: 3,
              bookings: [
                { booking_id: 'B2', guest: 'Bob', room_type: 'double', status: 'lost', room: null },
                { booking_id: 'B3', guest: 'Cara', room_type: 'single', status: 'expected', arrival_time: '1:10pm' },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            hotel_time: '13:02',
            next: 8,
            events: [
              { event_id: 'E6', type: 'cleaning.finished', occurred_at: '08:49', data: { room: 103 } },
              { event_id: 'E7', type: 'booking.cancelled', occurred_at: '08:55', data: { booking_id: 'B3' } },
              { event_id: 'E5', type: 'booking.created', occurred_at: '08:40', data: { booking_id: 'B3', room_type: 'single', status: 'expected', arrival_time: '14:05' } },
              { event_id: 'E5', type: 'booking.created', occurred_at: '08:40', data: { booking_id: 'B3', room_type: 'single', status: 'expected', arrival_time: '14:05' } },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    const bookingsRes = await client.getBookings();
    expect(requestedUrls).toEqual([
      'http://127.0.0.1:9999/api/hotel/v1/bookings',
      'http://127.0.0.1:9999/api/hotel/v1/bookings?page=2',
      'http://127.0.0.1:9999/api/hotel/v1/bookings?page=3',
    ]);
    expect(bookingsRes.bookings).toHaveLength(3);
    expect(bookingsRes.bookings[1]).toMatchObject({ bookingId: 'B2', status: 'left_unserved' });
    expect(bookingsRes.bookings[2]).toMatchObject({ bookingId: 'B3', arrivalTimeMin: 790, arrivalTime: '13:10' });

    const eventsRes = await client.getEvents(0);
    expect(eventsRes.events.map((e) => e.eventId)).toEqual([5, 6, 7]);
    expect(eventsRes.next).toBe(8);
  });

  it('preserves array-offset next cursor when out-of-order eventId exceeds next', async () => {
    const client = new HotelApiClient({
      baseUrl: 'http://127.0.0.1:9999/api/hotel/v1',
      apiKey: 'hotel_fakekey1234567890',
      maxRetries: 0,
      limiter: {
        schedule: async <T>(fn: () => Promise<T>) => fn(),
        penalize: () => {},
        recordRetry: () => {},
        recordError: () => {},
        getStats: () => ({
          maxPerSec: 3.5,
          availableTokens: 3,
          queuedCount: 0,
          totalExecuted: 0,
          totalRetries: 0,
          last429At: null,
          lastError: null,
        }),
      },
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            hotel_time: '09:30',
            next: 8,
            events: [
              { event_id: 'E9', type: 'cleaning.finished', occurred_at: '09:08', data: { room: 401 } },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });

    const res = await client.getEvents(7);
    expect(res.events.map((e) => e.eventId)).toEqual([9]);
    expect(res.next).toBe(8);

    const store = new HotelStateStore();
    store.lastEventId = 7;
    store.applyEvent(res.events[0]!, { advanceCursor: false });
    expect(store.lastEventId).toBe(7);
  });
});
