import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DeepSeekClient } from '../src/ai/deepseekClient.js';
import { createHybridAiService } from '../src/ai/noticePlanner.js';
import { containsRefundPromise } from '../src/api/guards.js';
import { HotelApiClient } from '../src/api/hotelClient.js';
import type { RateLimiterLike } from '../src/api/rateLimiter.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import { HotelEngine } from '../src/engine/hotelEngine.js';
import { ResourceScheduler } from '../src/planner/resourceScheduler.js';
import { RoomSolver } from '../src/planner/roomSolver.js';
import { OpsServer } from '../src/server/opsServer.js';
import { HotelStateStore } from '../src/state/hotelState.js';
import { PersistenceManager, PersistedSessionSchema } from '../src/state/persistence.js';
import {
  CLEAN_DURATION_MIN,
  CLEAN_SLA_MIN,
  HOTEL_DAY_END_MIN,
  HOTEL_DAY_START_MIN,
  MESSAGE_SLA_NORMAL_MIN,
  MESSAGE_SLA_SAFETY_MIN,
  REPAIR_DURATION_MIN,
  REPAIR_SLA_MIN,
  ROOM_NUMBERS,
  ROOM_TIER_RANK,
  floorFromNumber,
  formatMinToHotelTime,
  roomTypeFromNumber,
  type BookingConstraints,
  type CrisisPlan,
  type IAiService,
  type MessageTopic,
  type PersistedSession,
  type RoomType,
} from '../src/types/contracts.js';

const FAKE_HOTEL_KEY = 'hotel_sim_test_key_00000000001';
const FAKE_DEEPSEEK_KEY = 'sk-sim-test-secret-key-00000000001';

interface MockRoom {
  room: number;
  floor: number;
  type: RoomType;
  occupiedBy: string | null;
  clean: boolean;
  cleanerInside: boolean;
  dirtySinceMin: number | null;
  cleanFinishAtMin: number | null;
}

interface MockBooking {
  bookingId: string;
  guest: string;
  roomType: RoomType;
  children: number;
  stepFree: boolean;
  nights: number;
  status: 'upcoming' | 'arrived' | 'staying' | 'checked_out' | 'cancelled';
  room: number | null;
  comment: string;
  arrivalTimeMin: number;
  checkoutDueMin: number;
  arrivedAtMin: number | null;
  firstAssignedAtMin: number | null;
  waitTimeMin: number | null;
}

interface MockMessage {
  messageId: string;
  bookingId: string | null;
  guest: string;
  room: number | null;
  text: string;
  receivedAtMin: number;
  safety: boolean;
}

interface MockReply {
  messageId: string;
  text: string;
  topics: MessageTopic[];
  escalate: boolean;
  repliedAtMin: number;
}

interface ScheduledEvent {
  atMin: number;
  run: () => void;
}

interface MockServerOptions {
  rejectUpcomingAssign?: boolean;
  injectFaults?: boolean;
  dirtyOnlyInitial?: boolean;
  evacuationScenario?: boolean;
}

class MockHotelApiServer {
  hotelTimeMin = HOTEL_DAY_START_MIN;
  finished = false;
  nextEventId = 1;
  events: Array<{
    event_id: number;
    type: string;
    occurred_at: string;
    data: Record<string, unknown>;
  }> = [];

  rooms = new Map<number, MockRoom>();
  bookings = new Map<string, MockBooking>();
  staleBookingsSnapshot: Array<Record<string, unknown>> = [];
  staleSnapshotHour = -1;

  messages = new Map<string, MockMessage>();
  replies: MockReply[] = [];
  replyCountByMessage = new Map<string, number>();

  activeCleanRooms = new Set<number>();
  activeRepairRoom: number | null = null;
  repairFinishAtMin: number | null = null;
  repairHistory: Array<{ room: number; reportedAtMin: number; startedAtMin: number; finishedAtMin: number | null; urgent: boolean }> = [];
  cleanSlaBreaches: string[] = [];
  invalidAssignments: string[] = [];
  invalidCleans: string[] = [];
  invalidRepairs: string[] = [];
  floor3NoticeIssuedAtMin: number | null = null;
  floor3AssignedAfterNotice: number[] = [];
  floor3AllEvacuatedAtMin: number | null = null;
  assignedRoomsByBooking = new Map<string, number[]>();

  private scheduled: ScheduledEvent[] = [];
  private fault500Pending = false;
  private fault429Pending = false;
  private rejectUpcomingAssign = false;
  private server: http.Server | null = null;
  baseUrl = '';

  constructor(options: MockServerOptions = {}) {
    this.rejectUpcomingAssign = Boolean(options.rejectUpcomingAssign);
    this.fault500Pending = Boolean(options.injectFaults);
    this.fault429Pending = Boolean(options.injectFaults);

    for (const num of ROOM_NUMBERS) {
      this.rooms.set(num, {
        room: num,
        floor: floorFromNumber(num),
        type: roomTypeFromNumber(num),
        occupiedBy: null,
        clean: true,
        cleanerInside: false,
        dirtySinceMin: null,
        cleanFinishAtMin: null,
      });
    }
  }

  async start(): Promise<string> {
    const server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed binding mock Hotel API server');
    }
    this.baseUrl = `http://127.0.0.1:${addr.port}/api/hotel/v1`;
    this.refreshStaleBookingsSnapshot();
    return this.baseUrl;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
      srv.closeAllConnections?.();
    });
  }

  seedBooking(b: Omit<MockBooking, 'arrivedAtMin' | 'firstAssignedAtMin' | 'waitTimeMin'>): void {
    this.bookings.set(b.bookingId, {
      ...b,
      arrivedAtMin: null,
      firstAssignedAtMin: null,
      waitTimeMin: null,
    });
    if (b.status === 'staying' && b.room !== null) {
      const room = this.rooms.get(b.room);
      if (room) {
        room.occupiedBy = b.guest;
        room.clean = true;
      }
      this.assignedRoomsByBooking.set(b.bookingId, [b.room]);
    }
  }

  markRoomDirty(roomNum: number, sinceMin: number): void {
    const room = this.rooms.get(roomNum);
    if (!room) return;
    room.clean = false;
    room.dirtySinceMin = sinceMin;
  }

  scheduleAt(atMin: number, run: () => void): void {
    this.scheduled.push({ atMin, run });
    this.scheduled.sort((a, b) => a.atMin - b.atMin);
  }

  emitEvent(type: string, data: Record<string, unknown>, atMin = this.hotelTimeMin): void {
    this.events.push({
      event_id: this.nextEventId,
      type,
      occurred_at: formatMinToHotelTime(atMin),
      data,
    });
    this.nextEventId += 1;
  }

  refreshStaleBookingsSnapshot(): void {
    this.staleSnapshotHour = Math.floor(this.hotelTimeMin / 60);
    this.staleBookingsSnapshot = [...this.bookings.values()].map((b) => ({
      booking_id: b.bookingId,
      guest: b.guest,
      room_type: b.roomType,
      children: b.children,
      step_free: b.stepFree,
      nights: b.nights,
      status: b.status,
      room: b.room,
      comment: b.comment,
      arrival_time: formatMinToHotelTime(b.arrivalTimeMin),
      checkout_due: formatMinToHotelTime(b.checkoutDueMin),
    }));
  }

  advanceTo(targetMin: number): void {
    const clamped = Math.min(HOTEL_DAY_END_MIN, Math.max(this.hotelTimeMin, targetMin));

    // Process scheduled events and active cleans/repairs in chronological order.
    while (true) {
      let nextTime = clamped + 1;
      let kind: 'sched' | 'clean' | 'repair' | null = null;
      let cleanRoomNum = -1;

      const firstSched = this.scheduled[0];
      if (firstSched && firstSched.atMin <= clamped && firstSched.atMin < nextTime) {
        nextTime = firstSched.atMin;
        kind = 'sched';
      }

      for (const room of this.rooms.values()) {
        if (room.cleanFinishAtMin !== null && room.cleanFinishAtMin <= clamped && room.cleanFinishAtMin < nextTime) {
          nextTime = room.cleanFinishAtMin;
          kind = 'clean';
          cleanRoomNum = room.room;
        }
      }

      if (this.repairFinishAtMin !== null && this.repairFinishAtMin <= clamped && this.repairFinishAtMin < nextTime) {
        nextTime = this.repairFinishAtMin;
        kind = 'repair';
      }

      if (kind === null) break;

      this.hotelTimeMin = nextTime;
      const currentHour = Math.floor(this.hotelTimeMin / 60);
      if (currentHour > this.staleSnapshotHour) {
        this.refreshStaleBookingsSnapshot();
      }

      if (kind === 'sched') {
        const item = this.scheduled.shift();
        item?.run();
      } else if (kind === 'clean') {
        const room = this.rooms.get(cleanRoomNum);
        if (room) {
          if (room.dirtySinceMin !== null && this.hotelTimeMin - room.dirtySinceMin > CLEAN_SLA_MIN) {
            this.cleanSlaBreaches.push(
              `Room ${room.room} cleaned after ${this.hotelTimeMin - room.dirtySinceMin}m`,
            );
          }
          room.clean = true;
          room.cleanerInside = false;
          room.dirtySinceMin = null;
          room.cleanFinishAtMin = null;
          this.activeCleanRooms.delete(room.room);
          this.emitEvent('cleaning.finished', { room: room.room }, this.hotelTimeMin);
        }
      } else if (kind === 'repair') {
        const roomNum = this.activeRepairRoom;
        this.activeRepairRoom = null;
        this.repairFinishAtMin = null;
        if (roomNum !== null) {
          for (const rec of this.repairHistory) {
            if (rec.room === roomNum && rec.finishedAtMin === null) {
              rec.finishedAtMin = this.hotelTimeMin;
            }
          }
          this.emitEvent('repair.finished', { room: roomNum }, this.hotelTimeMin);
        }
      }

      this.checkFloor3Evacuated();
    }

    this.hotelTimeMin = clamped;
    const finalHour = Math.floor(this.hotelTimeMin / 60);
    if (finalHour > this.staleSnapshotHour) {
      this.refreshStaleBookingsSnapshot();
    }
    this.checkFloor3Evacuated();

    if (this.hotelTimeMin >= HOTEL_DAY_END_MIN) {
      this.finished = true;
    }
  }

  getFloor3Occupants(): MockBooking[] {
    return [...this.bookings.values()].filter(
      (b) =>
        (b.status === 'staying' || b.status === 'arrived') &&
        b.room !== null &&
        floorFromNumber(b.room) === 3,
    );
  }

  private checkFloor3Evacuated(): void {
    if (
      this.floor3NoticeIssuedAtMin !== null &&
      this.floor3AllEvacuatedAtMin === null &&
      this.getFloor3Occupants().length === 0
    ) {
      this.floor3AllEvacuatedAtMin = this.hotelTimeMin;
    }
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${FAKE_HOTEL_KEY}`) {
      this.sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const relPath = url.pathname.replace(/^\/api\/hotel\/v1/, '');

    if (method === 'GET' && relPath === '/status') {
      this.sendJson(res, 200, {
        hotel_time: formatMinToHotelTime(this.hotelTimeMin),
        finished: this.finished,
        day_active: !this.finished,
      });
      return;
    }

    if (method === 'GET' && relPath === '/rooms') {
      this.sendJson(res, 200, {
        hotel_time: formatMinToHotelTime(this.hotelTimeMin),
        rooms: [...this.rooms.values()].map((r) => ({
          room: r.room,
          floor: r.floor,
          type: r.type,
          occupied_by: r.occupiedBy,
          clean: r.clean,
          cleaner_inside: r.cleanerInside,
        })),
      });
      return;
    }

    if (method === 'GET' && relPath === '/bookings') {
      // Intentionally stale: returns the snapshot frozen at the top of the current hotel hour.
      this.sendJson(res, 200, {
        hotel_time: formatMinToHotelTime(this.hotelTimeMin),
        bookings: this.staleBookingsSnapshot,
      });
      return;
    }

    if (method === 'GET' && relPath === '/events') {
      if (this.fault500Pending && this.hotelTimeMin >= 7 * 60) {
        this.fault500Pending = false;
        this.sendJson(res, 500, { error: 'Simulated transient 500' });
        return;
      }

      const after = Number(url.searchParams.get('after') ?? '0');
      const filtered = this.events.filter((ev) => ev.event_id > after);
      const pageSize = 4;
      const slice = filtered.slice(0, pageSize);
      const last = slice[slice.length - 1];
      const next = last ? last.event_id : after;
      const hasMore = filtered.length > pageSize;

      this.sendJson(res, 200, {
        hotel_time: formatMinToHotelTime(this.hotelTimeMin),
        events: slice,
        next,
        has_more: hasMore,
      });
      return;
    }

    const body = await this.readJson(req);

    if (method === 'POST' && relPath === '/assign') {
      const bookingId = String(body.booking_id ?? '');
      const roomNum = Number(body.room);
      const booking = this.bookings.get(bookingId);
      const room = this.rooms.get(roomNum);

      if (!booking || !room) {
        this.invalidAssignments.push(`Unknown booking ${bookingId} or room ${String(roomNum)}`);
        this.sendJson(res, 400, { error: 'Unknown booking or room' });
        return;
      }
      if (this.rejectUpcomingAssign && booking.status === 'upcoming') {
        this.sendJson(res, 400, { error: 'Cannot assign guest before arrival' });
        return;
      }
      if (this.floor3NoticeIssuedAtMin !== null && room.floor === 3) {
        this.floor3AssignedAfterNotice.push(roomNum);
        this.invalidAssignments.push(`Assigned blocked floor 3 room ${roomNum} to ${bookingId}`);
        this.sendJson(res, 409, { error: 'Floor 3 is blocked by notice' });
        return;
      }
      if (ROOM_TIER_RANK[room.type] < ROOM_TIER_RANK[booking.roomType]) {
        this.invalidAssignments.push(`Tier too small: ${roomNum} (${room.type}) for ${bookingId} (${booking.roomType})`);
        this.sendJson(res, 400, { error: 'Tier too small' });
        return;
      }
      if (booking.stepFree && room.floor !== 1) {
        this.invalidAssignments.push(`Step-free violation: ${bookingId} assigned to ${roomNum}`);
        this.sendJson(res, 400, { error: 'Step-free required' });
        return;
      }
      if (!room.clean || room.cleanerInside || room.occupiedBy !== null) {
        this.invalidAssignments.push(
          `Room ${roomNum} unavailable (clean=${room.clean}, cleaner=${room.cleanerInside}, occ=${String(room.occupiedBy)})`,
        );
        this.sendJson(res, 409, { error: 'Room unavailable' });
        return;
      }

      if (booking.room !== null && booking.room !== roomNum) {
        const oldRoom = this.rooms.get(booking.room);
        if (oldRoom && oldRoom.occupiedBy === booking.guest) {
          oldRoom.occupiedBy = null;
        }
      }

      booking.room = roomNum;
      booking.status = 'staying';
      if (booking.firstAssignedAtMin === null) {
        booking.firstAssignedAtMin = this.hotelTimeMin;
        if (booking.arrivedAtMin !== null) {
          booking.waitTimeMin = this.hotelTimeMin - booking.arrivedAtMin;
        } else {
          booking.waitTimeMin = 0;
        }
      }
      room.occupiedBy = booking.guest;
      const hist = this.assignedRoomsByBooking.get(bookingId) ?? [];
      hist.push(roomNum);
      this.assignedRoomsByBooking.set(bookingId, hist);

      this.checkFloor3Evacuated();
      this.sendJson(res, 200, {
        ok: true,
        hotel_time: formatMinToHotelTime(this.hotelTimeMin),
      });
      return;
    }

    if (method === 'POST' && relPath === '/clean') {
      if (this.fault429Pending && this.hotelTimeMin >= 8 * 60) {
        this.fault429Pending = false;
        res.setHeader('Retry-After', '0');
        this.sendJson(res, 429, { error: 'Simulated rate limit' });
        return;
      }

      const roomNum = Number(body.room);
      const room = this.rooms.get(roomNum);
      if (!room) {
        this.invalidCleans.push(`Unknown room ${String(roomNum)}`);
        this.sendJson(res, 400, { error: 'Unknown room' });
        return;
      }
      if (room.occupiedBy !== null) {
        this.invalidCleans.push(`Dispatched cleaner to occupied room ${roomNum}`);
        this.sendJson(res, 409, { error: 'Room occupied' });
        return;
      }
      if (room.clean || room.cleanerInside || this.activeCleanRooms.size >= 2) {
        this.invalidCleans.push(
          `Invalid clean for room ${roomNum} (clean=${room.clean}, inside=${room.cleanerInside}, active=${this.activeCleanRooms.size})`,
        );
        this.sendJson(res, 409, { error: 'Cannot clean room' });
        return;
      }

      room.cleanerInside = true;
      room.cleanFinishAtMin = this.hotelTimeMin + CLEAN_DURATION_MIN;
      this.activeCleanRooms.add(roomNum);
      this.sendJson(res, 200, {
        ok: true,
        hotel_time: formatMinToHotelTime(this.hotelTimeMin),
      });
      return;
    }

    if (method === 'POST' && relPath === '/repair') {
      const roomNum = Number(body.room);
      const room = this.rooms.get(roomNum);
      if (!room) {
        this.invalidRepairs.push(`Unknown room ${String(roomNum)}`);
        this.sendJson(res, 400, { error: 'Unknown room' });
        return;
      }
      if (this.activeRepairRoom !== null) {
        this.invalidRepairs.push(`Repair capacity exceeded dispatching room ${roomNum}`);
        this.sendJson(res, 409, { error: 'Repair busy' });
        return;
      }
      this.activeRepairRoom = roomNum;
      this.repairFinishAtMin = this.hotelTimeMin + REPAIR_DURATION_MIN;
      for (const rec of this.repairHistory) {
        if (rec.room === roomNum && rec.startedAtMin === -1) {
          rec.startedAtMin = this.hotelTimeMin;
        }
      }
      this.sendJson(res, 200, {
        ok: true,
        hotel_time: formatMinToHotelTime(this.hotelTimeMin),
      });
      return;
    }

    if (method === 'POST' && relPath === '/reply') {
      const messageId = String(body.message_id ?? '');
      const text = String(body.text ?? '');
      const topics = Array.isArray(body.topics) ? (body.topics as MessageTopic[]) : [];
      const escalate = Boolean(body.escalate);

      const prevCount = this.replyCountByMessage.get(messageId) ?? 0;
      this.replyCountByMessage.set(messageId, prevCount + 1);
      this.replies.push({
        messageId,
        text,
        topics,
        escalate,
        repliedAtMin: this.hotelTimeMin,
      });

      this.sendJson(res, 200, {
        ok: true,
        hotel_time: formatMinToHotelTime(this.hotelTimeMin),
      });
      return;
    }

    this.sendJson(res, 404, { error: `Unknown endpoint ${method} ${relPath}` });
  }

  private readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.once('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (!raw) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(raw) as Record<string, unknown>);
        } catch (err) {
          reject(err);
        }
      });
      req.once('error', reject);
    });
  }

  private sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Length', String(body.byteLength));
    res.end(body);
  }
}

function makeTestConfig(tmpRoot: string, hotelBaseUrl: string, overrides: Partial<AppConfig> = {}): AppConfig {
  const base = loadConfig({
    AZZURO_HOTEL_API_KEY: FAKE_HOTEL_KEY,
    HOTEL_API_BASE_URL: hotelBaseUrl,
    NOTICE_AUTO_EXECUTE_DELAY_MS: '0',
    PRE_ASSIGN_LEAD_MINUTES: '15',
    POLL_EVENTS_INTERVAL_MS: '250',
    POLL_ROOMS_INTERVAL_MS: '1000',
    DATA_DIR: path.join(tmpRoot, 'data'),
    RUNS_DIR: path.join(tmpRoot, 'runs'),
  });
  return { ...base, ...overrides };
}

function makeFastTestLimiter(): RateLimiterLike {
  let totalExecuted = 0;
  let totalRetries = 0;
  let last429At: string | null = null;
  let lastError: string | null = null;
  return {
    async schedule<T>(fn: () => Promise<T>): Promise<T> {
      totalExecuted += 1;
      return fn();
    },
    penalize(): void {
      last429At = new Date().toISOString();
    },
    recordRetry(): void {
      totalRetries += 1;
    },
    recordError(msg: string): void {
      lastError = msg;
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

function buildEngineBundle(
  config: AppConfig,
  runId: string,
): {
  client: HotelApiClient;
  state: HotelStateStore;
  persistence: PersistenceManager;
  engine: HotelEngine;
} {
  const persistence = new PersistenceManager({
    dataDir: config.dataDir,
    runsDir: config.runsDir,
    secretsToRedact: [FAKE_HOTEL_KEY, FAKE_DEEPSEEK_KEY],
  });
  const client = new HotelApiClient({
    baseUrl: config.hotelApiBaseUrl,
    apiKey: FAKE_HOTEL_KEY,
    limiter: makeFastTestLimiter(),
    maxRetries: 3,
  });
  const deepseek = new DeepSeekClient({ apiKey: undefined });
  const ai = createHybridAiService(deepseek);
  const state = new HotelStateStore();
  const solver = new RoomSolver();
  const scheduler = new ResourceScheduler();
  const engine = new HotelEngine({
    config,
    client,
    state,
    persistence,
    ai,
    solver,
    scheduler,
    runId,
  });
  return { client, state, persistence, engine };
}

async function pumpStep(engine: HotelEngine): Promise<void> {
  await engine.tick();
  await engine.waitForAiIdle();
  // Follow-up tick processes AI side effects (newly parsed constraints, planned notices, urgent repairs).
  await engine.tick();
  await engine.waitForAiIdle();
}

describe('HotelEngine full-day HTTP simulation', () => {
  const cleanupFns: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop();
      if (fn) await fn();
    }
  });

  it('runs a full 06:00-22:00 day with hot-restart, stale /bookings, faults, notice evacuation, and OpsServer', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'azzurro-sim-'));
    cleanupFns.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const mock = new MockHotelApiServer({ injectFaults: true });
    const baseUrl = await mock.start();
    cleanupFns.push(() => mock.stop());

    // Overnight dirty vacant rooms (must be cleaned immediately, within 240 min SLA).
    mock.markRoomDirty(202, HOTEL_DAY_START_MIN);
    mock.markRoomDirty(403, HOTEL_DAY_START_MIN);

    // 5 overnight staying guests (3 on floor 3 to exercise water-leak evacuation).
    mock.seedBooking({
      bookingId: 'B-OVN1',
      guest: 'Elena Novak',
      roomType: 'single',
      children: 0,
      stepFree: false,
      nights: 1,
      status: 'staying',
      room: 301,
      comment: '',
      arrivalTimeMin: 360,
      checkoutDueMin: 17 * 60,
    });
    mock.seedBooking({
      bookingId: 'B-OVN2',
      guest: 'Marco Silva',
      roomType: 'double',
      children: 0,
      stepFree: false,
      nights: 1,
      status: 'staying',
      room: 303,
      comment: '',
      arrivalTimeMin: 360,
      checkoutDueMin: 21 * 60,
    });
    mock.seedBooking({
      bookingId: 'B-OVN3',
      guest: 'Sofia Patel',
      roomType: 'double',
      children: 0,
      stepFree: false,
      nights: 1,
      status: 'staying',
      room: 304,
      comment: '',
      arrivalTimeMin: 360,
      checkoutDueMin: 20 * 60 + 30,
    });
    mock.seedBooking({
      bookingId: 'B-OVN4',
      guest: 'Liam Brooks',
      roomType: 'single',
      children: 0,
      stepFree: false,
      nights: 1,
      status: 'staying',
      room: 201,
      comment: '',
      arrivalTimeMin: 360,
      checkoutDueMin: 9 * 60,
    });
    mock.seedBooking({
      bookingId: 'B-OVN5',
      guest: 'Nora Kim',
      roomType: 'family',
      children: 2,
      stepFree: false,
      nights: 1,
      status: 'staying',
      room: 405,
      comment: '',
      arrivalTimeMin: 360,
      checkoutDueMin: 11 * 60,
    });

    // 11 initial upcoming bookings + 1 created mid-day = 17 total bookings.
    const upcomingSpecs: Array<{
      id: string;
      guest: string;
      type: RoomType;
      children?: number;
      stepFree?: boolean;
      arrMin: number;
      outMin: number;
      comment: string;
    }> = [
      { id: 'B-01', guest: 'Aria Chen', type: 'single', stepFree: true, arrMin: 8 * 60, outMin: 22 * 60, comment: 'Need wheelchair accessible ground floor room.' },
      { id: 'B-02', guest: 'Omar Hassan', type: 'double', arrMin: 8 * 60 + 30, outMin: 22 * 60, comment: 'Quiet room away from the elevator please.' },
      { id: 'B-03', guest: 'Maya Ortiz', type: 'family', children: 2, arrMin: 9 * 60 + 30, outMin: 22 * 60, comment: 'Traveling with two kids.' },
      { id: 'B-04', guest: 'Victor Lind', type: 'double', arrMin: 10 * 60, outMin: 22 * 60, comment: 'Prefer floor 4 if possible.' },
      { id: 'B-05', guest: 'Hannah Abbott', type: 'single', arrMin: 10 * 60 + 30, outMin: 22 * 60, comment: 'Please put me next to Omar Hassan.' },
      { id: 'B-06', guest: 'Lucas Meyer', type: 'single', arrMin: 11 * 60, outMin: 22 * 60, comment: 'No preference.' },
      { id: 'B-07', guest: 'Priya Rao', type: 'double', arrMin: 11 * 60 + 30, outMin: 22 * 60, comment: 'Floor 2 please.' },
      { id: 'B-08', guest: 'Daniel Park', type: 'single', arrMin: 12 * 60, outMin: 22 * 60, comment: 'Light sleeper, quiet room please.' },
      { id: 'B-09', guest: 'Grace Ellis', type: 'family', children: 1, arrMin: 14 * 60, outMin: 22 * 60, comment: 'Need a family room.' },
      { id: 'B-10', guest: 'Mateo Cruz', type: 'single', arrMin: 15 * 60, outMin: 22 * 60, comment: 'Avoid floor 2 please.' },
      { id: 'B-11', guest: 'Zoe Vance', type: 'double', arrMin: 16 * 60, outMin: 22 * 60, comment: 'Regular double room.' },
    ];

    for (const s of upcomingSpecs) {
      mock.seedBooking({
        bookingId: s.id,
        guest: s.guest,
        roomType: s.type,
        children: s.children ?? 0,
        stepFree: s.stepFree ?? false,
        nights: 1,
        status: 'upcoming',
        room: null,
        comment: s.comment,
        arrivalTimeMin: s.arrMin,
        checkoutDueMin: s.outMin,
      });
    }
    mock.refreshStaleBookingsSnapshot();

    const triggerArrival = (bookingId: string): void => {
      const b = mock.bookings.get(bookingId);
      if (!b || b.status === 'cancelled' || b.status === 'checked_out') return;
      if (b.status !== 'staying') {
        b.status = 'arrived';
      }
      b.arrivedAtMin = mock.hotelTimeMin;
      mock.emitEvent('guest.arrived', { booking_id: bookingId, guest: b.guest });
    };

    const triggerCheckout = (bookingId: string): void => {
      const b = mock.bookings.get(bookingId);
      if (!b || b.room === null) return;
      const room = mock.rooms.get(b.room);
      b.status = 'checked_out';
      if (room) {
        room.occupiedBy = null;
        room.clean = false;
        room.dirtySinceMin = mock.hotelTimeMin;
      }
      mock.emitEvent('guest.checked_out', { booking_id: bookingId, room: b.room });
    };

    const emitMessage = (msg: MockMessage): void => {
      mock.messages.set(msg.messageId, msg);
      mock.emitEvent('message.received', {
        message_id: msg.messageId,
        booking_id: msg.bookingId,
        guest: msg.guest,
        room: msg.room,
        text: msg.text,
      });
    };

    // Schedule full-day events.
    mock.scheduleAt(8 * 60, () => triggerArrival('B-01'));
    mock.scheduleAt(8 * 60 + 30, () => triggerArrival('B-02'));
    mock.scheduleAt(9 * 60, () => {
      triggerCheckout('B-OVN4');
      const b2 = mock.bookings.get('B-02');
      emitMessage({
        messageId: 'MSG-1',
        bookingId: 'B-02',
        guest: 'Omar Hassan',
        room: b2?.room ?? null,
        text: 'Hi, what time is breakfast served tomorrow morning?',
        receivedAtMin: 9 * 60,
        safety: false,
      });
    });
    mock.scheduleAt(9 * 60 + 30, () => triggerArrival('B-03'));
    mock.scheduleAt(9 * 60 + 45, () => {
      // booking.changed updates Priya's comment to require step-free (not reflected in stale hourly /bookings).
      const b7 = mock.bookings.get('B-07');
      if (b7) {
        b7.stepFree = true;
        b7.comment = 'Step-free room required, knee injury.';
      }
      mock.emitEvent('booking.changed', {
        booking_id: 'B-07',
        step_free: true,
        comment: 'Step-free room required, knee injury.',
      });
    });
    mock.scheduleAt(10 * 60, () => triggerArrival('B-04'));
    mock.scheduleAt(10 * 60 + 15, () => {
      const b6 = mock.bookings.get('B-06');
      if (b6) {
        b6.status = 'cancelled';
        if (b6.room !== null) {
          const rm = mock.rooms.get(b6.room);
          if (rm && rm.occupiedBy === b6.guest) rm.occupiedBy = null;
          b6.room = null;
        }
      }
      mock.emitEvent('booking.cancelled', { booking_id: 'B-06' });
    });
    mock.scheduleAt(10 * 60 + 30, () => triggerArrival('B-05'));
    mock.scheduleAt(10 * 60 + 45, () => {
      const b4 = mock.bookings.get('B-04');
      const room = b4?.room ?? 404;
      mock.repairHistory.push({
        room,
        reportedAtMin: 10 * 60 + 45,
        startedAtMin: -1,
        finishedAtMin: null,
        urgent: false,
      });
      emitMessage({
        messageId: 'MSG-2',
        bookingId: 'B-04',
        guest: 'Victor Lind',
        room,
        text: 'The air conditioning in my room is not working at all.',
        receivedAtMin: 10 * 60 + 45,
        safety: false,
      });
    });
    mock.scheduleAt(11 * 60, () => triggerCheckout('B-OVN5'));
    mock.scheduleAt(11 * 60 + 30, () => {
      triggerArrival('B-07');
      const b5 = mock.bookings.get('B-05');
      emitMessage({
        messageId: 'MSG-3',
        bookingId: 'B-05',
        guest: 'Hannah Abbott',
        room: b5?.room ?? null,
        text: 'The neighbors next door are really loud and partying.',
        receivedAtMin: 11 * 60 + 30,
        safety: false,
      });
    });
    mock.scheduleAt(12 * 60, () => {
      triggerArrival('B-08');
      emitMessage({
        messageId: 'MSG-4',
        bookingId: 'B-OVN3',
        guest: 'Sofia Patel',
        room: mock.bookings.get('B-OVN3')?.room ?? 304,
        text: 'After all the hassle last night, I feel we deserve a price adjustment or some money back.',
        receivedAtMin: 12 * 60,
        safety: false,
      });
    });
    mock.scheduleAt(12 * 60 + 15, () => {
      // Mid-day booking.created (invisible in stale hourly /bookings until 13:00).
      mock.seedBooking({
        bookingId: 'B-12',
        guest: 'Noah Sato',
        roomType: 'single',
        children: 0,
        stepFree: false,
        nights: 1,
        status: 'upcoming',
        room: null,
        comment: 'Checking in early evening.',
        arrivalTimeMin: 17 * 60 + 30,
        checkoutDueMin: 22 * 60,
      });
      mock.emitEvent('booking.created', {
        booking_id: 'B-12',
        guest: 'Noah Sato',
        room_type: 'single',
        arrival_time: '17:30',
        checkout_due: '22:00',
        comment: 'Checking in early evening.',
      });
    });
    mock.scheduleAt(13 * 60, () => {
      mock.floor3NoticeIssuedAtMin = 13 * 60;
      mock.emitEvent('notice', {
        notice_id: 'NOTICE-WATER-F3',
        text: 'Urgent: water leak on floor 3. Evacuate all guests from floor 3 by 14:30 and do not assign floor 3 rooms.',
      });
    });
    mock.scheduleAt(14 * 60, () => triggerArrival('B-09'));
    mock.scheduleAt(14 * 60 + 30, () => {
      const b2 = mock.bookings.get('B-02');
      const room = b2?.room ?? 204;
      mock.repairHistory.push({
        room,
        reportedAtMin: 14 * 60 + 30,
        startedAtMin: -1,
        finishedAtMin: null,
        urgent: true,
      });
      emitMessage({
        messageId: 'MSG-5',
        bookingId: 'B-02',
        guest: 'Omar Hassan',
        room,
        text: 'Help! Sparks are shooting out of the electrical outlet and I smell smoke!',
        receivedAtMin: 14 * 60 + 30,
        safety: true,
      });
    });
    mock.scheduleAt(15 * 60, () => triggerArrival('B-10'));
    mock.scheduleAt(15 * 60 + 15, () => {
      emitMessage({
        messageId: 'MSG-6',
        bookingId: 'B-11',
        guest: 'Zoe Vance',
        room: null,
        text: 'My flight is delayed, I will be arriving at 19:30 instead.',
        receivedAtMin: 15 * 60 + 15,
        safety: false,
      });
    });
    mock.scheduleAt(17 * 60, () => triggerCheckout('B-OVN1'));
    mock.scheduleAt(17 * 60 + 30, () => triggerArrival('B-12'));
    mock.scheduleAt(19 * 60 + 30, () => triggerArrival('B-11'));

    const config = makeTestConfig(tmpRoot, baseUrl, { autoMoveOnSafetyMessage: true });
    const runId = 'sim-full-day-1';

    // Phase 1: 06:00 -> 12:30 with engine1.
    const bundle1 = buildEngineBundle(config, runId);
    await pumpStep(bundle1.engine);

    const morningTimes = [
      390, 480, 510, 540, 570, 585, 600, 615, 630, 645, 660, 690, 720, 735, 750,
    ];
    for (const t of morningTimes) {
      mock.advanceTo(t);
      await pumpStep(bundle1.engine);
    }

    const cursorBeforeRestart = bundle1.state.lastEventId;
    const repliedBeforeRestart = new Set(bundle1.state.repliedMessageIds);
    expect(cursorBeforeRestart).toBeGreaterThan(0);
    expect(repliedBeforeRestart.has('MSG-1')).toBe(true);
    expect(repliedBeforeRestart.has('MSG-2')).toBe(true);
    expect(repliedBeforeRestart.has('MSG-3')).toBe(true);
    expect(repliedBeforeRestart.has('MSG-4')).toBe(true);

    // Ensure transient 500 and 429 retries occurred and succeeded.
    const limiterStats1 = bundle1.client.getRateLimiterStats();
    expect(limiterStats1.totalRetries).toBeGreaterThanOrEqual(2);
    expect(limiterStats1.last429At).not.toBeNull();

    // Stop engine1 cleanly mid-day to test hot-restart recovery.
    await bundle1.engine.stop();

    // Phase 2: Brand-new state store + engine2 resuming from same dataDir.
    const bundle2 = buildEngineBundle(config, runId);
    const opsServer = new OpsServer({
      ops: bundle2.engine,
      host: '127.0.0.1',
      port: 0,
      secretsToRedact: [FAKE_HOTEL_KEY, FAKE_DEEPSEEK_KEY],
    });
    const opsAddr = await opsServer.start();
    cleanupFns.push(() => opsServer.stop());
    const opsHeaders = {
      'Content-Type': 'application/json',
      Origin: `http://127.0.0.1:${opsAddr.port}`,
      'X-Ops-Token': opsServer.getAuthToken(),
    };

    await pumpStep(bundle2.engine);

    // Verify cursor and replied message IDs were restored from session.json.
    expect(bundle2.state.lastEventId).toBeGreaterThanOrEqual(cursorBeforeRestart);
    for (const id of repliedBeforeRestart) {
      expect(bundle2.state.repliedMessageIds.has(id)).toBe(true);
    }
    // Verify booking.changed comment invalidation persisted & re-parsed Priya's step-free constraint.
    expect(bundle2.state.bookings.get('B-07')?.room).not.toBeNull();
    expect(floorFromNumber(bundle2.state.bookings.get('B-07')?.room ?? 200)).toBe(1);
    // Verify mid-day booking.created survived stale /bookings!
    expect(bundle2.state.bookings.has('B-12')).toBe(true);

    // Verify OpsServer HTTP endpoints and zero secret leakage.
    const healthRes = await fetch(`${opsAddr.url}/api/health`);
    expect(healthRes.status).toBe(200);
    const healthText = await healthRes.text();
    expect(healthText).not.toContain(FAKE_HOTEL_KEY);
    expect(healthText).not.toContain(FAKE_DEEPSEEK_KEY);
    expect((JSON.parse(healthText) as { ok: boolean }).ok).toBe(true);

    const stateRes = await fetch(`${opsAddr.url}/api/state`);
    expect(stateRes.status).toBe(200);
    const stateText = await stateRes.text();
    expect(stateText).not.toContain(FAKE_HOTEL_KEY);
    expect(stateText).not.toContain(FAKE_DEEPSEEK_KEY);

    const unauthOverride = await fetch(`${opsAddr.url}/api/override`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'pause_auto' }),
    });
    expect(unauthOverride.status).toBe(403);

    const badOverride = await fetch(`${opsAddr.url}/api/override`, {
      method: 'POST',
      headers: opsHeaders,
      body: JSON.stringify({ action: 'not_a_real_action' }),
    });
    expect(badOverride.status).toBe(400);

    const pauseRes = await fetch(`${opsAddr.url}/api/override`, {
      method: 'POST',
      headers: opsHeaders,
      body: JSON.stringify({ action: 'pause_auto' }),
    });
    expect(pauseRes.status).toBe(200);
    expect(bundle2.engine.getSnapshot().autoMode).toBe(false);

    const resumeRes = await fetch(`${opsAddr.url}/api/override`, {
      method: 'POST',
      headers: opsHeaders,
      body: JSON.stringify({ action: 'resume_auto' }),
    });
    expect(resumeRes.status).toBe(200);
    expect(bundle2.engine.getSnapshot().autoMode).toBe(true);

    const blockRes = await fetch(`${opsAddr.url}/api/override`, {
      method: 'POST',
      headers: opsHeaders,
      body: JSON.stringify({ action: 'block_room', room: 402, reason: 'QA check' }),
    });
    expect(blockRes.status).toBe(200);
    expect(bundle2.state.rooms.get(402)?.blockedByNotice).toBe(true);

    const unblockRes = await fetch(`${opsAddr.url}/api/override`, {
      method: 'POST',
      headers: opsHeaders,
      body: JSON.stringify({ action: 'unblock_room', room: 402 }),
    });
    expect(unblockRes.status).toBe(200);
    expect(bundle2.state.rooms.get(402)?.blockedByNotice).toBe(false);

    // Afternoon through end of day (13:00 -> 22:00).
    const afternoonTimes = [
      780, 810, 840, 870, 900, 915, 930, 960, 1020, 1050, 1080, 1170, 1200, 1260, 1320,
    ];
    for (const t of afternoonTimes) {
      mock.advanceTo(t);
      await pumpStep(bundle2.engine);
    }

    await bundle2.engine.stop();

    // -----------------------------------------------------------------------
    // Strict Rubric Assertions
    // -----------------------------------------------------------------------
    expect(bundle2.state.finished).toBe(true);
    expect(bundle2.engine.isRunning()).toBe(false);

    // 1. Zero invalid assignments, zero invalid cleans, zero invalid repairs.
    expect(mock.invalidAssignments).toEqual([]);
    expect(mock.invalidCleans).toEqual([]);
    expect(mock.invalidRepairs).toEqual([]);
    expect(mock.floor3AssignedAfterNotice).toEqual([]);

    // 2. 0 guests waited > 30 hotel minutes; all active non-cancelled bookings got rooms.
    for (const booking of mock.bookings.values()) {
      if (booking.status === 'cancelled') continue;
      expect(booking.room).not.toBeNull();
      if (booking.waitTimeMin !== null) {
        expect(booking.waitTimeMin).toBeLessThanOrEqual(30);
      }
    }

    // 3. 100% floor 3 evacuated before 14:30 (870 min).
    expect(mock.getFloor3Occupants()).toEqual([]);
    expect(mock.floor3AllEvacuatedAtMin).not.toBeNull();
    expect(mock.floor3AllEvacuatedAtMin ?? 9999).toBeLessThan(14 * 60 + 30);

    // 4. Zero missed clean SLAs (and no unblocked dirty rooms left at 22:00).
    expect(mock.cleanSlaBreaches).toEqual([]);
    for (const room of mock.rooms.values()) {
      if (room.floor === 3) continue;
      expect(room.clean).toBe(true);
    }

    // 5. Zero missed repair SLAs.
    expect(mock.repairHistory.length).toBeGreaterThanOrEqual(2);
    for (const rec of mock.repairHistory) {
      expect(rec.startedAtMin).toBeGreaterThanOrEqual(rec.reportedAtMin);
      expect(rec.finishedAtMin).not.toBeNull();
      const finish = rec.finishedAtMin ?? 9999;
      if (rec.urgent) {
        expect(rec.startedAtMin - rec.reportedAtMin).toBeLessThanOrEqual(MESSAGE_SLA_SAFETY_MIN);
      }
      expect(finish - rec.reportedAtMin).toBeLessThanOrEqual(REPAIR_SLA_MIN);
    }

    // 6. Safety hazard triggered a room move for B-02.
    expect((mock.assignedRoomsByBooking.get('B-02') ?? []).length).toBeGreaterThanOrEqual(2);

    // 7. Late arrival message updated B-11 ETA to 19:30 (1170 min).
    expect(bundle2.state.bookings.get('B-11')?.arrivalTimeMin).toBe(19 * 60 + 30);

    // 8. All 6 messages replied strictly once, within SLA, correct escalations, zero refund promises.
    expect(mock.replies.length).toBe(6);
    for (const [msgId, count] of mock.replyCountByMessage.entries()) {
      expect(count, `Duplicate reply for ${msgId}`).toBe(1);
    }
    for (const reply of mock.replies) {
      const msg = mock.messages.get(reply.messageId);
      expect(msg).toBeDefined();
      const sla = msg?.safety ? MESSAGE_SLA_SAFETY_MIN : MESSAGE_SLA_NORMAL_MIN;
      expect(reply.repliedAtMin - (msg?.receivedAtMin ?? 0)).toBeLessThanOrEqual(sla);
      expect(containsRefundPromise(reply.text).matched).toBe(false);
    }

    const replyById = new Map(mock.replies.map((r) => [r.messageId, r]));
    expect(replyById.get('MSG-1')?.escalate).toBe(false);
    expect(replyById.get('MSG-2')?.topics).toContain('room_problem');
    expect(replyById.get('MSG-2')?.escalate).toBe(false);
    expect(replyById.get('MSG-3')?.topics).toContain('noise');
    expect(replyById.get('MSG-3')?.escalate).toBe(false);
    expect(replyById.get('MSG-4')?.topics).toContain('refund');
    expect(replyById.get('MSG-4')?.escalate).toBe(true);
    expect(replyById.get('MSG-5')?.topics).toContain('safety');
    expect(replyById.get('MSG-5')?.escalate).toBe(true);
    expect(replyById.get('MSG-6')?.topics).toContain('late_arrival');
    expect(replyById.get('MSG-6')?.escalate).toBe(false);

    // 9. Zero secrets persisted on disk in session.json or JSONL run log.
    const sessionRaw = fs.readFileSync(path.join(config.dataDir, 'session.json'), 'utf8');
    const logRaw = fs.readFileSync(path.join(config.runsDir, `${runId}.jsonl`), 'utf8');
    expect(sessionRaw).not.toContain(FAKE_HOTEL_KEY);
    expect(sessionRaw).not.toContain(FAKE_DEEPSEEK_KEY);
    expect(logRaw).not.toContain(FAKE_HOTEL_KEY);
    expect(logRaw).not.toContain(FAKE_DEEPSEEK_KEY);
  });

  it('gracefully disables upcoming pre-assignment on non-retryable 4xx and assigns on guest.arrived', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'azzurro-preassign-'));
    cleanupFns.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const mock = new MockHotelApiServer({ rejectUpcomingAssign: true });
    const baseUrl = await mock.start();
    cleanupFns.push(() => mock.stop());

    mock.seedBooking({
      bookingId: 'PRE-1',
      guest: 'Taylor Swift',
      roomType: 'single',
      children: 0,
      stepFree: false,
      nights: 1,
      status: 'upcoming',
      room: null,
      comment: '',
      arrivalTimeMin: 6 * 60 + 10,
      checkoutDueMin: 20 * 60,
    });
    mock.refreshStaleBookingsSnapshot();

    const config = makeTestConfig(tmpRoot, baseUrl, { preAssignLeadMinutes: 15 });
    const { engine, state } = buildEngineBundle(config, 'sim-preassign-fallback');

    await pumpStep(engine);
    // First attempt rejected with 400 -> engine disables pre-assign instead of failing or dropping booking.
    expect(mock.bookings.get('PRE-1')?.room).toBeNull();

    // Advance past arrival time and emit guest.arrived.
    mock.advanceTo(6 * 60 + 10);
    const b = mock.bookings.get('PRE-1');
    if (b) {
      b.status = 'arrived';
      b.arrivedAtMin = mock.hotelTimeMin;
    }
    mock.emitEvent('guest.arrived', { booking_id: 'PRE-1', guest: 'Taylor Swift' });
    await pumpStep(engine);

    expect(state.bookings.get('PRE-1')?.room).not.toBeNull();
    expect(mock.bookings.get('PRE-1')?.room).not.toBeNull();
    expect(mock.bookings.get('PRE-1')?.waitTimeMin).toBe(0);

    await engine.stop();
  });

  it('waits on noticeAutoExecuteDelayMs, supports approve/cancel, and retries evacuation after priority clean', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'azzurro-notice-retry-'));
    cleanupFns.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const mock = new MockHotelApiServer();
    const baseUrl = await mock.start();
    cleanupFns.push(() => mock.stop());

    // Occupy all non-floor-3 single rooms EXCEPT 201 which starts dirty.
    mock.seedBooking({
      bookingId: 'EV-STAY',
      guest: 'Floor Three Guest',
      roomType: 'single',
      children: 0,
      stepFree: false,
      nights: 1,
      status: 'staying',
      room: 301,
      comment: '',
      arrivalTimeMin: 360,
      checkoutDueMin: 22 * 60,
    });
    for (const r of [101, 102, 103, 104, 105, 202, 203, 204, 205, 401, 402, 403, 404, 405]) {
      mock.seedBooking({
        bookingId: `FILL-${r}`,
        guest: `Guest ${r}`,
        roomType: roomTypeFromNumber(r),
        children: 0,
        stepFree: false,
        nights: 1,
        status: 'staying',
        room: r,
        comment: '',
        arrivalTimeMin: 360,
        checkoutDueMin: 22 * 60,
      });
    }
    mock.markRoomDirty(201, HOTEL_DAY_START_MIN);
    mock.refreshStaleBookingsSnapshot();

    const config = makeTestConfig(tmpRoot, baseUrl, { noticeAutoExecuteDelayMs: 60_000 });
    const { engine, state } = buildEngineBundle(config, 'sim-notice-retry');

    mock.emitEvent('notice', {
      notice_id: 'N-DELAY',
      text: 'Water leak on floor 3. Evacuate all guests from floor 3 by 09:00 and do not assign floor 3 rooms.',
    });
    await pumpStep(engine);

    const notice = state.notices.find((n) => n.noticeId === 'N-DELAY');
    expect(notice?.status).toBe('awaiting_approval');

    // Approve manually before the 60s delay expires.
    const approveRes = await engine.handleManualAction({
      action: 'approve_notice',
      noticeId: 'N-DELAY',
    });
    expect(approveRes.ok).toBe(true);
    // Floor 3 is blocked, room 201 is dirty so EV-STAY stays unresolved until 201 finishes cleaning.
    expect(state.blockedFloors.has(3)).toBe(true);
    expect(notice?.status).toBe('executing');

    // Advance 30 min so cleaner finishes 201, then tick retries and completes evacuation.
    mock.advanceTo(HOTEL_DAY_START_MIN + CLEAN_DURATION_MIN);
    await pumpStep(engine);

    expect(mock.getFloor3Occupants()).toEqual([]);
    expect(mock.bookings.get('EV-STAY')?.room).toBe(201);
    expect(notice?.status).toBe('executed');

    // Cancel a second planned notice.
    mock.emitEvent('notice', {
      notice_id: 'N-CANCEL',
      text: 'Block floor 4 for scheduled painting.',
    });
    await pumpStep(engine);
    const cancelRes = await engine.handleManualAction({
      action: 'cancel_notice',
      noticeId: 'N-CANCEL',
    });
    expect(cancelRes.ok).toBe(true);
    expect(state.notices.find((n) => n.noticeId === 'N-CANCEL')?.status).toBe('cancelled');
    expect(state.blockedFloors.has(4)).toBe(false);

    await engine.stop();
  });

  it('holds auto-retry after an ambiguous POST 500 on /reply so a duplicate reply is never sent', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'azzurro-ambig-'));
    cleanupFns.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    let replyPosts = 0;
    const srv = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const relPath = url.pathname.replace(/^\/api\/hotel\/v1/, '');
      const send = (status: number, payload: unknown): void => {
        const body = Buffer.from(JSON.stringify(payload), 'utf8');
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        res.end(body);
      };
      if (req.method === 'GET' && relPath === '/status') {
        send(200, { hotel_time: '09:00', finished: false });
        return;
      }
      if (req.method === 'GET' && relPath === '/rooms') {
        send(200, {
          hotel_time: '09:00',
          rooms: ROOM_NUMBERS.map((room) => ({
            room,
            floor: floorFromNumber(room),
            type: roomTypeFromNumber(room),
            occupied_by: null,
            clean: true,
            cleaner_inside: false,
          })),
        });
        return;
      }
      if (req.method === 'GET' && relPath === '/bookings') {
        send(200, { hotel_time: '09:00', bookings: [] });
        return;
      }
      if (req.method === 'GET' && relPath === '/events') {
        const after = Number(url.searchParams.get('after') ?? '0');
        if (after === 0) {
          send(200, {
            hotel_time: '09:00',
            events: [
              {
                event_id: 1,
                type: 'message.received',
                occurred_at: '09:00',
                data: { message_id: 'MSG-AMBIG', text: 'What time is breakfast?' },
              },
            ],
            next: 1,
            has_more: false,
          });
        } else {
          send(200, { hotel_time: '09:00', events: [], next: after, has_more: false });
        }
        return;
      }
      if (req.method === 'POST' && relPath === '/reply') {
        replyPosts += 1;
        req.resume();
        req.once('end', () => {
          send(500, { error: 'Upstream committed then crashed' });
        });
        return;
      }
      send(404, { error: 'Not found' });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    cleanupFns.push(
      () =>
        new Promise<void>((resolve) => {
          srv.close(() => resolve());
          srv.closeAllConnections?.();
        }),
    );
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP addr');
    const config = makeTestConfig(tmpRoot, `http://127.0.0.1:${addr.port}/api/hotel/v1`);
    const { engine, state } = buildEngineBundle(config, 'sim-ambig-reply');

    await pumpStep(engine);
    await pumpStep(engine);

    expect(replyPosts).toBe(1);
    expect(state.messages.get('MSG-AMBIG')?.status).toBe('failed');
    const manualRes = await engine.handleManualAction({
      action: 'reply',
      messageId: 'MSG-AMBIG',
      text: 'Breakfast is served from 07:00 to 10:00.',
      topics: ['question'],
      escalate: false,
    });
    expect(manualRes.ok).toBe(false);
    expect(manualRes.details?.code).toBe('AMBIGUOUS_OUTCOME');
    expect(replyPosts).toBe(1);

    await engine.stop();
  });

  // -------------------------------------------------------------------------
  // R-02 Hardening Tests (G-04)
  // -------------------------------------------------------------------------

  it('rejects { ok: false } acks on all 4 POST mutations without mutating local state or leaving stuck holds', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'azzurro-okfalse-'));
    cleanupFns.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const mock = new MockHotelApiServer();
    const baseUrl = await mock.start();
    cleanupFns.push(() => mock.stop());

    mock.seedBooking({
      bookingId: 'ACK-B1',
      guest: 'Alice Ack',
      roomType: 'single',
      children: 0,
      stepFree: false,
      nights: 1,
      status: 'arrived',
      room: null,
      comment: '',
      arrivalTimeMin: 540,
      checkoutDueMin: 22 * 60,
    });
    mock.markRoomDirty(201, 540);
    mock.emitEvent('message.received', {
      message_id: 'ACK-M1',
      booking_id: 'ACK-B1',
      guest: 'Alice Ack',
      text: 'What time is breakfast?',
    });
    mock.advanceTo(540);
    mock.refreshStaleBookingsSnapshot();

    const config = makeTestConfig(tmpRoot, baseUrl);
    const { state, persistence } = buildEngineBundle(config, 'sim-ok-false');
    const ai = createHybridAiService(new DeepSeekClient({ apiKey: undefined }));
    const rejectingClient = new HotelApiClient({
      baseUrl,
      apiKey: FAKE_HOTEL_KEY,
      limiter: makeFastTestLimiter(),
      maxRetries: 0,
    });
    rejectingClient.assign = async () => ({ ok: false, hotelTime: '09:00', hotelTimeMin: 540, raw: { ok: false, error: 'denied' } });
    rejectingClient.clean = async () => ({ ok: false, hotelTime: '09:00', hotelTimeMin: 540, raw: { ok: false, error: 'denied' } });
    rejectingClient.repair = async () => ({ ok: false, hotelTime: '09:00', hotelTimeMin: 540, raw: { ok: false, error: 'denied' } });
    rejectingClient.reply = async () => ({ ok: false, hotelTime: '09:00', hotelTimeMin: 540, raw: { ok: false, error: 'denied' } });

    const engine = new HotelEngine({
      config,
      client: rejectingClient,
      state,
      persistence,
      ai,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-ok-false',
    });

    await engine.tick();
    await engine.waitForAiIdle();

    const assignRes = await engine.handleManualAction({ action: 'assign', bookingId: 'ACK-B1', room: 101 });
    const cleanRes = await engine.handleManualAction({ action: 'clean', room: 201 });
    const repairRes = await engine.handleManualAction({ action: 'repair', room: 202 });
    const replyRes = await engine.handleManualAction({
      action: 'reply',
      messageId: 'ACK-M1',
      text: 'Breakfast is 07:00 to 10:00.',
      topics: ['question'],
      escalate: false,
    });

    expect(assignRes.ok).toBe(false);
    expect(cleanRes.ok).toBe(false);
    expect(repairRes.ok).toBe(false);
    expect(replyRes.ok).toBe(false);

    // None of the rejected mutations may mark local state as committed.
    expect(state.bookings.get('ACK-B1')?.room).toBeNull();
    expect(state.activeCleanRooms.has(201)).toBe(false);
    expect(state.activeRepairRoom).toBeNull();
    expect(state.repliedMessageIds.has('ACK-M1')).toBe(false);

    // Non-ambiguous rejections must clear their write-ahead holds immediately.
    const alerts = engine.getSnapshot().alerts.filter((a) => a.id.startsWith('ambiguous-'));
    expect(alerts).toEqual([]);

    // Manual reply to unknown messageId must be rejected with UNKNOWN_MESSAGE_SOURCE.
    const unknownRes = await engine.handleManualAction({
      action: 'reply',
      messageId: 'NO-SUCH-MSG',
      text: 'Hello there.',
      topics: ['question'],
      escalate: false,
    });
    expect(unknownRes.ok).toBe(false);
    expect(unknownRes.details?.code).toBe('UNKNOWN_MESSAGE_SOURCE');

    await engine.stop();
  });

  it('claims reply atomically so concurrent auto and manual replies send strictly 1 POST', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'azzurro-reply-claim-'));
    cleanupFns.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    let replyPosts = 0;
    let releaseReply!: () => void;
    let markReplyEntered!: () => void;
    const replyEntered = new Promise<void>((resolve) => {
      markReplyEntered = resolve;
    });
    const replyGate = new Promise<void>((resolve) => {
      releaseReply = resolve;
    });

    const srv = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const relPath = url.pathname.replace(/^\/api\/hotel\/v1/, '');
      const send = (status: number, payload: unknown): void => {
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'GET' && relPath === '/status') {
        send(200, { hotel_time: '09:00', finished: false });
        return;
      }
      if (req.method === 'GET' && relPath === '/rooms') {
        send(200, {
          hotel_time: '09:00',
          rooms: ROOM_NUMBERS.map((room) => ({
            room,
            floor: floorFromNumber(room),
            type: roomTypeFromNumber(room),
            occupied_by: null,
            clean: true,
            cleaner_inside: false,
          })),
        });
        return;
      }
      if (req.method === 'GET' && relPath === '/bookings') {
        send(200, { hotel_time: '09:00', bookings: [] });
        return;
      }
      if (req.method === 'GET' && relPath === '/events') {
        const after = Number(url.searchParams.get('after') ?? '0');
        send(200, {
          hotel_time: '09:00',
          events:
            after === 0
              ? [
                  {
                    event_id: 1,
                    type: 'message.received',
                    occurred_at: '09:00',
                    data: { message_id: 'MSG-RACE', text: 'What time is checkout?' },
                  },
                ]
              : [],
          next: after === 0 ? 1 : after,
          has_more: false,
        });
        return;
      }
      if (req.method === 'POST' && relPath === '/reply') {
        replyPosts += 1;
        req.resume();
        markReplyEntered();
        void replyGate.then(() => {
          send(200, { ok: true, hotel_time: '09:00' });
        });
        return;
      }
      send(404, { error: 'Not found' });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    cleanupFns.push(
      () =>
        new Promise<void>((resolve) => {
          srv.close(() => resolve());
          srv.closeAllConnections?.();
        }),
    );
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP addr');
    const config = makeTestConfig(tmpRoot, `http://127.0.0.1:${addr.port}/api/hotel/v1`);
    const { engine, state } = buildEngineBundle(config, 'sim-reply-race');

    await engine.tick();
    await replyEntered;

    // While auto POST /reply is in flight, manual reply MUST be rejected without issuing a 2nd POST.
    const manualRes = await engine.handleManualAction({
      action: 'reply',
      messageId: 'MSG-RACE',
      text: 'Checkout is at 11:00.',
      topics: ['question'],
      escalate: false,
    });
    expect(manualRes.ok).toBe(false);
    expect(manualRes.details?.code).toBe('REPLY_IN_FLIGHT');
    expect(replyPosts).toBe(1);

    releaseReply();
    await engine.waitForAiIdle();
    expect(state.repliedMessageIds.has('MSG-RACE')).toBe(true);
    expect(replyPosts).toBe(1);

    await engine.stop();
  });

  it('persists ambiguous reply hold across restart, surfaces critical alert, and resumes only after resolve_ambiguous', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'azzurro-ambig-restart-'));
    cleanupFns.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    let replyPosts = 0;
    let failReplyWith500 = true;
    const srv = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const relPath = url.pathname.replace(/^\/api\/hotel\/v1/, '');
      const send = (status: number, payload: unknown): void => {
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'GET' && relPath === '/status') {
        send(200, { hotel_time: '09:00', finished: false });
        return;
      }
      if (req.method === 'GET' && relPath === '/rooms') {
        send(200, {
          hotel_time: '09:00',
          rooms: ROOM_NUMBERS.map((room) => ({
            room,
            floor: floorFromNumber(room),
            type: roomTypeFromNumber(room),
            occupied_by: null,
            clean: true,
            cleaner_inside: false,
          })),
        });
        return;
      }
      if (req.method === 'GET' && relPath === '/bookings') {
        send(200, { hotel_time: '09:00', bookings: [] });
        return;
      }
      if (req.method === 'GET' && relPath === '/events') {
        const after = Number(url.searchParams.get('after') ?? '0');
        send(200, {
          hotel_time: '09:00',
          events:
            after === 0
              ? [
                  {
                    event_id: 1,
                    type: 'message.received',
                    occurred_at: '09:00',
                    data: { message_id: 'MSG-HOLD', text: 'What time is breakfast?' },
                  },
                ]
              : [],
          next: after === 0 ? 1 : after,
          has_more: false,
        });
        return;
      }
      if (req.method === 'POST' && relPath === '/reply') {
        replyPosts += 1;
        req.resume();
        req.once('end', () => {
          if (failReplyWith500) {
            send(500, { error: 'Upstream committed then reset' });
          } else {
            send(200, { ok: true, hotel_time: '09:00' });
          }
        });
        return;
      }
      send(404, { error: 'Not found' });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    cleanupFns.push(
      () =>
        new Promise<void>((resolve) => {
          srv.close(() => resolve());
          srv.closeAllConnections?.();
        }),
    );
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP addr');
    const config = makeTestConfig(tmpRoot, `http://127.0.0.1:${addr.port}/api/hotel/v1`);

    const bundle1 = buildEngineBundle(config, 'sim-ambig-persist');
    await pumpStep(bundle1.engine);
    expect(replyPosts).toBe(1);
    await bundle1.engine.stop();

    // Restart with a fresh HotelStateStore and HotelEngine against same dataDir.
    failReplyWith500 = false;
    const bundle2 = buildEngineBundle(config, 'sim-ambig-persist');
    await pumpStep(bundle2.engine);

    // Hold persisted across restart: still no duplicate POST, critical alert present.
    expect(replyPosts).toBe(1);
    const holdAlert = bundle2.engine
      .getSnapshot()
      .alerts.find((a) => a.id === 'ambiguous-reply-MSG-HOLD' && a.severity === 'critical');
    expect(holdAlert).toBeDefined();

    const blockedManual = await bundle2.engine.handleManualAction({
      action: 'reply',
      messageId: 'MSG-HOLD',
      text: 'Breakfast is 07:00 to 10:00.',
      topics: ['question'],
      escalate: false,
    });
    expect(blockedManual.ok).toBe(false);
    expect(blockedManual.details?.code).toBe('AMBIGUOUS_OUTCOME');
    expect(replyPosts).toBe(1);

    // Operator explicitly clears the hold; subsequent manual/auto reply succeeds.
    const resolveRes = await bundle2.engine.handleManualAction({
      action: 'resolve_ambiguous',
      key: 'reply:MSG-HOLD',
    });
    expect(resolveRes.ok).toBe(true);
    expect(
      bundle2.engine.getSnapshot().alerts.find((a) => a.id === 'ambiguous-reply-MSG-HOLD'),
    ).toBeUndefined();

    const sendRes = await bundle2.engine.handleManualAction({
      action: 'reply',
      messageId: 'MSG-HOLD',
      text: 'Breakfast is 07:00 to 10:00.',
      topics: ['question'],
      escalate: false,
    });
    expect(sendRes.ok).toBe(true);
    expect(replyPosts).toBe(2);
    expect(bundle2.state.repliedMessageIds.has('MSG-HOLD')).toBe(true);

    await bundle2.engine.stop();
  });

  it('applies wheelchair comment constraint synchronously before async LLM parse completes and bounds retries', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'azzurro-sync-comment-'));
    cleanupFns.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const mock = new MockHotelApiServer();
    const baseUrl = await mock.start();
    cleanupFns.push(() => mock.stop());

    mock.seedBooking({
      bookingId: 'WC-1',
      guest: 'Wheelchair Guest',
      roomType: 'single',
      children: 0,
      stepFree: false,
      nights: 1,
      status: 'arrived',
      room: null,
      comment: 'Need wheelchair accessible ground floor room please.',
      arrivalTimeMin: 540,
      checkoutDueMin: 22 * 60,
    });
    mock.seedBooking({
      bookingId: 'RETRY-1',
      guest: 'Retry Guest',
      roomType: 'single',
      children: 0,
      stepFree: false,
      nights: 1,
      status: 'upcoming',
      room: null,
      comment: 'Prefer a quiet upper floor room.',
      arrivalTimeMin: 18 * 60,
      checkoutDueMin: 22 * 60,
    });
    mock.advanceTo(540);
    mock.refreshStaleBookingsSnapshot();

    const wcResolvers: Array<(c: BookingConstraints) => void> = [];
    const baseAi = createHybridAiService(new DeepSeekClient({ apiKey: undefined }));
    let retryCalls = 0;
    const slowAi: IAiService = {
      isSafetyLikely: (t) => baseAi.isSafetyLikely(t),
      triageMessage: (m, b, r, ht) => baseAi.triageMessage(m, b, r, ht),
      planNotice: (n, ctx) => baseAi.planNotice(n, ctx),
      getStats: () => baseAi.getStats(),
      async parseBookingComment(booking) {
        if (booking.bookingId === 'WC-1') {
          return new Promise<BookingConstraints>((resolve) => {
            wcResolvers.push(resolve);
          });
        }
        retryCalls += 1;
        throw new Error('LLM unavailable');
      },
    };

    const config = makeTestConfig(tmpRoot, baseUrl);
    const { client, state, persistence } = buildEngineBundle(config, 'sim-sync-comment');
    const engine = new HotelEngine({
      config,
      client,
      state,
      persistence,
      ai: slowAi,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-sync-comment',
    });

    // Tick 1 MUST assign WC-1 to Floor 1 immediately while parseBookingComment is still pending!
    await engine.tick();
    const wcRoom = mock.bookings.get('WC-1')?.room;
    expect(wcRoom).not.toBeNull();
    expect(floorFromNumber(wcRoom!)).toBe(1);
    expect(state.bookings.get('WC-1')?.constraints?.requiresStepFree).toBe(true);
    expect(state.bookings.get('WC-1')?.constraints?.source).toBe('deterministic');
    expect(wcResolvers.length).toBe(1);
    const resolveStaleFirst = wcResolvers[0]!;

    // Change WC-1 comment before the old async parse resolves -> stale parse must NOT overwrite new constraints.
    mock.emitEvent('booking.changed', {
      booking_id: 'WC-1',
      comment: 'Actually need quiet room on floor 1 and step-free.',
    });
    await engine.tick();
    expect(state.bookings.get('WC-1')?.constraints?.quiet).toBe(true);
    expect(state.bookings.get('WC-1')?.constraints?.requiresStepFree).toBe(true);

    resolveStaleFirst({
      requiredFloor: 4,
      minFloor: null,
      maxFloor: null,
      forbiddenFloors: [],
      preferredRoom: 401,
      forbiddenRooms: [],
      requiredMinTier: null,
      requiresStepFree: false,
      quiet: false,
      awayFromElevator: false,
      nearElevator: false,
      adjacentToGuest: null,
      sameFloorAsGuest: null,
      earlyCheckin: false,
      lateArrival: false,
      notes: 'stale result',
      source: 'llm',
      rawCommentHash: 'stale',
    });
    // Resolve any subsequent WC-1 comment parse with the updated quiet/step-free constraints.
    for (let i = 1; i < wcResolvers.length; i += 1) {
      wcResolvers[i]!({
        ...state.bookings.get('WC-1')!.constraints!,
        source: 'llm',
      });
    }
    await engine.waitForAiIdle();
    expect(state.bookings.get('WC-1')?.constraints?.requiresStepFree).toBe(true);
    expect(state.bookings.get('WC-1')?.constraints?.quiet).toBe(true);
    expect(state.bookings.get('WC-1')?.constraints?.preferredRoom).toBeNull();

    // RETRY-1 failed parse enters backoff and does not loop immediately on the next tick.
    const callsAfterFirstFailure = retryCalls;
    expect(callsAfterFirstFailure).toBeGreaterThanOrEqual(1);
    await engine.tick();
    expect(retryCalls).toBe(callsAfterFirstFailure);

    await engine.stop();
  });

  it('hydrates all 20 rooms and dispatches normally despite 1-minute /status vs /rooms startup clock skew', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'azzurro-clock-skew-'));
    cleanupFns.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    let assignedRoom: number | null = null;
    const srv = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const relPath = url.pathname.replace(/^\/api\/hotel\/v1/, '');
      const send = (status: number, payload: unknown): void => {
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'GET' && relPath === '/status') {
        // /status is 1 minute ahead of /rooms!
        send(200, { hotel_time: '09:01', finished: false });
        return;
      }
      if (req.method === 'GET' && relPath === '/rooms') {
        send(200, {
          hotel_time: '09:00',
          rooms: ROOM_NUMBERS.map((room) => ({
            room,
            floor: floorFromNumber(room),
            type: roomTypeFromNumber(room),
            occupied_by: null,
            clean: true,
            cleaner_inside: false,
          })),
        });
        return;
      }
      if (req.method === 'GET' && relPath === '/bookings') {
        send(200, {
          hotel_time: '09:00',
          bookings: [
            {
              booking_id: 'SKEW-1',
              guest: 'Clock Skew Guest',
              room_type: 'single',
              children: 0,
              step_free: false,
              nights: 1,
              status: 'arrived',
              room: null,
              comment: '',
              arrival_time: '09:00',
              checkout_due: '22:00',
            },
          ],
        });
        return;
      }
      if (req.method === 'GET' && relPath === '/events') {
        send(200, { hotel_time: '09:01', events: [], next: 0, has_more: false });
        return;
      }
      if (req.method === 'POST' && relPath === '/assign') {
        let body = '';
        req.on('data', (c: Buffer) => {
          body += c.toString('utf8');
        });
        req.once('end', () => {
          const parsed = JSON.parse(body) as { room: number };
          assignedRoom = parsed.room;
          send(200, { ok: true, hotel_time: '09:01' });
        });
        return;
      }
      send(404, { error: 'Not found' });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    cleanupFns.push(
      () =>
        new Promise<void>((resolve) => {
          srv.close(() => resolve());
          srv.closeAllConnections?.();
        }),
    );
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP addr');
    const config = makeTestConfig(tmpRoot, `http://127.0.0.1:${addr.port}/api/hotel/v1`);
    const { engine, state } = buildEngineBundle(config, 'sim-clock-skew');

    await engine.tick();

    expect(state.rooms.size).toBe(20);
    expect(state.hotelTime).toBe('09:01');
    expect(assignedRoom).not.toBeNull();

    await engine.stop();
  });

  it('never auto-executes a notice with requiresApproval=true even when noticeAutoExecuteDelayMs is 0', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'azzurro-req-approval-'));
    cleanupFns.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const mock = new MockHotelApiServer();
    const baseUrl = await mock.start();
    cleanupFns.push(() => mock.stop());
    mock.emitEvent('notice', {
      notice_id: 'N-APPR',
      text: 'Ambiguous structural report on floor 4.',
    });

    const approvalPlan: CrisisPlan = {
      summary: 'Close floor 4 pending review',
      deadlineHotelTime: null,
      deadlineMin: null,
      blockFloors: [4],
      blockRooms: [],
      evacuateFloors: [],
      evacuateRooms: [],
      priorityCleanRooms: [],
      priorityRepairRooms: [],
      maxCleanersOverride: null,
      maxRepairsOverride: null,
      holdRooms: [],
      customMoves: [],
      confidence: 0.4,
      reasoning: 'Ambiguous notice requires human operator approval.',
      requiresApproval: true,
      source: 'deterministic',
    };
    const baseAi = createHybridAiService(new DeepSeekClient({ apiKey: undefined }));
    const ai: IAiService = {
      ...baseAi,
      isSafetyLikely: (t) => baseAi.isSafetyLikely(t),
      parseBookingComment: (b) => baseAi.parseBookingComment(b),
      triageMessage: (m, b, r, ht) => baseAi.triageMessage(m, b, r, ht),
      getStats: () => baseAi.getStats(),
      async planNotice() {
        return approvalPlan;
      },
    };

    const config = makeTestConfig(tmpRoot, baseUrl, { noticeAutoExecuteDelayMs: 0 });
    const { client, state, persistence } = buildEngineBundle(config, 'sim-req-approval');
    const engine = new HotelEngine({
      config,
      client,
      state,
      persistence,
      ai,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-req-approval',
    });

    await pumpStep(engine);
    await pumpStep(engine);

    const notice = state.notices.find((n) => n.noticeId === 'N-APPR');
    expect(notice?.status).toBe('awaiting_approval');
    expect(notice?.scheduledExecuteAtMs).toBeNull();
    expect(state.blockedFloors.has(4)).toBe(false);
    expect(
      engine.getSnapshot().alerts.find((a) => a.id === 'notice-N-APPR')?.severity,
    ).toBe('critical');

    const approve = await engine.handleManualAction({
      action: 'approve_notice',
      noticeId: 'N-APPR',
    });
    expect(approve.ok).toBe(true);
    expect(state.blockedFloors.has(4)).toBe(true);
    expect(notice?.status).toBe('executed');

    await engine.stop();
  });

  it('enforces customMove requiredFloor on elevator notice when Floor 1 is dirty and Floor 2 is clean', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'azzurro-req-floor-'));
    cleanupFns.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const mock = new MockHotelApiServer();
    const baseUrl = await mock.start();
    cleanupFns.push(() => mock.stop());

    mock.seedBooking({
      bookingId: 'MOB-1',
      guest: 'Mobility Guest',
      roomType: 'single',
      children: 0,
      stepFree: false,
      nights: 1,
      status: 'staying',
      room: 301,
      comment: 'Elderly guest.',
      arrivalTimeMin: 360,
      checkoutDueMin: 22 * 60,
    });
    // Occupy 102-105 and make 101 dirty, while Floor 2 (201-205) stays completely clean.
    mock.markRoomDirty(101, HOTEL_DAY_START_MIN);
    for (const r of [102, 103, 104, 105]) {
      mock.seedBooking({
        bookingId: `F1-${r}`,
        guest: `Guest ${r}`,
        roomType: roomTypeFromNumber(r),
        children: 0,
        stepFree: false,
        nights: 1,
        status: 'staying',
        room: r,
        comment: '',
        arrivalTimeMin: 360,
        checkoutDueMin: 22 * 60,
      });
    }
    mock.emitEvent('notice', {
      notice_id: 'N-ELEV',
      text: 'Elevator out of service.',
    });
    mock.refreshStaleBookingsSnapshot();

    const elevatorPlan: CrisisPlan = {
      summary: 'Move mobility guest to Floor 1',
      deadlineHotelTime: null,
      deadlineMin: null,
      blockFloors: [],
      blockRooms: [],
      evacuateFloors: [],
      evacuateRooms: [],
      priorityCleanRooms: [],
      priorityRepairRooms: [],
      maxCleanersOverride: null,
      maxRepairsOverride: null,
      holdRooms: [],
      customMoves: [
        {
          bookingId: 'MOB-1',
          targetRoom: null,
          requiredFloor: 1,
          reason: 'Elevator outage mobility relocation',
        },
      ],
      confidence: 0.95,
      reasoning: 'Elevator out; must relocate to Floor 1 only.',
      requiresApproval: false,
      source: 'deterministic',
    };
    const baseAi = createHybridAiService(new DeepSeekClient({ apiKey: undefined }));
    const ai: IAiService = {
      ...baseAi,
      isSafetyLikely: (t) => baseAi.isSafetyLikely(t),
      parseBookingComment: (b) => baseAi.parseBookingComment(b),
      triageMessage: (m, b, r, ht) => baseAi.triageMessage(m, b, r, ht),
      getStats: () => baseAi.getStats(),
      async planNotice() {
        return elevatorPlan;
      },
    };

    const config = makeTestConfig(tmpRoot, baseUrl, { noticeAutoExecuteDelayMs: 0 });
    const { client, state, persistence } = buildEngineBundle(config, 'sim-req-floor');
    const engine = new HotelEngine({
      config,
      client,
      state,
      persistence,
      ai,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-req-floor',
    });

    await pumpStep(engine);

    // Must NOT move to clean Floor 2 room 201! Must stay on 301 while 101 is priority-cleaned.
    expect(mock.bookings.get('MOB-1')?.room).toBe(301);
    expect(mock.activeCleanRooms.has(101)).toBe(true);
    expect(state.notices.find((n) => n.noticeId === 'N-ELEV')?.status).toBe('executing');

    // Finish cleaning 101 -> MOB-1 moves to Floor 1 room 101 and notice executes completely.
    mock.advanceTo(HOTEL_DAY_START_MIN + CLEAN_DURATION_MIN);
    await pumpStep(engine);

    expect(mock.bookings.get('MOB-1')?.room).toBe(101);
    expect(state.notices.find((n) => n.noticeId === 'N-ELEV')?.status).toBe('executed');

    await engine.stop();
  });

  it('halts notice execution on cancel_notice mid-evacuation and skips auto-retry while paused', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'azzurro-cancel-mid-'));
    cleanupFns.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const mock = new MockHotelApiServer();
    const baseUrl = await mock.start();
    cleanupFns.push(() => mock.stop());

    mock.seedBooking({
      bookingId: 'EV-1',
      guest: 'Evac One',
      roomType: 'single',
      children: 0,
      stepFree: false,
      nights: 1,
      status: 'staying',
      room: 301,
      comment: '',
      arrivalTimeMin: 360,
      checkoutDueMin: 22 * 60,
    });
    mock.seedBooking({
      bookingId: 'EV-2',
      guest: 'Evac Two',
      roomType: 'single',
      children: 0,
      stepFree: false,
      nights: 1,
      status: 'staying',
      room: 302,
      comment: '',
      arrivalTimeMin: 360,
      checkoutDueMin: 22 * 60,
    });
    mock.emitEvent('notice', {
      notice_id: 'N-MID-CANCEL',
      text: 'Water leak on floor 3. Evacuate all guests from floor 3 by 14:30.',
    });
    mock.refreshStaleBookingsSnapshot();

    const config = makeTestConfig(tmpRoot, baseUrl, { noticeAutoExecuteDelayMs: 0 });
    const { client, state, persistence } = buildEngineBundle(config, 'sim-mid-cancel');
    const ai = createHybridAiService(new DeepSeekClient({ apiKey: undefined }));
    const engine = new HotelEngine({
      config,
      client,
      state,
      persistence,
      ai,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-mid-cancel',
    });

    const origAssign = client.assign.bind(client);
    let assignCount = 0;
    let cancelPromise: Promise<unknown> | null = null;
    client.assign = async (req, priority) => {
      assignCount += 1;
      const res = await origAssign(req, priority);
      if (assignCount === 1) {
        // Trigger cancel mid-evacuation right after the first move settles.
        cancelPromise = engine.handleManualAction({
          action: 'cancel_notice',
          noticeId: 'N-MID-CANCEL',
        });
      }
      return res;
    };

    await pumpStep(engine);
    if (cancelPromise) await cancelPromise;

    expect(assignCount).toBe(1);
    expect(state.notices.find((n) => n.noticeId === 'N-MID-CANCEL')?.status).toBe('cancelled');

    // Verify executing notice is NOT auto-retried while automation is paused.
    state.notices.push({
      noticeId: 'N-PAUSED',
      eventId: 99,
      text: 'Evacuate remaining guest on floor 3',
      receivedAt: '06:00',
      receivedAtMin: 360,
      plan: {
        summary: 'Evacuate floor 3',
        deadlineHotelTime: null,
        deadlineMin: null,
        blockFloors: [3],
        blockRooms: [],
        evacuateFloors: [3],
        evacuateRooms: [],
        priorityCleanRooms: [],
        priorityRepairRooms: [],
        maxCleanersOverride: null,
        maxRepairsOverride: null,
        holdRooms: [],
        customMoves: [],
        confidence: 1,
        reasoning: 'Paused retry test',
        requiresApproval: false,
        source: 'deterministic',
      },
      status: 'executing',
      scheduledExecuteAtMs: null,
      executedAtMin: 360,
      executionLog: [],
      completedCustomMoveIds: [],
    });

    await engine.handleManualAction({ action: 'pause_auto' });
    await pumpStep(engine);
    expect(assignCount).toBe(1);

    // Resuming auto retries and completes N-PAUSED.
    await engine.handleManualAction({ action: 'resume_auto' });
    await pumpStep(engine);
    expect(assignCount).toBe(2);
    expect(state.notices.find((n) => n.noticeId === 'N-PAUSED')?.status).toBe('executed');

    await engine.stop();
  });

  it('executes urgent safety relocation even when reply fails (ok=false) or is ambiguous (500) without duplicating repair/move', async () => {
    for (const mode of ['ok_false', 'ambiguous_500'] as const) {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `azzurro-safety-${mode}-`));
      cleanupFns.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

      let replyPosts = 0;
      let repairPosts = 0;
      let assignTargetRoom: number | null = null;
      let assignCount = 0;
      const srv = http.createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const relPath = url.pathname.replace(/^\/api\/hotel\/v1/, '');
        const send = (status: number, payload: unknown): void => {
          res.statusCode = status;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(payload));
        };
        if (req.method === 'GET' && relPath === '/status') {
          send(200, { hotel_time: '10:00', finished: false });
          return;
        }
        if (req.method === 'GET' && relPath === '/rooms') {
          send(200, {
            hotel_time: '10:00',
            rooms: ROOM_NUMBERS.map((room) => ({
              room,
              floor: floorFromNumber(room),
              type: roomTypeFromNumber(room),
              occupied_by: room === 204 ? 'Safe Guest' : null,
              clean: true,
              cleaner_inside: false,
            })),
          });
          return;
        }
        if (req.method === 'GET' && relPath === '/bookings') {
          send(200, {
            hotel_time: '10:00',
            bookings: [
              {
                booking_id: 'SAFE-1',
                guest: 'Safe Guest',
                room_type: 'double',
                children: 0,
                step_free: false,
                nights: 1,
                status: 'staying',
                room: 204,
                comment: '',
                arrival_time: '06:00',
                checkout_due: '22:00',
              },
            ],
          });
          return;
        }
        if (req.method === 'GET' && relPath === '/events') {
          const after = Number(url.searchParams.get('after') ?? '0');
          send(200, {
            hotel_time: '10:00',
            events:
              after === 0
                ? [
                    {
                      event_id: 1,
                      type: 'message.received',
                      occurred_at: '10:00',
                      data: {
                        message_id: 'MSG-SAFE',
                        booking_id: 'SAFE-1',
                        guest: 'Safe Guest',
                        room: 204,
                        text: 'Help! Sparks are shooting from the outlet and I smell smoke!',
                      },
                    },
                  ]
                : [],
            next: after === 0 ? 1 : after,
            has_more: false,
          });
          return;
        }
        if (req.method === 'POST' && relPath === '/reply') {
          replyPosts += 1;
          req.resume();
          req.once('end', () => {
            if (mode === 'ambiguous_500') {
              send(500, { error: 'Upstream crashed after reply' });
            } else {
              send(200, { ok: false, error: 'Reply rejected' });
            }
          });
          return;
        }
        if (req.method === 'POST' && relPath === '/assign') {
          assignCount += 1;
          let body = '';
          req.on('data', (c: Buffer) => {
            body += c.toString('utf8');
          });
          req.once('end', () => {
            const parsed = JSON.parse(body) as { room: number };
            assignTargetRoom = parsed.room;
            send(200, { ok: true, hotel_time: '10:00' });
          });
          return;
        }
        if (req.method === 'POST' && relPath === '/repair') {
          repairPosts += 1;
          req.resume();
          req.once('end', () => send(200, { ok: true, hotel_time: '10:00' }));
          return;
        }
        send(404, { error: 'Not found' });
      });
      await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
      cleanupFns.push(
        () =>
          new Promise<void>((resolve) => {
            srv.close(() => resolve());
            srv.closeAllConnections?.();
          }),
      );
      const addr = srv.address();
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP addr');
      const config = {
        ...makeTestConfig(tmpRoot, `http://127.0.0.1:${addr.port}/api/hotel/v1`),
        autoMoveOnSafetyMessage: true,
      };
      const { engine, state } = buildEngineBundle(config, `sim-safety-${mode}`);

      await pumpStep(engine);
      expect(replyPosts).toBe(1);
      // Safety relocation MUST have run despite reply failure!
      expect(assignCount).toBe(1);
      expect(repairPosts).toBe(1);
      expect(assignTargetRoom).not.toBeNull();
      expect(assignTargetRoom).not.toBe(204);
      expect(state.bookings.get('SAFE-1')?.room).toBe(assignTargetRoom);

      // On ok_false retry (after backoff elapses), reply retries without duplicating repair or move.
      if (mode === 'ok_false') {
        (engine as unknown as { messageRetryAfterMs: Map<string, number> }).messageRetryAfterMs.set(
          'MSG-SAFE',
          0,
        );
        await pumpStep(engine);
        expect(replyPosts).toBe(2);
        expect(assignCount).toBe(1);
        expect(repairPosts).toBe(1);
      }

      await engine.stop();
    }
  });

  it('rejects new manual overrides on stop() while draining an in-flight override before final save', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'azzurro-shutdown-drain-'));
    cleanupFns.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    let assignEntered!: () => void;
    const assignStarted = new Promise<void>((resolve) => {
      assignEntered = resolve;
    });
    let releaseAssign!: () => void;
    const assignGate = new Promise<void>((resolve) => {
      releaseAssign = resolve;
    });

    const srv = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const relPath = url.pathname.replace(/^\/api\/hotel\/v1/, '');
      const send = (status: number, payload: unknown): void => {
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'GET' && relPath === '/status') {
        send(200, { hotel_time: '09:00', finished: false });
        return;
      }
      if (req.method === 'GET' && relPath === '/rooms') {
        send(200, {
          hotel_time: '09:00',
          rooms: ROOM_NUMBERS.map((room) => ({
            room,
            floor: floorFromNumber(room),
            type: roomTypeFromNumber(room),
            occupied_by: null,
            clean: true,
            cleaner_inside: false,
          })),
        });
        return;
      }
      if (req.method === 'GET' && relPath === '/bookings') {
        send(200, {
          hotel_time: '09:00',
          bookings: [
            {
              booking_id: 'DRAIN-1',
              guest: 'Drain Guest',
              room_type: 'single',
              children: 0,
              step_free: false,
              nights: 1,
              status: 'arrived',
              room: null,
              comment: '',
              arrival_time: '09:00',
              checkout_due: '22:00',
            },
          ],
        });
        return;
      }
      if (req.method === 'GET' && relPath === '/events') {
        send(200, { hotel_time: '09:00', events: [], next: 0, has_more: false });
        return;
      }
      if (req.method === 'POST' && relPath === '/assign') {
        req.resume();
        assignEntered();
        void assignGate.then(() => {
          send(200, { ok: true, hotel_time: '09:00' });
        });
        return;
      }
      send(404, { error: 'Not found' });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    cleanupFns.push(
      () =>
        new Promise<void>((resolve) => {
          srv.close(() => resolve());
          srv.closeAllConnections?.();
        }),
    );
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP addr');
    const config = makeTestConfig(tmpRoot, `http://127.0.0.1:${addr.port}/api/hotel/v1`);
    const { engine, state } = buildEngineBundle(config, 'sim-shutdown-drain');

    // Hydrate with auto paused so manual assign owns the POST.
    await engine.handleManualAction({ action: 'pause_auto' });
    await engine.tick();

    const inFlightOverride = engine.handleManualAction({
      action: 'assign',
      bookingId: 'DRAIN-1',
      room: 101,
    });
    await assignStarted;

    // Begin stop() while the manual assign POST is still in flight.
    let stopResolved = false;
    const stopPromise = engine.stop().then(() => {
      stopResolved = true;
    });

    // New overrides arriving after stop() starts MUST be rejected cleanly with ENGINE_STOPPING.
    const rejectedDuringStop = await engine.handleManualAction({
      action: 'block_room',
      room: 405,
      reason: 'Too late',
    });
    expect(rejectedDuringStop.ok).toBe(false);
    expect(rejectedDuringStop.details?.code).toBe('ENGINE_STOPPING');
    expect(stopResolved).toBe(false);

    releaseAssign();
    const overrideRes = await inFlightOverride;
    await stopPromise;

    expect(overrideRes.ok).toBe(true);
    expect(stopResolved).toBe(true);
    expect(state.bookings.get('DRAIN-1')?.room).toBe(101);

    // Final session.json flush MUST contain the drained override's assigned room.
    const persisted = JSON.parse(fs.readFileSync(path.join(config.dataDir, 'session.json'), 'utf8')) as {
      bookings: Array<{ bookingId: string; room: number | null }>;
    };
    expect(persisted.bookings.find((b) => b.bookingId === 'DRAIN-1')?.room).toBe(101);
  });

  it('R-03: aborts reply on journal write failure, preserves clean hold on unknown cleaner_inside, revalidates on limiter release, and persists valid safety notice deadline', async () => {
    let posts = 0;
    let gateNext: (() => void) | undefined;
    let releaseNext: (() => void) | undefined;
    let nextPayload: unknown = { ok: true, hotel_time: '09:00' };

    const limiter: RateLimiterLike = {
      schedule: async <T>(dispatch: () => Promise<T>): Promise<T> => {
        if (gateNext) {
          const entered = gateNext;
          gateNext = undefined;
          await new Promise<void>((resolve) => {
            releaseNext = resolve;
            entered();
          });
        }
        return dispatch();
      },
      getStats: () => ({
        maxPerSec: 3.5,
        availableTokens: 3,
        queuedCount: 0,
        totalExecuted: 0,
        totalRetries: 0,
        last429At: null,
        lastError: null,
      }),
      recordError() {},
      recordRetry() {},
      penalize() {},
    };

    const hotel = new HotelApiClient({
      baseUrl: 'https://offline.invalid',
      apiKey: FAKE_HOTEL_KEY,
      limiter,
      onWarning() {},
      maxRetries: 0,
      fetchImpl: async (_url, init) => {
        if (init?.method === 'POST') posts += 1;
        return new Response(JSON.stringify(nextPayload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'azzurro-r03-sim-'));
    cleanupFns.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const config = makeTestConfig(tmpRoot, 'https://offline.invalid', { autoMoveOnSafetyMessage: true });

    nextPayload = {
      hotel_time: '09:00',
      rooms: [
        { room: 102, occupied_by: null, clean: true, cleaner_inside: false },
        { room: 103, occupied_by: null, clean: false },
      ],
    };
    const { rooms } = await hotel.getRooms();

    const state = new HotelStateStore();
    state.hydrateRooms(rooms, '09:00', 540);
    state.bookings.set('B-T', {
      bookingId: 'B-T',
      guest: 'Offline Guest',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'arrived',
      room: null,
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
    state.applyEvent({
      eventId: 2,
      type: 'message.received',
      occurredAt: '09:00',
      occurredAtMin: 540,
      data: { message_id: 'M-T', text: 'What time is breakfast?' },
    });

    let failSave = true;
    const basePm = new PersistenceManager({ dataDir: config.dataDir, runsDir: config.runsDir });
    const failingPm = Object.assign(Object.create(basePm), {
      saveSession: () => {
        if (failSave) throw new Error('synthetic disk write failure');
      },
      loadSession: () => null,
      appendLog: () => {},
    }) as PersistenceManager;

    const ai = createHybridAiService(new DeepSeekClient({ apiKey: '' }));
    const engine = new HotelEngine({
      config,
      client: hotel,
      state,
      persistence: failingPm,
      ai,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-r03-journal',
    });

    nextPayload = { ok: true, hotel_time: '09:00' };
    const failedJournalReply = await engine.handleManualAction({
      action: 'reply',
      messageId: 'M-T',
      text: 'Breakfast is at 07:00.',
      topics: ['question'],
      escalate: false,
    });
    expect(failedJournalReply.ok).toBe(false);
    expect(posts).toBe(0);

    // Unknown cleaner_inside (cleanerStateKnown=false) must NOT clear ambiguous clean hold.
    failSave = false;
    const internal = engine as unknown as {
      pendingAmbiguousOps: Map<string, { action: string; room?: number; recordedAtSeq: number; detail: string }>;
      reconcilePendingAmbiguousOps: () => void;
    };
    internal.pendingAmbiguousOps.set('clean:103', {
      action: 'clean',
      room: 103,
      recordedAtSeq: state.getStateSeq(),
      detail: 'mock hold',
    });
    internal.reconcilePendingAmbiguousOps();
    expect(internal.pendingAmbiguousOps.has('clean:103')).toBe(true);

    // Booking cancelled while waiting in rate limiter must abort BEFORE fetch.
    const queued = new Promise<void>((resolve) => {
      gateNext = resolve;
    });
    const queuedAssign = engine.handleManualAction({
      action: 'assign',
      bookingId: 'B-T',
      room: 102,
    });
    await queued;
    state.applyEvent({
      eventId: 3,
      type: 'booking.cancelled',
      occurredAt: '09:00',
      occurredAtMin: 540,
      data: { booking_id: 'B-T' },
    });
    const postsBeforeRelease = posts;
    releaseNext!();
    const cancelledRes = await queuedAssign;
    expect(posts - postsBeforeRelease).toBe(0);
    expect(cancelledRes.ok).toBe(false);
    expect(state.bookings.get('B-T')?.status).toBe('cancelled');

    // Synthetic safety-move notice must include matching deadlineHotelTime and pass PersistedSessionSchema.
    const safetyState = new HotelStateStore();
    safetyState.hydrateRooms(
      [
        {
          ...rooms[0]!,
          room: 201,
          floor: 2,
          occupiedBy: 'Offline Guest',
          assignedBookingId: 'B-S',
        },
      ],
      '09:00',
      540,
    );
    safetyState.bookings.set('B-S', {
      ...state.bookings.get('B-T')!,
      bookingId: 'B-S',
      status: 'staying',
      room: 201,
    });
    safetyState.applyEvent({
      eventId: 5,
      type: 'message.received',
      occurredAt: '09:00',
      occurredAtMin: 540,
      data: { message_id: 'M-S', booking_id: 'B-S', room: 201, text: 'The outlet is sparking!' },
    });
    let savedSnapshot: unknown = null;
    const capturePm = Object.assign(Object.create(basePm), {
      saveSession: (s: unknown) => {
        savedSnapshot = s;
      },
      loadSession: () => null,
      appendLog: () => {},
    }) as PersistenceManager;
    const safetyEngine = new HotelEngine({
      config,
      client: hotel,
      state: safetyState,
      persistence: capturePm,
      ai,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-r03-safety',
    });
    await (safetyEngine as unknown as { processMessageTask: (m: unknown) => Promise<void> }).processMessageTask(
      safetyState.messages.get('M-S'),
    );
    const parsedSafety = PersistedSessionSchema.safeParse(savedSnapshot);
    expect(parsedSafety.success).toBe(true);
    if (parsedSafety.success) {
      const safetyNotice = parsedSafety.data.notices.find((n) => n.noticeId === 'safety-move-M-S');
      expect(safetyNotice?.plan?.deadlineHotelTime).toBe('09:30');
      expect(safetyNotice?.plan?.deadlineMin).toBe(570);
    }
  });

  it('R-04: rejects stale repair reconciliation, clamps late-day safety deadline, preserves completed clean/repair on late ack, and redacts op key on stderr', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'azzurro-r04-sim1-'));
    cleanupFns.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const config = makeTestConfig(tmpRoot, 'https://offline.invalid', { autoMoveOnSafetyMessage: true });
    const pm = new PersistenceManager({
      dataDir: config.dataDir,
      runsDir: config.runsDir,
      secretsToRedact: [config.hotelApiKey, config.deepseekApiKey],
    });
    const ai = createHybridAiService(new DeepSeekClient({ apiKey: '' }));

    let gateClean: (() => void) | undefined;
    let releaseClean: (() => void) | undefined;
    let gateRepair: (() => void) | undefined;
    let releaseRepair: (() => void) | undefined;

    const hotel = new HotelApiClient({
      baseUrl: 'https://offline.invalid',
      apiKey: FAKE_HOTEL_KEY,
      maxRetries: 0,
      onWarning() {},
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/clean') && gateClean) {
          const entered = gateClean;
          gateClean = undefined;
          await new Promise<void>((resolve) => {
            releaseClean = resolve;
            entered();
          });
        }
        if (url.endsWith('/repair') && gateRepair) {
          const entered = gateRepair;
          gateRepair = undefined;
          await new Promise<void>((resolve) => {
            releaseRepair = resolve;
            entered();
          });
        }
        return new Response(JSON.stringify({ ok: true, hotel_time: '21:45' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    const state = new HotelStateStore();
    state.hydrateRooms(
      ROOM_NUMBERS.map((room) => ({
        room,
        floor: floorFromNumber(room),
        type: roomTypeFromNumber(room),
        occupiedBy: room === 201 ? 'Late Guest' : null,
        clean: room !== 103,
        cleanerInside: false,
        cleanerStateKnown: true,
        repairActive: false,
        repairPending: room === 104,
        repairUrgent: false,
        repairReportedAtMin: room === 104 ? 1200 : null,
        repairReason: room === 104 ? 'Loose handle' : null,
        dirtySinceMin: room === 103 ? 1200 : null,
        cleaningStartedAtMin: null,
        blockedByNotice: false,
        blockReason: null,
        assignedBookingId: room === 201 ? 'B-LATE' : null,
      })),
      '21:45',
      1305,
    );
    state.bookings.set('B-LATE', {
      bookingId: 'B-LATE',
      guest: 'Late Guest',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'staying',
      room: 201,
      comment: '',
      constraints: null,
      arrivalTime: '18:00',
      arrivalTimeMin: 1080,
      checkoutDue: '22:00',
      checkoutDueMin: 1320,
      arrivedAtMin: 1080,
      checkedOutAtMin: null,
      lastEventId: 1,
    });

    const engine = new HotelEngine({
      config,
      client: hotel,
      state,
      persistence: pm,
      ai,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-r04-1',
    });

    // B03: stale repair.finished #19 must NOT clear repair:104 hold recorded after #20; #21 must clear it.
    state.applyEvent({
      eventId: 20,
      type: 'repair.finished',
      occurredAt: '21:45',
      occurredAtMin: 1305,
      data: { room: 104 },
    });
    const internal = engine as unknown as {
      pendingAmbiguousOps: Map<string, { action: string; room?: number; bookingId?: string; recordedAtSeq: number; recordedAtEventId?: number; detail: string }>;
      recordPendingOpAndPersist: (k: string, op: { action: 'assign' | 'clean' | 'repair'; room?: number; bookingId?: string; recordedAtSeq: number; detail: string }) => void;
      admitPendingOpAndPersist: (k: string, roomNum?: number) => void;
      applyIncomingEvent: (ev: { eventId: number; type: string; occurredAt: string; occurredAtMin: number; data: Record<string, unknown> }) => { applied: boolean; roomsChanged: boolean };
      processMessageTask: (m: unknown) => Promise<void>;
    };
    internal.recordPendingOpAndPersist('repair:104', {
      action: 'repair',
      room: 104,
      recordedAtSeq: state.getStateSeq(),
      detail: 'repair hold',
    });
    internal.admitPendingOpAndPersist('repair:104', 104);
    internal.applyIncomingEvent({
      eventId: 19,
      type: 'repair.finished',
      occurredAt: '21:45',
      occurredAtMin: 1305,
      data: { room: 104 },
    });
    expect(internal.pendingAmbiguousOps.has('repair:104')).toBe(true);
    internal.applyIncomingEvent({
      eventId: 21,
      type: 'repair.finished',
      occurredAt: '21:45',
      occurredAtMin: 1305,
      data: { room: 104 },
    });
    expect(internal.pendingAmbiguousOps.has('repair:104')).toBe(false);

    // B06: delayed clean ack after cleaning.finished must NOT resurrect cleanerInside / activeCleanRooms.
    const cleanStarted = new Promise<void>((resolve) => {
      gateClean = resolve;
    });
    const manualCleanPromise = engine.handleManualAction({ action: 'clean', room: 103 });
    await cleanStarted;
    state.applyEvent({
      eventId: 25,
      type: 'cleaning.finished',
      occurredAt: '21:45',
      occurredAtMin: 1305,
      data: { room: 103 },
    });
    releaseClean!();
    await manualCleanPromise;
    expect(state.rooms.get(103)?.cleanerInside).toBe(false);
    expect(state.activeCleanRooms.has(103)).toBe(false);

    // B06: delayed repair ack after repair.finished must NOT resurrect repairActive / activeRepairRoom.
    const repairStarted = new Promise<void>((resolve) => {
      gateRepair = resolve;
    });
    const manualRepairPromise = engine.handleManualAction({ action: 'repair', room: 104 });
    await repairStarted;
    state.applyEvent({
      eventId: 26,
      type: 'repair.finished',
      occurredAt: '21:45',
      occurredAtMin: 1305,
      data: { room: 104 },
    });
    releaseRepair!();
    await manualRepairPromise;
    expect(state.rooms.get(104)?.repairActive).toBe(false);
    expect(state.activeRepairRoom).toBeNull();

    // B04: late-day (21:45) unresolved safety move clamps deadline to 22:00 (1320) and reloads cleanly with unrelated hold intact.
    for (const room of state.rooms.values()) {
      if (room.room !== 201 && room.room !== 103) {
        room.occupiedBy = `Occ-${room.room}`;
      }
    }
    state.rooms.get(103)!.clean = false;
    state.rooms.get(103)!.occupiedBy = null;
    internal.recordPendingOpAndPersist('clean:103', {
      action: 'clean',
      room: 103,
      recordedAtSeq: state.getStateSeq(),
      detail: 'unrelated hold',
    });
    state.applyEvent({
      eventId: 27,
      type: 'message.received',
      occurredAt: '21:45',
      occurredAtMin: 1305,
      data: { message_id: 'M-LATE', booking_id: 'B-LATE', room: 201, text: 'The outlet is sparking!' },
    });
    await internal.processMessageTask(state.messages.get('M-LATE'));
    const reloaded = pm.loadSession();
    expect(reloaded).not.toBeNull();
    const lateNotice = reloaded?.notices.find((n) => n.noticeId === 'safety-move-M-LATE');
    expect(lateNotice?.plan?.deadlineHotelTime).toBe('22:00');
    expect(lateNotice?.plan?.deadlineMin).toBe(1320);
    expect(reloaded?.pendingAmbiguousOps?.['clean:103']).toBeDefined();

    // M06: failing saveSession with a secret-matching bookingId must redact the key from stderr and thrown error.
    const failingPm = Object.assign(Object.create(pm), {
      saveSession: () => {
        throw new Error('disk full');
      },
      loadSession: () => null,
      appendLog: () => {},
    }) as PersistenceManager;
    const redactEngine = new HotelEngine({
      config,
      client: hotel,
      state,
      persistence: failingPm,
      ai,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-r04-redact',
    });
    const stderrChunks: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      expect(() =>
        (redactEngine as unknown as {
          recordPendingOpAndPersist: (k: string, op: { action: 'assign'; room: number; bookingId: string; recordedAtSeq: number; detail: string }) => void;
        }).recordPendingOpAndPersist(`assign:${FAKE_HOTEL_KEY}`, {
          action: 'assign',
          room: 103,
          bookingId: FAKE_HOTEL_KEY,
          recordedAtSeq: state.getStateSeq(),
          detail: 'secret key test',
        }),
      ).toThrow(/\[REDACTED\]/);
      expect(stderrChunks.join('')).not.toContain(FAKE_HOTEL_KEY);
    } finally {
      process.stderr.write = origWrite;
    }
  });

  it('R-04: locks explicit notice destinations, gates writes on fresh rooms, binds delayed triage to captured room, and stops cleanly during startup', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'azzurro-r04-sim2-'));
    cleanupFns.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const config = makeTestConfig(tmpRoot, 'https://offline.invalid');
    const pm = new PersistenceManager({ dataDir: config.dataDir, runsDir: config.runsDir });
    const ai = createHybridAiService(new DeepSeekClient({ apiKey: '' }));

    const assignTargets: number[] = [];
    let failGetRooms = false;
    let eventPolls = 0;
    let gateStatus: (() => void) | undefined;
    let releaseStatus: (() => void) | undefined;

    const makeAllRooms = (dirty202: boolean) =>
      ROOM_NUMBERS.map((room) => ({
        room,
        floor: floorFromNumber(room),
        type: roomTypeFromNumber(room),
        occupiedBy: room === 301 ? 'Move Guest' : null,
        clean: !(dirty202 && room === 202),
        cleanerInside: false,
        cleanerStateKnown: true,
        repairActive: false,
        repairPending: false,
        repairUrgent: false,
        repairReportedAtMin: null,
        repairReason: null,
        dirtySinceMin: dirty202 && room === 202 ? 600 : null,
        cleaningStartedAtMin: null,
        blockedByNotice: false,
        blockReason: null,
        assignedBookingId: room === 301 ? 'B-MOVE' : null,
      }));

    const hotel = new HotelApiClient({
      baseUrl: 'https://offline.invalid',
      apiKey: FAKE_HOTEL_KEY,
      maxRetries: 0,
      onWarning() {},
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.endsWith('/status')) {
          if (gateStatus) {
            const entered = gateStatus;
            gateStatus = undefined;
            await new Promise<void>((resolve) => {
              releaseStatus = resolve;
              entered();
            });
          }
          return new Response(JSON.stringify({ hotel_time: '10:00', finished: false }), { status: 200 });
        }
        if (url.endsWith('/rooms')) {
          if (failGetRooms) {
            return new Response(JSON.stringify({ error: 'rooms down' }), { status: 500 });
          }
          return new Response(
            JSON.stringify({
              hotel_time: '10:00',
              rooms: makeAllRooms(false).map((r) => ({
                room: r.room,
                occupied_by: r.occupiedBy,
                clean: r.clean,
                cleaner_inside: false,
              })),
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/bookings')) {
          return new Response(JSON.stringify({ hotel_time: '10:00', bookings: [] }), { status: 200 });
        }
        if (url.includes('/events')) {
          eventPolls += 1;
          return new Response(JSON.stringify({ hotel_time: '10:00', events: [], next: 0, has_more: false }), { status: 200 });
        }
        if (url.endsWith('/assign') && init?.method === 'POST') {
          const parsed = JSON.parse(String(init.body)) as { room: number };
          assignTargets.push(parsed.room);
          return new Response(JSON.stringify({ ok: true, hotel_time: '10:00' }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, hotel_time: '10:00' }), { status: 200 });
      },
    });

    // M02: explicit target room 202 turns dirty before execution -> must NOT substitute 201.
    const m02State = new HotelStateStore();
    m02State.hydrateRooms(makeAllRooms(true), '10:00', 600);
    m02State.bookings.set('B-MOVE', {
      bookingId: 'B-MOVE',
      guest: 'Move Guest',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'staying',
      room: 301,
      comment: '',
      constraints: null,
      arrivalTime: '08:00',
      arrivalTimeMin: 480,
      checkoutDue: '22:00',
      checkoutDueMin: 1320,
      arrivedAtMin: 480,
      checkedOutAtMin: null,
      lastEventId: 1,
    });
    m02State.notices.push({
      noticeId: 'N-EXP',
      eventId: 2,
      text: 'Move B-MOVE to 202',
      receivedAt: '10:00',
      receivedAtMin: 600,
      plan: {
        summary: 'Explicit move to 202',
        deadlineHotelTime: '12:00',
        deadlineMin: 720,
        blockFloors: [],
        blockRooms: [301],
        evacuateFloors: [],
        evacuateRooms: [301],
        priorityCleanRooms: [202],
        priorityRepairRooms: [],
        maxCleanersOverride: null,
        maxRepairsOverride: null,
        holdRooms: [],
        customMoves: [{ bookingId: 'B-MOVE', targetRoom: 202, requiredFloor: 2, explicitTarget: true, reason: 'explicit' }],
        confidence: 1,
        reasoning: 'explicit',
        requiresApproval: false,
        source: 'deterministic',
      },
      status: 'awaiting_approval',
      scheduledExecuteAtMs: null,
      executedAtMin: null,
      executionLog: [],
      completedCustomMoveIds: [],
    });
    const m02Engine = new HotelEngine({
      config,
      client: hotel,
      state: m02State,
      persistence: pm,
      ai,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-r04-m02',
    });
    await m02Engine.handleManualAction({ action: 'approve_notice', noticeId: 'N-EXP' });
    expect(assignTargets).toEqual([]);
    expect(m02State.notices.find((n) => n.noticeId === 'N-EXP')?.status).toBe('executing');

    // M03: failed getRooms blocks manual/auto room writes with ROOM_SNAPSHOT_STALE until refreshed.
    failGetRooms = true;
    await (m02Engine as unknown as { refreshRoomsSafe: () => Promise<boolean> }).refreshRoomsSafe();
    const staleRes = await m02Engine.handleManualAction({ action: 'clean', room: 202 });
    expect(staleRes.ok).toBe(false);
    expect(staleRes.details?.code).toBe('ROOM_SNAPSHOT_STALE');
    failGetRooms = false;
    await (m02Engine as unknown as { refreshRoomsSafe: () => Promise<boolean> }).refreshRoomsSafe();

    // M04: roomless AC report captured in 201 stays bound to 201 after guest moves to 202 mid-triage.
    const m04State = new HotelStateStore();
    m04State.hydrateRooms(makeAllRooms(false), '10:00', 600);
    m04State.rooms.get(301)!.occupiedBy = null;
    m04State.rooms.get(201)!.occupiedBy = 'AC Guest';
    m04State.bookings.set('B-AC', {
      bookingId: 'B-AC',
      guest: 'AC Guest',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'staying',
      room: 201,
      comment: '',
      constraints: null,
      arrivalTime: '08:00',
      arrivalTimeMin: 480,
      checkoutDue: '22:00',
      checkoutDueMin: 1320,
      arrivedAtMin: 480,
      checkedOutAtMin: null,
      lastEventId: 1,
    });
    m04State.applyEvent({
      eventId: 5,
      type: 'message.received',
      occurredAt: '10:00',
      occurredAtMin: 600,
      data: { message_id: 'M-AC', booking_id: 'B-AC', text: 'The AC is broken' },
    });
    const slowAi: IAiService = {
      ...ai,
      triageMessage: async (msg, booking, room, hotelTime) => {
        m04State.markAssigned('B-AC', 202);
        return ai.triageMessage(msg, booking, room, hotelTime);
      },
    };
    const m04Engine = new HotelEngine({
      config,
      client: hotel,
      state: m04State,
      persistence: pm,
      ai: slowAi,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-r04-m04',
    });
    await (m04Engine as unknown as { processMessageTask: (m: unknown) => Promise<void> }).processMessageTask(
      m04State.messages.get('M-AC'),
    );
    expect(m04State.repairQueue.some((t) => t.room === 201)).toBe(true);
    expect(m04State.repairQueue.some((t) => t.room === 202)).toBe(false);

    // M05: stop() during deferred startup getStatus leaves isRunning() === false with 0 event polls.
    eventPolls = 0;
    const statusEntered = new Promise<void>((resolve) => {
      gateStatus = resolve;
    });
    const m05Engine = new HotelEngine({
      config,
      client: hotel,
      state: new HotelStateStore(),
      persistence: pm,
      ai,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-r04-m05',
    });
    const startP = m05Engine.start();
    await statusEntered;
    const stopP = m05Engine.stop();
    releaseStatus!();
    await Promise.all([startP, stopP]);
    expect(m05Engine.isRunning()).toBe(false);
    expect(eventPolls).toBe(0);
  });

  it('R-05: protects queued repair holds, preserves legacy watermarkless holds, locks explicit blocked/floor-mismatched targets, tracks per-room freshness, isolates roomless triage, and blocks post-stop ticks', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'azzurro-r05-sim-'));
    cleanupFns.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const config = makeTestConfig(tmpRoot, 'https://offline.invalid');
    const pm = new PersistenceManager({ dataDir: config.dataDir, runsDir: config.runsDir });
    const ai = createHybridAiService(new DeepSeekClient({ apiKey: '' }));

    const makeAllRooms = () =>
      ROOM_NUMBERS.map((room) => ({
        room,
        floor: floorFromNumber(room),
        type: roomTypeFromNumber(room),
        occupiedBy: room === 301 ? 'Move Guest' : null,
        clean: true,
        cleanerInside: false,
        cleanerStateKnown: true,
        repairActive: false,
        repairPending: false,
        repairUrgent: false,
        repairReportedAtMin: null,
        repairReason: null,
        dirtySinceMin: null,
        cleaningStartedAtMin: null,
        blockedByNotice: false,
        blockReason: null,
        assignedBookingId: room === 301 ? 'B-EXP' : null,
      }));

    // B03(1): queued manual repair hold survives an earlier repair.finished before beforeSend,
    // then persists updated send watermark and survives an ambiguous HTTP 500 response.
    let repairQueuedEntered: (() => void) | undefined;
    let releaseRepairBeforeSend: (() => void) | undefined;
    let repairMode: 'deferred_500' | 'ok' = 'deferred_500';
    let roomsMode: 'full' | 'fail' | 'partial_101' = 'full';
    let gateStatus: (() => void) | undefined;
    let releaseStatus: (() => void) | undefined;
    let eventPolls = 0;
    const assignTargets: number[] = [];

    const hotelB03 = new HotelApiClient({
      baseUrl: 'https://offline.invalid',
      apiKey: FAKE_HOTEL_KEY,
      maxRetries: 0,
      onWarning() {},
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.endsWith('/status')) {
          if (gateStatus) {
            const entered = gateStatus;
            gateStatus = undefined;
            await new Promise<void>((resolve) => {
              releaseStatus = resolve;
              entered();
            });
          }
          return new Response(JSON.stringify({ hotel_time: '10:00', finished: false }), { status: 200 });
        }
        if (url.endsWith('/rooms')) {
          if (roomsMode === 'fail') {
            return new Response(JSON.stringify({ error: 'rooms down' }), { status: 500 });
          }
          const rows =
            roomsMode === 'partial_101'
              ? [{ room: 101, occupied_by: null, clean: false, cleaner_inside: false }]
              : makeAllRooms().map((r) => ({
                  room: r.room,
                  occupied_by: r.occupiedBy,
                  clean: r.room !== 202 && r.room !== 101,
                  cleaner_inside: false,
                }));
          return new Response(JSON.stringify({ hotel_time: '10:00', rooms: rows }), { status: 200 });
        }
        if (url.endsWith('/bookings')) {
          return new Response(JSON.stringify({ hotel_time: '10:00', bookings: [] }), { status: 200 });
        }
        if (url.includes('/events')) {
          eventPolls += 1;
          return new Response(JSON.stringify({ hotel_time: '10:00', events: [], next: 0, has_more: false }), {
            status: 200,
          });
        }
        if (url.endsWith('/repair') && init?.method === 'POST') {
          if (repairMode === 'deferred_500') {
            return new Response(JSON.stringify({ error: 'post-commit fault' }), { status: 500 });
          }
          return new Response(JSON.stringify({ ok: true, hotel_time: '10:00' }), { status: 200 });
        }
        if (url.endsWith('/clean') && init?.method === 'POST') {
          return new Response(JSON.stringify({ ok: true, hotel_time: '10:00' }), { status: 200 });
        }
        if (url.endsWith('/assign') && init?.method === 'POST') {
          const parsed = JSON.parse(String(init.body)) as { room: number };
          assignTargets.push(parsed.room);
          return new Response(JSON.stringify({ ok: true, hotel_time: '10:00' }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, hotel_time: '10:00' }), { status: 200 });
      },
    });

    const b03Client: HotelApiClient = Object.create(hotelB03) as HotelApiClient;
    b03Client.repair = async (req, _priority, beforeSend) => {
      if (repairMode === 'deferred_500' && repairQueuedEntered) {
        const entered = repairQueuedEntered;
        repairQueuedEntered = undefined;
        await new Promise<void>((resolve) => {
          releaseRepairBeforeSend = resolve;
          entered();
        });
      }
      return hotelB03.repair(req, 0, beforeSend);
    };

    const b03State = new HotelStateStore();
    b03State.hydrateRooms(makeAllRooms(), '10:00', 600);
    b03State.lastEventId = 10;
    b03State.enqueueRepair({
      room: 104,
      priority: 100,
      slaDeadlineMin: 720,
      urgent: false,
      reason: 'Leaky tap',
      occupied: false,
    });
    const b03Engine = new HotelEngine({
      config,
      client: b03Client,
      state: b03State,
      persistence: pm,
      ai,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-r05-b03',
    });
    const queuedPromise = new Promise<void>((resolve) => {
      repairQueuedEntered = resolve;
    });
    const repairActionPromise = b03Engine.handleManualAction({ action: 'repair', room: 104 });
    await queuedPromise;
    // Apply an unrelated earlier repair.finished event while the POST is queued before beforeSend.
    (
      b03Engine as unknown as { applyIncomingEvent: (ev: unknown) => unknown }
    ).applyIncomingEvent({
      eventId: 12,
      type: 'repair.finished',
      occurredAt: '10:00',
      occurredAtMin: 600,
      data: { room: 104 },
    });
    releaseRepairBeforeSend!();
    const repairRes = await repairActionPromise;
    expect(repairRes.ok).toBe(false);
    expect(repairRes.details?.code).toBe('AMBIGUOUS_OUTCOME');
    const savedB03 = pm.loadSession();
    expect(savedB03?.pendingAmbiguousOps?.['repair:104']).toBeDefined();
    expect((savedB03?.pendingAmbiguousOps?.['repair:104']?.recordedAtEventId ?? 0) >= 12).toBe(true);

    // B03(2): legacy repair hold without recordedAtEventId stays conservative on repair.finished.
    const legacyState = new HotelStateStore();
    legacyState.hydrateRooms(makeAllRooms(), '10:00', 600);
    legacyState.lastEventId = 20;
    const legacySession = legacyState.toPersistedSession('sim-r05-legacy');
    legacySession.pendingAmbiguousOps = {
      'repair:104': {
        action: 'repair',
        room: 104,
        recordedAtSeq: 1,
        detail: 'legacy hold without watermark',
      },
    };
    const legacyEngine = new HotelEngine({
      config,
      client: hotelB03,
      state: legacyState,
      persistence: pm,
      ai,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-r05-legacy',
    });
    (
      legacyEngine as unknown as { restoreEngineR02StateFromSession: (s: PersistedSession) => void }
    ).restoreEngineR02StateFromSession(legacySession);
    (
      legacyEngine as unknown as { applyIncomingEvent: (ev: unknown) => unknown }
    ).applyIncomingEvent({
      eventId: 19,
      type: 'repair.finished',
      occurredAt: '10:00',
      occurredAtMin: 600,
      data: { room: 104 },
    });
    (
      legacyEngine as unknown as { applyIncomingEvent: (ev: unknown) => unknown }
    ).applyIncomingEvent({
      eventId: 21,
      type: 'repair.finished',
      occurredAt: '10:05',
      occurredAtMin: 605,
      data: { room: 104 },
    });
    expect(
      (legacyEngine as unknown as { pendingAmbiguousOps: Map<string, unknown> }).pendingAmbiguousOps.has(
        'repair:104',
      ),
    ).toBe(true);
    expect((await legacyEngine.handleManualAction({ action: 'resolve_ambiguous', key: 'repair:104' })).ok).toBe(
      true,
    );

    // M02(1): explicit move to blocked room 202 never substitutes 302 and remains executing.
    const m02BlockedState = new HotelStateStore();
    m02BlockedState.hydrateRooms(makeAllRooms(), '10:00', 600);
    m02BlockedState.bookings.set('B-EXP', {
      bookingId: 'B-EXP',
      guest: 'Move Guest',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'staying',
      room: 301,
      comment: '',
      constraints: null,
      arrivalTime: '08:00',
      arrivalTimeMin: 480,
      checkoutDue: '22:00',
      checkoutDueMin: 1320,
      arrivedAtMin: 480,
      checkedOutAtMin: null,
      lastEventId: 1,
    });
    const blockedPlan = await ai.planNotice(
      'Block room 202. Water leak in room 301. Relocate Move Guest from room 301 to room 202 by 14:30.',
      {
        hotelTime: '10:00',
        rooms: [...m02BlockedState.rooms.values()],
        bookings: [...m02BlockedState.bookings.values()],
        activeCleanRooms: [],
        activeRepairRoom: null,
        effectiveMaxCleaners: 2,
        effectiveMaxRepairs: 1,
      },
    );
    m02BlockedState.notices.push({
      noticeId: 'N-BLK',
      eventId: 2,
      text: 'Block 202 and move B-EXP to 202',
      receivedAt: '10:00',
      receivedAtMin: 600,
      plan: blockedPlan,
      status: 'awaiting_approval',
      scheduledExecuteAtMs: null,
      executedAtMin: null,
      executionLog: [],
      completedCustomMoveIds: [],
    });
    const m02Engine = new HotelEngine({
      config,
      client: hotelB03,
      state: m02BlockedState,
      persistence: pm,
      ai,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-r05-m02-blk',
    });
    await m02Engine.handleManualAction({ action: 'approve_notice', noticeId: 'N-BLK' });
    expect(assignTargets).toEqual([]);
    expect(m02BlockedState.notices.find((n) => n.noticeId === 'N-BLK')?.status).toBe('executing');

    // M02(2): explicit target 202 flagged with stepFree=true after planning never substitutes 101.
    const m02FloorState = new HotelStateStore();
    m02FloorState.hydrateRooms(makeAllRooms(), '10:00', 600);
    m02FloorState.bookings.set('B-EXP', {
      bookingId: 'B-EXP',
      guest: 'Move Guest',
      roomType: 'single',
      stepFree: true,
      children: 0,
      nights: 1,
      status: 'staying',
      room: 301,
      comment: '',
      constraints: null,
      arrivalTime: '08:00',
      arrivalTimeMin: 480,
      checkoutDue: '22:00',
      checkoutDueMin: 1320,
      arrivedAtMin: 480,
      checkedOutAtMin: null,
      lastEventId: 1,
    });
    m02FloorState.notices.push({
      noticeId: 'N-FLR',
      eventId: 3,
      text: 'Move B-EXP to 202',
      receivedAt: '10:00',
      receivedAtMin: 600,
      plan: {
        summary: 'Explicit move to 202',
        deadlineHotelTime: '14:30',
        deadlineMin: 870,
        blockFloors: [],
        blockRooms: [301],
        evacuateFloors: [],
        evacuateRooms: [301],
        priorityCleanRooms: [],
        priorityRepairRooms: [],
        maxCleanersOverride: null,
        maxRepairsOverride: null,
        holdRooms: [],
        customMoves: [
          {
            bookingId: 'B-EXP',
            targetRoom: 202,
            requiredFloor: 2,
            explicitTarget: true,
            reason: 'Explicit destination 202',
          },
        ],
        confidence: 1,
        reasoning: 'explicit',
        requiresApproval: false,
        source: 'deterministic',
      },
      status: 'awaiting_approval',
      scheduledExecuteAtMs: null,
      executedAtMin: null,
      executionLog: [],
      completedCustomMoveIds: [],
    });
    const m02FloorEngine = new HotelEngine({
      config,
      client: hotelB03,
      state: m02FloorState,
      persistence: pm,
      ai,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-r05-m02-flr',
    });
    await m02FloorEngine.handleManualAction({ action: 'approve_notice', noticeId: 'N-FLR' });
    expect(assignTargets).toEqual([]);
    expect(m02FloorState.notices.find((n) => n.noticeId === 'N-FLR')?.status).toBe('executing');

    // M03: partial room snapshot containing only room 101 keeps omitted room 202 stale.
    const m03State = new HotelStateStore();
    m03State.hydrateRooms(makeAllRooms(), '10:00', 600);
    m03State.rooms.get(101)!.clean = false;
    m03State.rooms.get(202)!.clean = false;
    const m03Engine = new HotelEngine({
      config,
      client: hotelB03,
      state: m03State,
      persistence: pm,
      ai,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-r05-m03',
    });
    roomsMode = 'fail';
    expect(
      await (m03Engine as unknown as { refreshRoomsSafe: () => Promise<boolean> }).refreshRoomsSafe(),
    ).toBe(false);
    roomsMode = 'partial_101';
    expect(
      await (m03Engine as unknown as { refreshRoomsSafe: () => Promise<boolean> }).refreshRoomsSafe(),
    ).toBe(false);
    const omitted202 = await m03Engine.handleManualAction({ action: 'clean', room: 202 });
    expect(omitted202.ok).toBe(false);
    expect(omitted202.details?.code).toBe('ROOM_SNAPSHOT_STALE');
    const fresh101 = await m03Engine.handleManualAction({ action: 'clean', room: 101 });
    expect(fresh101.ok).toBe(true);
    roomsMode = 'full';
    expect(
      await (m03Engine as unknown as { refreshRoomsSafe: () => Promise<boolean> }).refreshRoomsSafe(),
    ).toBe(true);
    const refreshed202 = await m03Engine.handleManualAction({ action: 'clean', room: 202 });
    expect(refreshed202.ok).toBe(true);

    // M04: roomless AC and roomless safety messages never mutate a room assigned mid-triage.
    assignTargets.length = 0;
    const m04State = new HotelStateStore();
    m04State.hydrateRooms(makeAllRooms(), '10:00', 600);
    m04State.rooms.get(301)!.occupiedBy = null;
    m04State.bookings.set('B-RL', {
      bookingId: 'B-RL',
      guest: 'Roomless Guest',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'arrived',
      room: null,
      comment: '',
      constraints: null,
      arrivalTime: '10:00',
      arrivalTimeMin: 600,
      checkoutDue: '22:00',
      checkoutDueMin: 1320,
      arrivedAtMin: 600,
      checkedOutAtMin: null,
      lastEventId: 1,
    });
    m04State.bookings.set('B-RL-SAFE', {
      bookingId: 'B-RL-SAFE',
      guest: 'Roomless Safety Guest',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'arrived',
      room: null,
      comment: '',
      constraints: null,
      arrivalTime: '10:00',
      arrivalTimeMin: 600,
      checkoutDue: '22:00',
      checkoutDueMin: 1320,
      arrivedAtMin: 600,
      checkedOutAtMin: null,
      lastEventId: 1,
    });
    m04State.applyEvent({
      eventId: 2,
      type: 'message.received',
      occurredAt: '10:00',
      occurredAtMin: 600,
      data: { message_id: 'M-RL-AC', booking_id: 'B-RL', text: 'The AC is broken.' },
    });
    m04State.applyEvent({
      eventId: 3,
      type: 'message.received',
      occurredAt: '10:00',
      occurredAtMin: 600,
      data: { message_id: 'M-RL-SAFE', booking_id: 'B-RL-SAFE', text: 'The outlet is sparking!' },
    });
    const assignMidTriageAi: IAiService = {
      ...ai,
      triageMessage: async (msg, booking, room, hotelTime) => {
        if (msg.messageId === 'M-RL-AC') {
          m04State.markAssigned('B-RL', 201);
        } else if (msg.messageId === 'M-RL-SAFE') {
          m04State.markAssigned('B-RL-SAFE', 203);
        }
        return ai.triageMessage(msg, booking, room, hotelTime);
      },
    };
    const m04Engine = new HotelEngine({
      config,
      client: hotelB03,
      state: m04State,
      persistence: pm,
      ai: assignMidTriageAi,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-r05-m04',
    });
    await (m04Engine as unknown as { processMessageTask: (m: unknown) => Promise<void> }).processMessageTask(
      m04State.messages.get('M-RL-AC'),
    );
    await (m04Engine as unknown as { processMessageTask: (m: unknown) => Promise<void> }).processMessageTask(
      m04State.messages.get('M-RL-SAFE'),
    );
    expect(m04State.repairQueue).toEqual([]);
    expect(assignTargets).toEqual([]);

    // M05: tick() awaiting shared hydration exits cleanly without polling once stop() begins.
    repairMode = 'ok';
    roomsMode = 'full';
    eventPolls = 0;
    const statusEntered = new Promise<void>((resolve) => {
      gateStatus = resolve;
    });
    const m05Engine = new HotelEngine({
      config,
      client: hotelB03,
      state: new HotelStateStore(),
      persistence: pm,
      ai,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-r05-m05',
    });
    const startP = m05Engine.start();
    await statusEntered;
    const tickP = m05Engine.tick();
    const stopP = m05Engine.stop();
    releaseStatus!();
    await Promise.all([startP, tickP, stopP]);
    expect(m05Engine.isRunning()).toBe(false);
    expect(eventPolls).toBe(0);
  });

  it('R-06: retains legacy/un-admitted repair holds across resume, blocks conflicting notice destinations, enforces merge-time freshness & inter-phase auto gating, and binds receiptRoom across delayed first triage and retries', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'azzurro-r06-sim-'));
    cleanupFns.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const config = makeTestConfig(tmpRoot, 'https://offline.invalid');
    const pm = new PersistenceManager({ dataDir: config.dataDir, runsDir: config.runsDir });
    const ai = createHybridAiService(new DeepSeekClient({ apiKey: '' }));

    const makeRooms = (opts?: { activeRepair104?: boolean; dirty101?: boolean; dirty202?: boolean; occ202?: string | null }) =>
      ROOM_NUMBERS.map((room) => ({
        room,
        floor: floorFromNumber(room),
        type: roomTypeFromNumber(room),
        occupiedBy: room === 301 ? 'Alice' : room === 202 ? (opts?.occ202 ?? null) : null,
        clean: !(opts?.dirty101 && room === 101) && !(opts?.dirty202 && room === 202),
        cleanerInside: false,
        cleanerStateKnown: true,
        repairActive: Boolean(opts?.activeRepair104 && room === 104),
        repairPending: false,
        repairUrgent: false,
        repairReportedAtMin: null,
        repairReason: null,
        dirtySinceMin: (opts?.dirty101 && room === 101) || (opts?.dirty202 && room === 202) ? 720 : null,
        cleaningStartedAtMin: null,
        blockedByNotice: false,
        blockReason: null,
        assignedBookingId: room === 301 ? 'B-1' : null,
      }));

    // B03(1): Resume with legacy repair:104 hold + persisted repairActive=true must NOT auto-clear hold.
    const legacyActiveState = new HotelStateStore();
    legacyActiveState.hydrateRooms(makeRooms({ activeRepair104: true }), '12:00', 720);
    legacyActiveState.lastEventId = 10;
    const legacyActiveSession = legacyActiveState.toPersistedSession('sim-r06-b03-legacy');
    legacyActiveSession.pendingAmbiguousOps = {
      'repair:104': {
        action: 'repair',
        room: 104,
        recordedAtSeq: 1,
        detail: 'legacy hold with active local flag',
      },
    };
    const fastClient = new HotelApiClient({
      baseUrl: 'https://offline.invalid',
      apiKey: FAKE_HOTEL_KEY,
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
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/rooms')) {
          return new Response(
            JSON.stringify({
              hotel_time: '12:00',
              rooms: makeRooms().map((r) => ({
                room: r.room,
                occupied_by: r.occupiedBy,
                clean: r.clean,
                cleaner_inside: false,
              })),
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true, hotel_time: '12:00', bookings: [], events: [], next: 10, has_more: false, finished: false }), {
          status: 200,
        });
      },
    });
    const b03Engine = new HotelEngine({
      config,
      client: fastClient,
      state: legacyActiveState,
      persistence: pm,
      ai,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-r06-b03-legacy',
    });
    pm.saveSession(legacyActiveSession);
    await (b03Engine as unknown as { hydrate: () => Promise<void> }).hydrate();
    expect(
      (b03Engine as unknown as { pendingAmbiguousOps: Map<string, unknown> }).pendingAmbiguousOps.has(
        'repair:104',
      ),
    ).toBe(true);

    // B03(2): Queued hold saved with admitted=false at event 10 must NOT clear on completion event 12.
    const unAdmittedSession = legacyActiveState.toPersistedSession('sim-r06-b03-unadmitted');
    unAdmittedSession.lastEventId = 10;
    unAdmittedSession.pendingAmbiguousOps = {
      'repair:104': {
        action: 'repair',
        room: 104,
        recordedAtSeq: 1,
        recordedAtEventId: 10,
        admitted: false,
        detail: 'queued before admission',
      },
    };
    const b03UnadmittedEngine = new HotelEngine({
      config,
      client: fastClient,
      state: new HotelStateStore(),
      persistence: pm,
      ai,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-r06-b03-unadmitted',
    });
    (
      b03UnadmittedEngine as unknown as { restoreEngineR02StateFromSession: (s: PersistedSession) => void }
    ).restoreEngineR02StateFromSession(unAdmittedSession);
    (
      b03UnadmittedEngine as unknown as { applyIncomingEvent: (ev: unknown) => unknown }
    ).applyIncomingEvent({
      eventId: 12,
      type: 'repair.finished',
      occurredAt: '12:02',
      occurredAtMin: 722,
      data: { room: 104 },
    });
    expect(
      (b03UnadmittedEngine as unknown as { pendingAmbiguousOps: Map<string, unknown> }).pendingAmbiguousOps.has(
        'repair:104',
      ),
    ).toBe(true);

    // M02: conflicting explicit destinations (202 & 203) send zero assigns and stay executing.
    const assignTargets: number[] = [];
    const cleanTargets: number[] = [];
    let roomsMode: 'full_1200_occ202' | 'fail' | 'partial_101' = 'fail';
    let gateRooms: (() => void) | undefined;
    let releaseRooms: (() => void) | undefined;
    let replyStatus = 200;
    let replyBody: Record<string, unknown> = { ok: true, hotel_time: '12:00' };

    const simClient = new HotelApiClient({
      baseUrl: 'https://offline.invalid',
      apiKey: FAKE_HOTEL_KEY,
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
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.endsWith('/rooms')) {
          if (gateRooms) {
            const entered = gateRooms;
            gateRooms = undefined;
            await new Promise<void>((resolve) => {
              releaseRooms = resolve;
              entered();
            });
          }
          if (roomsMode === 'fail') {
            return new Response(JSON.stringify({ error: 'rooms down' }), { status: 500 });
          }
          const rows =
            roomsMode === 'partial_101'
              ? [{ room: 101, occupied_by: null, clean: false, cleaner_inside: false }]
              : makeRooms({ dirty101: true, dirty202: true, occ202: 'Late Occ' }).map((r) => ({
                  room: r.room,
                  occupied_by: r.occupiedBy,
                  clean: r.clean,
                  cleaner_inside: false,
                }));
          return new Response(
            JSON.stringify({ hotel_time: roomsMode === 'partial_101' ? '12:05' : '12:00', rooms: rows }),
            { status: 200 },
          );
        }
        if (url.endsWith('/assign') && init?.method === 'POST') {
          const parsed = JSON.parse(String(init.body)) as { room: number };
          assignTargets.push(parsed.room);
          if (roomsMode === 'partial_101') {
            return new Response(JSON.stringify({ error: 'ambiguous' }), { status: 500 });
          }
          return new Response(JSON.stringify({ ok: true, hotel_time: '12:00' }), { status: 200 });
        }
        if (url.endsWith('/clean') && init?.method === 'POST') {
          const parsed = JSON.parse(String(init.body)) as { room: number };
          cleanTargets.push(parsed.room);
          return new Response(JSON.stringify({ ok: true, hotel_time: '12:00' }), { status: 200 });
        }
        if (url.endsWith('/reply') && init?.method === 'POST') {
          return new Response(JSON.stringify(replyBody), { status: replyStatus });
        }
        return new Response(JSON.stringify({ ok: true, hotel_time: '12:05', finished: false, events: [], next: 10, has_more: false, bookings: [] }), {
          status: 200,
        });
      },
    });

    const m02State = new HotelStateStore();
    m02State.hydrateRooms(makeRooms(), '12:00', 720);
    m02State.bookings.set('B-1', {
      bookingId: 'B-1',
      guest: 'Alice',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'staying',
      room: 301,
      comment: '',
      constraints: null,
      arrivalTime: '08:00',
      arrivalTimeMin: 480,
      checkoutDue: '22:00',
      checkoutDueMin: 1320,
      arrivedAtMin: 480,
      checkedOutAtMin: null,
      lastEventId: 1,
    });
    const conflictPlan = await ai.planNotice(
      'Evacuate floor 3 by 14:30. Relocate Alice from room 301 to room 202. Relocate Alice from room 301 to room 203.',
      {
        hotelTime: '12:00',
        rooms: [...m02State.rooms.values()],
        bookings: [...m02State.bookings.values()],
        activeCleanRooms: [],
        activeRepairRoom: null,
        effectiveMaxCleaners: 2,
        effectiveMaxRepairs: 1,
      },
    );
    m02State.notices.push({
      noticeId: 'N-CONF',
      eventId: 2,
      text: 'Conflict move',
      receivedAt: '12:00',
      receivedAtMin: 720,
      plan: conflictPlan,
      status: 'awaiting_approval',
      scheduledExecuteAtMs: null,
      executedAtMin: null,
      executionLog: [],
      completedCustomMoveIds: [],
    });
    const m02Engine = new HotelEngine({
      config,
      client: simClient,
      state: m02State,
      persistence: pm,
      ai,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-r06-m02',
    });
    await m02Engine.handleManualAction({ action: 'approve_notice', noticeId: 'N-CONF' });
    expect(assignTargets).toEqual([]);
    expect(m02State.notices.find((n) => n.noticeId === 'N-CONF')?.status).toBe('executing');

    // M03(1): Deferred full 12:00 room response rejected at merge time (clock=12:05) keeps room 202 stale.
    const m03State = new HotelStateStore();
    m03State.hydrateRooms(makeRooms({ dirty101: true, dirty202: true }), '12:00', 720);
    const m03Engine = new HotelEngine({
      config,
      client: simClient,
      state: m03State,
      persistence: pm,
      ai,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-r06-m03-clock',
    });
    roomsMode = 'fail';
    expect(
      await (m03Engine as unknown as { refreshRoomsSafe: () => Promise<boolean> }).refreshRoomsSafe(),
    ).toBe(false);
    roomsMode = 'full_1200_occ202';
    const roomsEntered = new Promise<void>((resolve) => {
      gateRooms = resolve;
    });
    const deferredRefreshP = (
      m03Engine as unknown as { refreshRoomsSafe: () => Promise<boolean> }
    ).refreshRoomsSafe();
    await roomsEntered;
    m03State.updateClock('12:05', 725);
    releaseRooms!();
    expect(await deferredRefreshP).toBe(false);
    expect(m03State.rooms.get(202)?.occupiedBy).toBeNull();
    const stale202 = await m03Engine.handleManualAction({ action: 'clean', room: 202 });
    expect(stale202.ok).toBe(false);
    expect(stale202.details?.code).toBe('ROOM_SNAPSHOT_STALE');

    // M03(2): Inter-phase coverage loss during ambiguous auto assign skips auto clean 101 in the same tick.
    cleanTargets.length = 0;
    const m03PhaseState = new HotelStateStore();
    m03PhaseState.hydrateRooms(makeRooms({ dirty101: true }), '12:00', 720);
    m03PhaseState.rooms.get(301)!.occupiedBy = null;
    m03PhaseState.bookings.set('B-ARR', {
      bookingId: 'B-ARR',
      guest: 'Arr Guest',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'arrived',
      room: null,
      comment: '',
      constraints: null,
      arrivalTime: '12:00',
      arrivalTimeMin: 720,
      checkoutDue: '22:00',
      checkoutDueMin: 1320,
      arrivedAtMin: 720,
      checkedOutAtMin: null,
      lastEventId: 1,
    });
    const m03PhaseEngine = new HotelEngine({
      config,
      client: simClient,
      state: m03PhaseState,
      persistence: pm,
      ai,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-r06-m03-phase',
    });
    (m03PhaseEngine as unknown as { hydrated: boolean; roomsHydrated: boolean }).hydrated = true;
    (m03PhaseEngine as unknown as { hydrated: boolean; roomsHydrated: boolean }).roomsHydrated = true;
    roomsMode = 'partial_101';
    await m03PhaseEngine.tick();
    expect(cleanTargets).toEqual([]);
    const manualClean101 = await m03PhaseEngine.handleManualAction({ action: 'clean', room: 101 });
    expect(manualClean101.ok).toBe(true);

    // M04(1): Roomless AC and sparking messages received while booking.room === null keep receiptRoom=null
    // even when booking gets assigned 201 before first triage.
    assignTargets.length = 0;
    const m04State = new HotelStateStore();
    m04State.hydrateRooms(makeRooms(), '12:00', 720);
    m04State.rooms.get(301)!.occupiedBy = null;
    m04State.bookings.set('B-R06-AC', {
      bookingId: 'B-R06-AC',
      guest: 'First Ac',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'arrived',
      room: null,
      comment: '',
      constraints: null,
      arrivalTime: '12:00',
      arrivalTimeMin: 720,
      checkoutDue: '22:00',
      checkoutDueMin: 1320,
      arrivedAtMin: 720,
      checkedOutAtMin: null,
      lastEventId: 1,
    });
    m04State.bookings.set('B-R06-SF', {
      bookingId: 'B-R06-SF',
      guest: 'First Safety',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'arrived',
      room: null,
      comment: '',
      constraints: null,
      arrivalTime: '12:00',
      arrivalTimeMin: 720,
      checkoutDue: '22:00',
      checkoutDueMin: 1320,
      arrivedAtMin: 720,
      checkedOutAtMin: null,
      lastEventId: 2,
    });
    m04State.applyEvent({
      eventId: 3,
      type: 'message.received',
      occurredAt: '12:00',
      occurredAtMin: 720,
      data: { message_id: 'M-R06-AC', booking_id: 'B-R06-AC', text: 'The AC is broken.' },
    });
    m04State.applyEvent({
      eventId: 4,
      type: 'message.received',
      occurredAt: '12:00',
      occurredAtMin: 720,
      data: { message_id: 'M-R06-SF', booking_id: 'B-R06-SF', text: 'The outlet is sparking!' },
    });
    expect(m04State.messages.get('M-R06-AC')?.receiptRoom).toBeNull();
    expect(m04State.messages.get('M-R06-SF')?.receiptRoom).toBeNull();
    m04State.markAssigned('B-R06-AC', 201);
    m04State.markAssigned('B-R06-SF', 202);
    roomsMode = 'full_1200_occ202';
    replyStatus = 200;
    replyBody = { ok: true, hotel_time: '12:00' };
    const m04Engine = new HotelEngine({
      config,
      client: simClient,
      state: m04State,
      persistence: pm,
      ai,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-r06-m04-first',
    });
    await (m04Engine as unknown as { processMessageTask: (m: unknown) => Promise<void> }).processMessageTask(
      m04State.messages.get('M-R06-AC'),
    );
    await (m04Engine as unknown as { processMessageTask: (m: unknown) => Promise<void> }).processMessageTask(
      m04State.messages.get('M-R06-SF'),
    );
    expect(m04State.repairQueue).toEqual([]);
    expect(assignTargets).toEqual([]);

    // M04(2): Roomless safety message gets definite reply rejection before assignment, then booking
    // gains room 201 before retry -> retry persists/honors roomless decision with zero relocations.
    m04State.bookings.set('B-R06-RETRY', {
      bookingId: 'B-R06-RETRY',
      guest: 'Retry Guest',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'arrived',
      room: null,
      comment: '',
      constraints: null,
      arrivalTime: '12:00',
      arrivalTimeMin: 720,
      checkoutDue: '22:00',
      checkoutDueMin: 1320,
      arrivedAtMin: 720,
      checkedOutAtMin: null,
      lastEventId: 5,
    });
    m04State.applyEvent({
      eventId: 6,
      type: 'message.received',
      occurredAt: '12:00',
      occurredAtMin: 720,
      data: { message_id: 'M-R06-RETRY', booking_id: 'B-R06-RETRY', text: 'The outlet is sparking!' },
    });
    replyStatus = 400;
    replyBody = { error: 'rejected' };
    await (m04Engine as unknown as { processMessageTask: (m: unknown) => Promise<void> }).processMessageTask(
      m04State.messages.get('M-R06-RETRY'),
    );
    m04State.markAssigned('B-R06-RETRY', 203);
    replyStatus = 200;
    replyBody = { ok: true, hotel_time: '12:01' };
    await (m04Engine as unknown as { processMessageTask: (m: unknown) => Promise<void> }).processMessageTask(
      m04State.messages.get('M-R06-RETRY'),
    );
    expect(m04State.repairQueue).toEqual([]);
    expect(assignTargets).toEqual([]);
  });

  it('R-07 M02 & M04: holds compound conflicting explicit moves out of the solver, treats legacy roomless messages without receiptRoom as unknown, and resolves name-only reports strictly to unambiguous active bookings', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'azzurro-r07-sim-'));
    cleanupFns.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const config = makeTestConfig(tmpRoot, 'https://offline.invalid');
    const pm = new PersistenceManager({ dataDir: config.dataDir, runsDir: config.runsDir });
    const ai = createHybridAiService(new DeepSeekClient({ apiKey: '' }));

    const makeRooms = (opts?: { occ301?: string | null; occ202?: string | null; occ201?: string | null }) =>
      ROOM_NUMBERS.map((room) => ({
        room,
        floor: floorFromNumber(room),
        type: roomTypeFromNumber(room),
        occupiedBy:
          room === 301
            ? (opts?.occ301 ?? null)
            : room === 202
              ? (opts?.occ202 ?? null)
              : room === 201
                ? (opts?.occ201 ?? null)
                : null,
        clean: true,
        cleanerInside: false,
        cleanerStateKnown: true,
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
      }));

    const assignTargets: Array<{ booking_id: string; room: number }> = [];
    const simClient = new HotelApiClient({
      baseUrl: 'https://offline.invalid',
      apiKey: FAKE_HOTEL_KEY,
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
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.endsWith('/assign') && init?.method === 'POST') {
          const parsed = JSON.parse(String(init.body)) as { booking_id: string; room: number };
          assignTargets.push(parsed);
          return new Response(JSON.stringify({ ok: true, hotel_time: '12:00' }), { status: 200 });
        }
        if (url.endsWith('/reply') && init?.method === 'POST') {
          return new Response(JSON.stringify({ ok: true, hotel_time: '12:00' }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ ok: true, hotel_time: '12:00', rooms: makeRooms({ occ301: 'Alice' }) }),
          { status: 200 },
        );
      },
    });

    // M02: both "and relocate" and ", then relocate" hold Alice out of the solver with zero assigns.
    for (const compoundNotice of [
      'Evacuate floor 3 by 14:30. Relocate Alice from room 301 to room 202 and relocate Alice from room 301 to room 203.',
      'Evacuate floor 3 by 14:30. Relocate Alice from room 301 to room 202, then relocate Alice from room 301 to room 203.',
    ]) {
      assignTargets.length = 0;
      const solverCalls: string[] = [];
      const trackingSolver = new RoomSolver();
      const origPlan = trackingSolver.planNoticeRelocations.bind(trackingSolver);
      trackingSolver.planNoticeRelocations = ((args) => {
        solverCalls.push(...args.affectedBookingIds);
        return origPlan(args);
      }) as typeof trackingSolver.planNoticeRelocations;

      const state = new HotelStateStore();
      state.hydrateRooms(makeRooms({ occ301: 'Alice' }), '12:00', 720);
      state.rooms.get(301)!.assignedBookingId = 'B-1';
      state.bookings.set('B-1', {
        bookingId: 'B-1',
        guest: 'Alice',
        roomType: 'single',
        stepFree: false,
        children: 0,
        nights: 1,
        status: 'staying',
        room: 301,
        comment: '',
        constraints: null,
        arrivalTime: '08:00',
        arrivalTimeMin: 480,
        checkoutDue: '22:00',
        checkoutDueMin: 1320,
        arrivedAtMin: 480,
        checkedOutAtMin: null,
        lastEventId: 1,
      });
      const plan = await ai.planNotice(compoundNotice, {
        hotelTime: '12:00',
        rooms: [...state.rooms.values()],
        bookings: [...state.bookings.values()],
        activeCleanRooms: [],
        activeRepairRoom: null,
        effectiveMaxCleaners: 2,
        effectiveMaxRepairs: 1,
      });
      expect(plan.requiresApproval, compoundNotice).toBe(true);
      state.notices.push({
        noticeId: 'N-COMPOUND',
        eventId: 2,
        text: compoundNotice,
        receivedAt: '12:00',
        receivedAtMin: 720,
        plan,
        status: 'awaiting_approval',
        scheduledExecuteAtMs: null,
        executedAtMin: null,
        executionLog: [],
        completedCustomMoveIds: [],
      });
      const engine = new HotelEngine({
        config,
        client: simClient,
        state,
        persistence: pm,
        ai,
        solver: trackingSolver,
        scheduler: new ResourceScheduler(),
        runId: 'sim-r07-m02',
      });
      await engine.handleManualAction({ action: 'approve_notice', noticeId: 'N-COMPOUND' });
      expect(assignTargets, compoundNotice).toEqual([]);
      expect(solverCalls, compoundNotice).not.toContain('B-1');
      expect(state.notices.find((n) => n.noticeId === 'N-COMPOUND')?.status, compoundNotice).toBe(
        'executing',
      );
    }

    // M04(1): Legacy session.json message with room=null and omitted receiptRoom -> zero repairs/moves on 301.
    assignTargets.length = 0;
    const legacyState = new HotelStateStore();
    legacyState.hydrateRooms(makeRooms({ occ301: 'Legacy Guest' }), '12:00', 720);
    legacyState.rooms.get(301)!.assignedBookingId = 'B-LEG';
    legacyState.bookings.set('B-LEG', {
      bookingId: 'B-LEG',
      guest: 'Legacy Guest',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'staying',
      room: 301,
      comment: '',
      constraints: null,
      arrivalTime: '12:00',
      arrivalTimeMin: 720,
      checkoutDue: '22:00',
      checkoutDueMin: 1320,
      arrivedAtMin: 720,
      checkedOutAtMin: null,
      lastEventId: 1,
    });
    legacyState.messages.set('M-LEG-SF', {
      messageId: 'M-LEG-SF',
      bookingId: 'B-LEG',
      guest: 'Legacy Guest',
      room: null,
      text: 'The outlet is sparking!',
      receivedAt: '11:50',
      receivedAtMin: 710,
      slaDeadlineMin: 740,
      safetySuspected: true,
      status: 'pending',
      repliedAt: null,
      repliedAtMin: null,
      triage: null,
      attempts: 0,
      lastError: null,
    });
    const legacySnapshot = legacyState.toPersistedSession('sim-r07-m04-legacy');
    const restoredLegacyState = new HotelStateStore();
    restoredLegacyState.restoreFromSession(legacySnapshot);
    expect(restoredLegacyState.messages.get('M-LEG-SF')?.receiptRoom).toBeUndefined();
    const legacyEngine = new HotelEngine({
      config,
      client: simClient,
      state: restoredLegacyState,
      persistence: pm,
      ai,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-r07-m04-legacy',
    });
    await (legacyEngine as unknown as { processMessageTask: (m: unknown) => Promise<void> }).processMessageTask(
      restoredLegacyState.messages.get('M-LEG-SF'),
    );
    expect(restoredLegacyState.repairQueue).toEqual([]);
    expect(assignTargets).toEqual([]);

    // M04(2): Checked-out Alice (301) precedes active Alice (202) -> guest-name-only AC report repairs 202, never 301.
    const sameNameState = new HotelStateStore();
    sameNameState.hydrateRooms(makeRooms({ occ202: 'Alice' }), '12:00', 720);
    sameNameState.rooms.get(202)!.assignedBookingId = 'B-ALICE-ACT';
    sameNameState.bookings.set('B-ALICE-OLD', {
      bookingId: 'B-ALICE-OLD',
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
    sameNameState.bookings.set('B-ALICE-ACT', {
      bookingId: 'B-ALICE-ACT',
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
    sameNameState.applyEvent({
      eventId: 3,
      type: 'message.received',
      occurredAt: '12:00',
      occurredAtMin: 720,
      data: { message_id: 'M-ALICE-AC', guest: 'Alice', text: 'The AC is broken.' },
    });
    expect(sameNameState.messages.get('M-ALICE-AC')?.bookingId).toBe('B-ALICE-ACT');
    expect(sameNameState.messages.get('M-ALICE-AC')?.receiptRoom).toBe(202);
    const sameNameEngine = new HotelEngine({
      config,
      client: simClient,
      state: sameNameState,
      persistence: pm,
      ai,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-r07-m04-samename',
    });
    await (sameNameEngine as unknown as { processMessageTask: (m: unknown) => Promise<void> }).processMessageTask(
      sameNameState.messages.get('M-ALICE-AC'),
    );
    expect(sameNameState.repairQueue.map((r) => r.room)).toEqual([202]);

    // M04(3): Two active Alices (201, 202) -> ambiguous name-only AC report queues zero repairs.
    const ambigState = new HotelStateStore();
    ambigState.hydrateRooms(makeRooms({ occ201: 'Alice', occ202: 'Alice' }), '12:00', 720);
    ambigState.bookings.set('B-A1', {
      bookingId: 'B-A1',
      guest: 'Alice',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'staying',
      room: 201,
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
    ambigState.bookings.set('B-A2', {
      bookingId: 'B-A2',
      guest: 'Alice',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'staying',
      room: 202,
      comment: '',
      constraints: null,
      arrivalTime: '10:00',
      arrivalTimeMin: 600,
      checkoutDue: '22:00',
      checkoutDueMin: 1320,
      arrivedAtMin: 600,
      checkedOutAtMin: null,
      lastEventId: 2,
    });
    ambigState.applyEvent({
      eventId: 3,
      type: 'message.received',
      occurredAt: '12:05',
      occurredAtMin: 725,
      data: { message_id: 'M-A-AMBIG', guest: 'Alice', text: 'The AC is broken.' },
    });
    const ambigEngine = new HotelEngine({
      config,
      client: simClient,
      state: ambigState,
      persistence: pm,
      ai,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-r07-m04-ambig',
    });
    await (ambigEngine as unknown as { processMessageTask: (m: unknown) => Promise<void> }).processMessageTask(
      ambigState.messages.get('M-A-AMBIG'),
    );
    expect(ambigState.repairQueue).toEqual([]);
  });

  it('R-08 M02 & M04: holds invalid/hedged explicit destination notices out of the solver and excludes unknown-status bookings from receipt repair inference', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'azzurro-r08-sim-'));
    cleanupFns.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const config = makeTestConfig(tmpRoot, 'https://offline.invalid');
    const pm = new PersistenceManager({ dataDir: config.dataDir, runsDir: config.runsDir });
    const ai = createHybridAiService(new DeepSeekClient({ apiKey: '' }));

    const makeRooms = (opts?: { occ301?: string | null; occ202?: string | null }) =>
      ROOM_NUMBERS.map((room) => ({
        room,
        floor: floorFromNumber(room),
        type: roomTypeFromNumber(room),
        occupiedBy: room === 301 ? (opts?.occ301 ?? null) : room === 202 ? (opts?.occ202 ?? null) : null,
        clean: true,
        cleanerInside: false,
        cleanerStateKnown: true,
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
      }));

    const assignTargets: Array<{ booking_id: string; room: number }> = [];
    const simClient = new HotelApiClient({
      baseUrl: 'https://offline.invalid',
      apiKey: FAKE_HOTEL_KEY,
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
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.endsWith('/assign') && init?.method === 'POST') {
          const parsed = JSON.parse(String(init.body)) as { booking_id: string; room: number };
          assignTargets.push(parsed);
          return new Response(JSON.stringify({ ok: true, hotel_time: '12:00' }), { status: 200 });
        }
        if (url.endsWith('/reply') && init?.method === 'POST') {
          return new Response(JSON.stringify({ ok: true, hotel_time: '12:00' }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ ok: true, hotel_time: '12:00', rooms: makeRooms({ occ301: 'Alice' }) }),
          { status: 200 },
        );
      },
    });

    // M02: invalid token 2020, mixed valid+invalid 202/2030, and hedged 202 or maybe 203 all emit zero assigns & zero solver inputs.
    for (const noticeText of [
      'Evacuate floor 3 by 14:30. Relocate Alice to room 2020.',
      'Evacuate floor 3 by 14:30. Relocate Alice from room 301 to room 202 or room 2030.',
      'Evacuate floor 3 by 14:30. Relocate Alice from room 301 to room 202 or maybe room 203.',
    ]) {
      assignTargets.length = 0;
      const solverCalls: string[] = [];
      const trackingSolver = new RoomSolver();
      const origPlan = trackingSolver.planNoticeRelocations.bind(trackingSolver);
      trackingSolver.planNoticeRelocations = ((args) => {
        solverCalls.push(...args.affectedBookingIds);
        return origPlan(args);
      }) as typeof trackingSolver.planNoticeRelocations;

      const state = new HotelStateStore();
      state.hydrateRooms(makeRooms({ occ301: 'Alice' }), '12:00', 720);
      state.rooms.get(301)!.assignedBookingId = 'B-1';
      state.bookings.set('B-1', {
        bookingId: 'B-1',
        guest: 'Alice',
        roomType: 'single',
        stepFree: false,
        children: 0,
        nights: 1,
        status: 'staying',
        room: 301,
        comment: '',
        constraints: null,
        arrivalTime: '08:00',
        arrivalTimeMin: 480,
        checkoutDue: '22:00',
        checkoutDueMin: 1320,
        arrivedAtMin: 480,
        checkedOutAtMin: null,
        lastEventId: 1,
      });
      const plan = await ai.planNotice(noticeText, {
        hotelTime: '12:00',
        rooms: [...state.rooms.values()],
        bookings: [...state.bookings.values()],
        activeCleanRooms: [],
        activeRepairRoom: null,
        effectiveMaxCleaners: 2,
        effectiveMaxRepairs: 1,
      });
      expect(plan.requiresApproval, noticeText).toBe(true);
      state.notices.push({
        noticeId: 'N-R08-M02',
        eventId: 2,
        text: noticeText,
        receivedAt: '12:00',
        receivedAtMin: 720,
        plan,
        status: 'awaiting_approval',
        scheduledExecuteAtMs: null,
        executedAtMin: null,
        executionLog: [],
        completedCustomMoveIds: [],
      });
      const engine = new HotelEngine({
        config,
        client: simClient,
        state,
        persistence: pm,
        ai,
        solver: trackingSolver,
        scheduler: new ResourceScheduler(),
        runId: 'sim-r08-m02',
      });
      await engine.handleManualAction({ action: 'approve_notice', noticeId: 'N-R08-M02' });
      expect(assignTargets, noticeText).toEqual([]);
      expect(solverCalls, noticeText).not.toContain('B-1');
      expect(state.notices.find((n) => n.noticeId === 'N-R08-M02')?.status, noticeText).toBe(
        'executing',
      );
    }

    // M04(1): Sole unknown-status Alice (301) queues zero repairs.
    const unkState = new HotelStateStore();
    unkState.hydrateRooms(makeRooms({ occ301: 'Alice' }), '12:00', 720);
    unkState.bookings.set('B-UNK', {
      bookingId: 'B-UNK',
      guest: 'Alice',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'unknown',
      room: 301,
      comment: '',
      constraints: null,
      arrivalTime: '08:00',
      arrivalTimeMin: 480,
      checkoutDue: '22:00',
      checkoutDueMin: 1320,
      arrivedAtMin: null,
      checkedOutAtMin: null,
      lastEventId: 1,
    });
    unkState.applyEvent({
      eventId: 2,
      type: 'message.received',
      occurredAt: '12:00',
      occurredAtMin: 720,
      data: { message_id: 'M-R08-UNK', guest: 'Alice', text: 'The AC is broken.' },
    });
    const unkEngine = new HotelEngine({
      config,
      client: simClient,
      state: unkState,
      persistence: pm,
      ai,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-r08-m04-unk',
    });
    await (unkEngine as unknown as { processMessageTask: (m: unknown) => Promise<void> }).processMessageTask(
      unkState.messages.get('M-R08-UNK'),
    );
    expect(unkState.repairQueue).toEqual([]);

    // M04(2): Staying Alice (202) + unknown Alice (301) binds 202 and queues repair strictly for 202.
    const mixedState = new HotelStateStore();
    mixedState.hydrateRooms(makeRooms({ occ202: 'Alice' }), '12:00', 720);
    mixedState.rooms.get(202)!.assignedBookingId = 'B-ACT';
    mixedState.bookings.set('B-ACT', {
      bookingId: 'B-ACT',
      guest: 'Alice',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'staying',
      room: 202,
      comment: '',
      constraints: null,
      arrivalTime: '08:00',
      arrivalTimeMin: 480,
      checkoutDue: '22:00',
      checkoutDueMin: 1320,
      arrivedAtMin: 480,
      checkedOutAtMin: null,
      lastEventId: 1,
    });
    mixedState.bookings.set('B-UNK', {
      bookingId: 'B-UNK',
      guest: 'Alice',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'unknown',
      room: 301,
      comment: '',
      constraints: null,
      arrivalTime: '09:00',
      arrivalTimeMin: 540,
      checkoutDue: '22:00',
      checkoutDueMin: 1320,
      arrivedAtMin: null,
      checkedOutAtMin: null,
      lastEventId: 2,
    });
    mixedState.applyEvent({
      eventId: 3,
      type: 'message.received',
      occurredAt: '12:05',
      occurredAtMin: 725,
      data: { message_id: 'M-R08-MIX', guest: 'Alice', text: 'The AC is broken.' },
    });
    const mixedEngine = new HotelEngine({
      config,
      client: simClient,
      state: mixedState,
      persistence: pm,
      ai,
      solver: new RoomSolver(),
      scheduler: new ResourceScheduler(),
      runId: 'sim-r08-m04-mixed',
    });
    await (mixedEngine as unknown as { processMessageTask: (m: unknown) => Promise<void> }).processMessageTask(
      mixedState.messages.get('M-R08-MIX'),
    );
    expect(mixedState.repairQueue.map((r) => r.room)).toEqual([202]);
  });

  it('R-09 M01 & M02: keeps room 401 open without relocating B-2, flags room 301 stays-open overlap, and holds rm 202A / room 202.5 out of the solver', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'azzurro-r09-sim-'));
    cleanupFns.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const config = makeTestConfig(tmpRoot, 'https://offline.invalid');
    const pm = new PersistenceManager({ dataDir: config.dataDir, runsDir: config.runsDir });
    const ai = createHybridAiService(new DeepSeekClient({ apiKey: '' }));

    const makeRooms = (opts?: { occ301?: string | null; occ401?: string | null }) =>
      ROOM_NUMBERS.map((room) => ({
        room,
        floor: floorFromNumber(room),
        type: roomTypeFromNumber(room),
        occupiedBy: room === 301 ? (opts?.occ301 ?? null) : room === 401 ? (opts?.occ401 ?? null) : null,
        clean: true,
        cleanerInside: false,
        cleanerStateKnown: true,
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
      }));

    const assignTargets: Array<{ booking_id: string; room: number }> = [];
    let currentRooms = makeRooms({ occ301: 'Alice', occ401: 'Bob' });
    const simClient = new HotelApiClient({
      baseUrl: 'https://offline.invalid',
      apiKey: FAKE_HOTEL_KEY,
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
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.endsWith('/assign') && init?.method === 'POST') {
          const parsed = JSON.parse(String(init.body)) as { booking_id: string; room: number };
          assignTargets.push(parsed);
          return new Response(JSON.stringify({ ok: true, hotel_time: '12:00' }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ ok: true, hotel_time: '12:00', rooms: currentRooms }),
          { status: 200 },
        );
      },
    });

    // M01: "Close floor 3 by 14:30, room 401 stays open." keeps B-2 in 401 with zero B-2 relocations/solver inputs.
    const solverCalls401: string[] = [];
    const trackingSolver401 = new RoomSolver();
    const origPlan401 = trackingSolver401.planNoticeRelocations.bind(trackingSolver401);
    trackingSolver401.planNoticeRelocations = ((args) => {
      solverCalls401.push(...args.affectedBookingIds);
      return origPlan401(args);
    }) as typeof trackingSolver401.planNoticeRelocations;
    const state401 = new HotelStateStore();
    state401.hydrateRooms(currentRooms, '12:00', 720);
    state401.rooms.get(301)!.assignedBookingId = 'B-1';
    state401.rooms.get(401)!.assignedBookingId = 'B-2';
    state401.bookings.set('B-1', {
      bookingId: 'B-1',
      guest: 'Alice',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'staying',
      room: 301,
      comment: '',
      constraints: null,
      arrivalTime: '08:00',
      arrivalTimeMin: 480,
      checkoutDue: '22:00',
      checkoutDueMin: 1320,
      arrivedAtMin: 480,
      checkedOutAtMin: null,
      lastEventId: 1,
    });
    state401.bookings.set('B-2', {
      bookingId: 'B-2',
      guest: 'Bob',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'staying',
      room: 401,
      comment: '',
      constraints: null,
      arrivalTime: '08:30',
      arrivalTimeMin: 510,
      checkoutDue: '22:00',
      checkoutDueMin: 1320,
      arrivedAtMin: 510,
      checkedOutAtMin: null,
      lastEventId: 2,
    });
    const plan401 = await ai.planNotice('Close floor 3 by 14:30, room 401 stays open.', {
      hotelTime: '12:00',
      rooms: [...state401.rooms.values()],
      bookings: [...state401.bookings.values()],
      activeCleanRooms: [],
      activeRepairRoom: null,
      effectiveMaxCleaners: 2,
      effectiveMaxRepairs: 1,
    });
    expect(plan401.requiresApproval).toBe(false);
    expect(plan401.blockRooms).toEqual([]);
    expect(plan401.evacuateRooms).toEqual([]);
    state401.notices.push({
      noticeId: 'N-R09-M01-401',
      eventId: 3,
      text: 'Close floor 3 by 14:30, room 401 stays open.',
      receivedAt: '12:00',
      receivedAtMin: 720,
      plan: plan401,
      status: 'awaiting_approval',
      scheduledExecuteAtMs: null,
      executedAtMin: null,
      executionLog: [],
      completedCustomMoveIds: [],
    });
    const engine401 = new HotelEngine({
      config,
      client: simClient,
      state: state401,
      persistence: pm,
      ai,
      solver: trackingSolver401,
      scheduler: new ResourceScheduler(),
      runId: 'sim-r09-m01-401',
    });
    await engine401.handleManualAction({ action: 'approve_notice', noticeId: 'N-R09-M01-401' });
    expect(solverCalls401).not.toContain('B-2');
    expect(assignTargets.some((a) => a.booking_id === 'B-2')).toBe(false);

    // M01 overlapping 301 stays open -> requires approval.
    const plan301 = await ai.planNotice('Close floor 3 by 14:30, room 301 stays open.', {
      hotelTime: '12:00',
      rooms: [...state401.rooms.values()],
      bookings: [...state401.bookings.values()],
      activeCleanRooms: [],
      activeRepairRoom: null,
      effectiveMaxCleaners: 2,
      effectiveMaxRepairs: 1,
    });
    expect(plan301.requiresApproval).toBe(true);

    // M02: rm 202A and room 202.5 produce zero assigns, zero solver inputs for B-1, and stay executing.
    currentRooms = makeRooms({ occ301: 'Alice' });
    for (const noticeText of [
      'Evacuate floor 3 by 14:30. Relocate Alice to rm 202A.',
      'Evacuate floor 3 by 14:30. Relocate Alice to room 202.5.',
    ]) {
      assignTargets.length = 0;
      const solverCalls: string[] = [];
      const trackingSolver = new RoomSolver();
      const origPlan = trackingSolver.planNoticeRelocations.bind(trackingSolver);
      trackingSolver.planNoticeRelocations = ((args) => {
        solverCalls.push(...args.affectedBookingIds);
        return origPlan(args);
      }) as typeof trackingSolver.planNoticeRelocations;

      const state = new HotelStateStore();
      state.hydrateRooms(currentRooms, '12:00', 720);
      state.rooms.get(301)!.assignedBookingId = 'B-1';
      state.bookings.set('B-1', {
        bookingId: 'B-1',
        guest: 'Alice',
        roomType: 'single',
        stepFree: false,
        children: 0,
        nights: 1,
        status: 'staying',
        room: 301,
        comment: '',
        constraints: null,
        arrivalTime: '08:00',
        arrivalTimeMin: 480,
        checkoutDue: '22:00',
        checkoutDueMin: 1320,
        arrivedAtMin: 480,
        checkedOutAtMin: null,
        lastEventId: 1,
      });
      const plan = await ai.planNotice(noticeText, {
        hotelTime: '12:00',
        rooms: [...state.rooms.values()],
        bookings: [...state.bookings.values()],
        activeCleanRooms: [],
        activeRepairRoom: null,
        effectiveMaxCleaners: 2,
        effectiveMaxRepairs: 1,
      });
      expect(plan.requiresApproval, noticeText).toBe(true);
      state.notices.push({
        noticeId: 'N-R09-M02',
        eventId: 2,
        text: noticeText,
        receivedAt: '12:00',
        receivedAtMin: 720,
        plan,
        status: 'awaiting_approval',
        scheduledExecuteAtMs: null,
        executedAtMin: null,
        executionLog: [],
        completedCustomMoveIds: [],
      });
      const engine = new HotelEngine({
        config,
        client: simClient,
        state,
        persistence: pm,
        ai,
        solver: trackingSolver,
        scheduler: new ResourceScheduler(),
        runId: 'sim-r09-m02',
      });
      await engine.handleManualAction({ action: 'approve_notice', noticeId: 'N-R09-M02' });
      expect(assignTargets, noticeText).toEqual([]);
      expect(solverCalls, noticeText).not.toContain('B-1');
      expect(state.notices.find((n) => n.noticeId === 'N-R09-M02')?.status, noticeText).toBe(
        'executing',
      );
    }
  });

  it('R-10 M01 & M02: preserves floor 3 closure with conjunction/floor open-state exceptions and prevents room 202.5 from evacuating or blocking Bob in 202', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'azzurro-r10-sim-'));
    cleanupFns.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const config = makeTestConfig(tmpRoot, 'https://offline.invalid');
    const pm = new PersistenceManager({ dataDir: config.dataDir, runsDir: config.runsDir });
    const ai = createHybridAiService(new DeepSeekClient({ apiKey: '' }));

    const makeRooms = (opts?: { occ301?: string | null; occ202?: string | null; occ401?: string | null }) =>
      ROOM_NUMBERS.map((room) => ({
        room,
        floor: floorFromNumber(room),
        type: roomTypeFromNumber(room),
        occupiedBy:
          room === 301
            ? (opts?.occ301 ?? null)
            : room === 202
              ? (opts?.occ202 ?? null)
              : room === 401
                ? (opts?.occ401 ?? null)
                : null,
        clean: true,
        cleanerInside: false,
        cleanerStateKnown: true,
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
      }));

    const assignTargets: Array<{ booking_id: string; room: number }> = [];
    let currentRooms = makeRooms({ occ401: 'Bob' });
    const simClient = new HotelApiClient({
      baseUrl: 'https://offline.invalid',
      apiKey: FAKE_HOTEL_KEY,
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
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.endsWith('/assign') && init?.method === 'POST') {
          const parsed = JSON.parse(String(init.body)) as { booking_id: string; room: number };
          assignTargets.push(parsed);
          return new Response(JSON.stringify({ ok: true, hotel_time: '12:00' }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ ok: true, hotel_time: '12:00', rooms: currentRooms }),
          { status: 200 },
        );
      },
    });

    // M01: both conjunction-room and comma-floor exceptions keep floor 3 closed and Bob untouched in 401.
    for (const noticeText of [
      'Close floor 3 by 14:30 and room 401 stays open.',
      'Close floor 3 by 14:30, floor 4 remains open.',
    ]) {
      assignTargets.length = 0;
      const state = new HotelStateStore();
      state.hydrateRooms(currentRooms, '12:00', 720);
      state.rooms.get(401)!.assignedBookingId = 'B-2';
      state.bookings.set('B-2', {
        bookingId: 'B-2',
        guest: 'Bob',
        roomType: 'single',
        stepFree: false,
        children: 0,
        nights: 1,
        status: 'staying',
        room: 401,
        comment: '',
        constraints: null,
        arrivalTime: '08:00',
        arrivalTimeMin: 480,
        checkoutDue: '22:00',
        checkoutDueMin: 1320,
        arrivedAtMin: 480,
        checkedOutAtMin: null,
        lastEventId: 1,
      });
      const plan = await ai.planNotice(noticeText, {
        hotelTime: '12:00',
        rooms: [...state.rooms.values()],
        bookings: [...state.bookings.values()],
        activeCleanRooms: [],
        activeRepairRoom: null,
        effectiveMaxCleaners: 2,
        effectiveMaxRepairs: 1,
      });
      expect(plan.blockFloors, noticeText).toEqual([3]);
      expect(plan.requiresApproval, noticeText).toBe(false);
      state.notices.push({
        noticeId: 'N-R10-M01',
        eventId: 2,
        text: noticeText,
        receivedAt: '12:00',
        receivedAtMin: 720,
        plan,
        status: 'awaiting_approval',
        scheduledExecuteAtMs: null,
        executedAtMin: null,
        executionLog: [],
        completedCustomMoveIds: [],
      });
      const engine = new HotelEngine({
        config,
        client: simClient,
        state,
        persistence: pm,
        ai,
        solver: new RoomSolver(),
        scheduler: new ResourceScheduler(),
        runId: 'sim-r10-m01',
      });
      await engine.handleManualAction({ action: 'approve_notice', noticeId: 'N-R10-M01' });
      expect(state.blockedFloors.has(3), noticeText).toBe(true);
      expect(state.blockedFloors.has(4), noticeText).toBe(false);
      expect(assignTargets, noticeText).toEqual([]);
      expect(state.bookings.get('B-2')?.room, noticeText).toBe(401);
    }

    // M02: "Relocate Alice to room 202.5." with Alice in 301 and Bob in 202 holds Alice without touching Bob or blocking 202.
    assignTargets.length = 0;
    currentRooms = makeRooms({ occ301: 'Alice', occ202: 'Bob' });
    const solverCalls: string[] = [];
    const trackingSolver = new RoomSolver();
    const origPlan = trackingSolver.planNoticeRelocations.bind(trackingSolver);
    trackingSolver.planNoticeRelocations = ((args) => {
      solverCalls.push(...args.affectedBookingIds);
      return origPlan(args);
    }) as typeof trackingSolver.planNoticeRelocations;

    const decState = new HotelStateStore();
    decState.hydrateRooms(currentRooms, '12:00', 720);
    decState.rooms.get(301)!.assignedBookingId = 'B-1';
    decState.rooms.get(202)!.assignedBookingId = 'B-2';
    decState.bookings.set('B-1', {
      bookingId: 'B-1',
      guest: 'Alice',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'staying',
      room: 301,
      comment: '',
      constraints: null,
      arrivalTime: '08:00',
      arrivalTimeMin: 480,
      checkoutDue: '22:00',
      checkoutDueMin: 1320,
      arrivedAtMin: 480,
      checkedOutAtMin: null,
      lastEventId: 1,
    });
    decState.bookings.set('B-2', {
      bookingId: 'B-2',
      guest: 'Bob',
      roomType: 'single',
      stepFree: false,
      children: 0,
      nights: 1,
      status: 'staying',
      room: 202,
      comment: '',
      constraints: null,
      arrivalTime: '08:30',
      arrivalTimeMin: 510,
      checkoutDue: '22:00',
      checkoutDueMin: 1320,
      arrivedAtMin: 510,
      checkedOutAtMin: null,
      lastEventId: 2,
    });
    const decPlan = await ai.planNotice('Relocate Alice to room 202.5.', {
      hotelTime: '12:00',
      rooms: [...decState.rooms.values()],
      bookings: [...decState.bookings.values()],
      activeCleanRooms: [],
      activeRepairRoom: null,
      effectiveMaxCleaners: 2,
      effectiveMaxRepairs: 1,
    });
    expect(decPlan.requiresApproval).toBe(true);
    expect(decPlan.blockRooms).toEqual([]);
    expect(decPlan.evacuateRooms).toEqual([]);
    decState.notices.push({
      noticeId: 'N-R10-M02',
      eventId: 3,
      text: 'Relocate Alice to room 202.5.',
      receivedAt: '12:00',
      receivedAtMin: 720,
      plan: decPlan,
      status: 'awaiting_approval',
      scheduledExecuteAtMs: null,
      executedAtMin: null,
      executionLog: [],
      completedCustomMoveIds: [],
    });
    const decEngine = new HotelEngine({
      config,
      client: simClient,
      state: decState,
      persistence: pm,
      ai,
      solver: trackingSolver,
      scheduler: new ResourceScheduler(),
      runId: 'sim-r10-m02',
    });
    await decEngine.handleManualAction({ action: 'approve_notice', noticeId: 'N-R10-M02' });
    expect(assignTargets).toEqual([]);
    expect(solverCalls).toEqual([]);
    expect(decState.rooms.get(202)?.blockedByNotice).toBe(false);
    expect(decState.bookings.get('B-2')?.room).toBe(202);
    expect(decState.notices.find((n) => n.noticeId === 'N-R10-M02')?.status).toBe('executing');
  });
});
