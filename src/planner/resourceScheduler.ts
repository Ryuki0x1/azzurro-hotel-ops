import {
  CLEAN_DURATION_MIN,
  CLEAN_SLA_MIN,
  REPAIR_SLA_MIN,
  ROOM_TIER_RANK,
  type BookingRecord,
  type CleaningTask,
  type RepairTask,
  type RoomState,
  type RoomType,
} from '../types/contracts.js';
import {
  SECONDARY_RELAX_MIN_WAIT_MIN,
  canRoomBeCleaned,
  checkRoomMatchesBookingConstraintsForCleaning,
} from '../api/eligibility.js';

// ---------------------------------------------------------------------------
// Public Inputs
// ---------------------------------------------------------------------------

export interface CleaningQueueInput {
  rooms: RoomState[];
  bookings: BookingRecord[];
  hotelTimeMin: number;
  activeCleanRooms: ReadonlySet<number>;
  effectiveMaxCleaners: number;
  blockedFloors: number[];
  heldRooms?: number[];
  priorityCleanRooms?: number[];
  preAssignLeadMinutes?: number;
}

export interface RepairQueueInput {
  rooms: RoomState[];
  pendingRepairs: RepairTask[];
  activeRepairRoom: number | null;
  effectiveMaxRepairs: number;
  hotelTimeMin: number;
}

export interface SchedulerStateInput extends CleaningQueueInput {
  pendingRepairs: RepairTask[];
  activeRepairRoom: number | null;
  effectiveMaxRepairs: number;
}

// ---------------------------------------------------------------------------
// Priority Band Constants (higher value = dispatched first)
// ---------------------------------------------------------------------------

const CLEAN_PRIORITY_NOTICE = 10_000;
const CLEAN_PRIORITY_ARRIVED_DEFICIT = 7_000;
const CLEAN_PRIORITY_UPCOMING_DEFICIT = 5_000;
const CLEAN_PRIORITY_SLA_ONLY = 1_000;

const REPAIR_PRIORITY_URGENT = 10_000;
const REPAIR_PRIORITY_OCCUPIED = 5_000;
const REPAIR_PRIORITY_VACANT = 1_000;

const DEFAULT_PRE_ASSIGN_LEAD_MIN = 15;
const MIN_CLEAN_LOOKAHEAD_MIN = 60; // cleaning takes 30m, so watch at least 60m ahead

// Demand matching solver weights (strictly hierarchical, well within MAX_SAFE_INTEGER)
// unassigned > companion violation > dirty room count > fit score > SLA rank > urgency dirty > room order
const DEMAND_HUNGARIAN_INF = 1e15;
const DEMAND_UNASSIGNED_ARRIVED_BASE = 6_000_000_000_000;
const DEMAND_UNASSIGNED_ARRIVED_WAIT_STEP = 100_000;
const DEMAND_UNASSIGNED_UPCOMING_BASE = 3_000_000_000_000;
const DEMAND_UNASSIGNED_UPCOMING_ETA_STEP = 10_000;
const DEMAND_COMPANION_ADJ_DIFF_FLOOR = 100_000_000_000;
const DEMAND_COMPANION_SAME_FLOOR = 90_000_000_000;
const DEMAND_COMPANION_ADJ_SAME_FLOOR_FAR = 60_000_000_000;
const DEMAND_DIRTY_ROOM_COST = 2_000_000_000;
const DEMAND_FIT_STEP = 20_000;
const DEMAND_SLA_STEP = 1_000;
const DEMAND_URGENCY_DIRTY_STEP = 20;
const DEMAND_FIT_MIN = -1000;
const DEMAND_FIT_MAX = 1500;
const DEMAND_MAX_BNB_NODES = 25_000;
const DEMAND_MAX_BNB_TIME_MS = 5;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function normalizeGuestName(name: string): string {
  return name.trim().toLowerCase();
}

function isActiveBookingStatus(status: BookingRecord['status']): boolean {
  return status === 'upcoming' || status === 'arrived' || status === 'staying';
}

function areRoomsAdjacent(roomA: number, roomB: number): boolean {
  return Math.floor(roomA / 100) === Math.floor(roomB / 100) && Math.abs(roomA - roomB) === 1;
}

function areRoomsSameFloor(roomA: number, roomB: number): boolean {
  return Math.floor(roomA / 100) === Math.floor(roomB / 100);
}

function isSecondaryConstraintEnforced(booking: BookingRecord, hotelTimeMin: number): boolean {
  if (booking.status !== 'arrived') return true;
  return computeBookingWaitMin(booking, hotelTimeMin) < SECONDARY_RELAX_MIN_WAIT_MIN;
}

type CompanionKind = 'adjacent' | 'sameFloor';

interface DemandCompanionEdge {
  source: number;
  target: number;
  kind: CompanionKind;
}

interface DemandCompanionTargets {
  fixedRooms: number[];
  demandIndices: number[];
}

interface DemandCandidate {
  roomIdx: number;
  unaryCost: number;
}

function companionViolationCost(kind: CompanionKind, roomA: number, roomB: number): number {
  if (kind === 'adjacent') {
    if (areRoomsAdjacent(roomA, roomB)) return 0;
    return areRoomsSameFloor(roomA, roomB)
      ? DEMAND_COMPANION_ADJ_SAME_FLOOR_FAR
      : DEMAND_COMPANION_ADJ_DIFF_FLOOR;
  }
  return areRoomsSameFloor(roomA, roomB) ? 0 : DEMAND_COMPANION_SAME_FLOOR;
}

function resolveDemandCompanionTargets(
  selfBooking: BookingRecord,
  guestQuery: string | null | undefined,
  demandIndexById: ReadonlyMap<string, number>,
  allBookings: readonly BookingRecord[],
): DemandCompanionTargets {
  if (!guestQuery || guestQuery.trim().length === 0) {
    return { fixedRooms: [], demandIndices: [] };
  }
  const needle = normalizeGuestName(guestQuery);
  const fixedRooms: number[] = [];
  const demandIndices: number[] = [];

  for (const candidate of allBookings) {
    if (candidate.bookingId === selfBooking.bookingId) continue;
    if (!isActiveBookingStatus(candidate.status)) continue;
    if (normalizeGuestName(candidate.guest) !== needle) continue;

    const demandIdx = demandIndexById.get(candidate.bookingId);
    if (demandIdx !== undefined) {
      demandIndices.push(demandIdx);
    } else if (candidate.room !== null) {
      fixedRooms.push(candidate.room);
    }
  }

  return { fixedRooms, demandIndices };
}

function fixedCompanionPenalty(
  roomNumber: number,
  fixedRooms: readonly number[],
  kind: CompanionKind,
): number {
  if (fixedRooms.length === 0) return 0;
  let best = Infinity;
  for (const partnerRoom of fixedRooms) {
    const pen = companionViolationCost(kind, roomNumber, partnerRoom);
    if (pen < best) {
      best = pen;
      if (best === 0) break;
    }
  }
  return best === Infinity ? 0 : best;
}

function solveHungarianMinCost(cost: number[][], inf: number): number[] {
  const n = cost.length;
  if (n === 0) return [];
  const firstRow = cost[0];
  if (!firstRow) return [];
  const m = firstRow.length;

  const u = new Array<number>(n + 1).fill(0);
  const v = new Array<number>(m + 1).fill(0);
  const p = new Array<number>(m + 1).fill(0);
  const way = new Array<number>(m + 1).fill(0);

  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array<number>(m + 1).fill(inf);
    const used = new Array<boolean>(m + 1).fill(false);

    do {
      used[j0] = true;
      const i0 = p[j0] ?? 0;
      const row = cost[i0 - 1];
      let delta = inf;
      let j1 = 0;
      const ui0 = u[i0] ?? 0;

      for (let j = 1; j <= m; j++) {
        if (used[j]) continue;
        const cell = row?.[j - 1] ?? inf;
        const vj = v[j] ?? 0;
        const cur = cell - ui0 - vj;
        const prevMin = minv[j] ?? inf;
        if (cur < prevMin) {
          minv[j] = cur;
          way[j] = j0;
        }
        const curMin = minv[j] ?? inf;
        if (curMin < delta) {
          delta = curMin;
          j1 = j;
        }
      }

      for (let j = 0; j <= m; j++) {
        if (used[j]) {
          const pj = p[j] ?? 0;
          u[pj] = (u[pj] ?? 0) + delta;
          v[j] = (v[j] ?? 0) - delta;
        } else {
          minv[j] = (minv[j] ?? inf) - delta;
        }
      }

      j0 = j1;
    } while ((p[j0] ?? 0) !== 0);

    do {
      const j1 = way[j0] ?? 0;
      p[j0] = p[j1] ?? 0;
      j0 = j1;
    } while (j0 !== 0);
  }

  const assignment = new Array<number>(n).fill(-1);
  for (let j = 1; j <= m; j++) {
    const rowIdx = p[j] ?? 0;
    if (rowIdx > 0 && rowIdx <= n) {
      assignment[rowIdx - 1] = j - 1;
    }
  }
  return assignment;
}

function isStepFreeRequired(booking: BookingRecord): boolean {
  return booking.stepFree || booking.constraints?.requiresStepFree === true;
}

function effectiveRequiredTier(booking: BookingRecord): RoomType {
  const minTier = booking.constraints?.requiredMinTier ?? null;
  if (minTier && ROOM_TIER_RANK[minTier] > ROOM_TIER_RANK[booking.roomType]) {
    return minTier;
  }
  return booking.roomType;
}

function computeBookingWaitMin(booking: BookingRecord, hotelTimeMin: number): number {
  if (booking.status !== 'arrived' || booking.arrivedAtMin === null) return 0;
  return Math.max(0, hotelTimeMin - booking.arrivedAtMin);
}

function bookingConstraintFitScore(booking: BookingRecord, room: RoomState): number {
  const c = booking.constraints;
  let score = 0;

  if (isStepFreeRequired(booking) && room.floor === 1) score += 400;
  if (!isStepFreeRequired(booking) && room.floor === 1) score -= 120;

  const reqTier = effectiveRequiredTier(booking);
  if (ROOM_TIER_RANK[room.type] >= ROOM_TIER_RANK[reqTier]) {
    const diff = ROOM_TIER_RANK[room.type] - ROOM_TIER_RANK[reqTier];
    if (diff === 0) score += 300;
    else if (diff === 1) score += 80;
    else score += 20;
  } else {
    score -= 250;
  }

  if (room.type === 'family' && reqTier === 'family') score += 250;
  if (room.type === 'double' && reqTier === 'double') score += 100;

  if (c) {
    if (c.preferredRoom !== null && room.room === c.preferredRoom) score += 180;
    if (c.requiredFloor !== null && room.floor === c.requiredFloor) score += 150;
    if (c.forbiddenFloors.includes(room.floor)) score -= 200;
    if (c.minFloor !== null && room.floor < c.minFloor) score -= 150;
    if (c.maxFloor !== null && room.floor > c.maxFloor) score -= 150;
  }

  return score;
}

function roomScarcityTieBreak(room: RoomState): number {
  let score = 0;
  if (room.floor === 1) score += 2;
  if (room.type === 'family') score += 3;
  else if (room.type === 'double') score += 1;
  return score;
}

// ---------------------------------------------------------------------------
// ResourceScheduler
// ---------------------------------------------------------------------------

/**
 * Pure deterministic cleaning and repair resource scheduler.
 *
 * Policy notes:
 * - Blocked rooms (`room.blockedByNotice`) and rooms on `blockedFloors` are
 *   strictly skipped from cleaning even if listed in `priorityCleanRooms`,
 *   until explicitly unblocked by operations/notice execution.
 * - Rooms with `repairActive` or `repairUrgent` are skipped from cleaning for
 *   safety; rooms with non-urgent `repairPending` remain cleanable so cleaning
 *   SLAs do not deadlock behind a long repair backlog.
 */
export class ResourceScheduler {
  planCleaningQueue(input: CleaningQueueInput): CleaningTask[] {
    const blockedFloors = new Set<number>(input.blockedFloors);
    const heldRooms = new Set<number>(input.heldRooms ?? []);
    const priorityIndexByRoom = new Map<number, number>();
    const rawPriorityRooms = input.priorityCleanRooms ?? [];
    for (let i = 0; i < rawPriorityRooms.length; i++) {
      const roomNum = rawPriorityRooms[i];
      if (roomNum !== undefined && !priorityIndexByRoom.has(roomNum)) {
        priorityIndexByRoom.set(roomNum, i);
      }
    }

    // Single source of truth: blocked rooms and blockedFloors are unconditionally excluded
    // even if listed in priorityCleanRooms; live booking reservations are checked via input.bookings.
    const eligibleDirtyRooms = input.rooms.filter((room) => {
      if (input.activeCleanRooms.has(room.room)) return false;
      return canRoomBeCleaned(room, blockedFloors, input.bookings).allowed;
    });

    if (eligibleDirtyRooms.length === 0) {
      return [];
    }

    const availableCleanRooms = input.rooms.filter((room) => room.clean);
    const cleaningEligibilityOpts = {
      blockedFloors,
      heldRooms,
      hotelTimeMin: input.hotelTimeMin,
      bookings: input.bookings,
    };

    const lookaheadWindow = Math.max(
      input.preAssignLeadMinutes ?? DEFAULT_PRE_ASSIGN_LEAD_MIN,
      MIN_CLEAN_LOOKAHEAD_MIN,
      CLEAN_DURATION_MIN,
    );

    const demandBookings = input.bookings
      .filter((b) => {
        if (b.room !== null) return false;
        if (b.status === 'arrived') return true;
        if (b.status === 'upcoming' && b.arrivalTimeMin !== null) {
          return b.arrivalTimeMin <= input.hotelTimeMin + lookaheadWindow;
        }
        return false;
      })
      .sort((a, b) => this.compareDemandBookingOrder(a, b, input.hotelTimeMin));

    // Jointly match waiting/soon-arriving demand against compatible clean rooms and non-notice
    // dirty rooms using the exact same eligibility rules as assignment plus companion-pair
    // feasibility (sameFloorAsGuest / adjacentToGuest against staying/assigned and paired demand
    // bookings), minimizing unassigned bookings, companion violations, and dirty rooms required.
    // Explicit notice-priority rooms are excluded from supply so evacuations are not masked.
    const nonNoticeDirtyRooms = eligibleDirtyRooms.filter((room) => !priorityIndexByRoom.has(room.room));
    const supplyRooms = [...availableCleanRooms, ...nonNoticeDirtyRooms].sort((a, b) => a.room - b.room);
    const demandSolution = this.solveDemandMatching(
      demandBookings,
      supplyRooms,
      input.bookings,
      cleaningEligibilityOpts,
      input.hotelTimeMin,
    );

    const dirtyMatchByRoom = new Map<number, { booking: BookingRecord; fitScore: number }>();
    const deficitBookings: BookingRecord[] = [];
    for (let i = 0; i < demandBookings.length; i++) {
      const booking = demandBookings[i]!;
      const roomIdx = demandSolution[i] ?? -1;
      const matchedRoom = roomIdx >= 0 ? supplyRooms[roomIdx] : undefined;
      if (matchedRoom && matchedRoom.clean) {
        continue;
      }
      deficitBookings.push(booking);
      if (matchedRoom && !matchedRoom.clean) {
        dirtyMatchByRoom.set(matchedRoom.room, {
          booking,
          fitScore: bookingConstraintFitScore(booking, matchedRoom),
        });
      }
    }

    // Preserve reporting of matching notice-priority dirty rooms for deficit bookings (bookingBoost).
    if (deficitBookings.length > 0 && priorityIndexByRoom.size > 0) {
      for (const booking of deficitBookings) {
        for (const room of eligibleDirtyRooms) {
          if (!priorityIndexByRoom.has(room.room) || dirtyMatchByRoom.has(room.room)) continue;
          if (checkRoomMatchesBookingConstraintsForCleaning(room, booking, cleaningEligibilityOpts)) {
            dirtyMatchByRoom.set(room.room, {
              booking,
              fitScore: bookingConstraintFitScore(booking, room),
            });
          }
        }
      }
    }

    // Build CleaningTask entries with strict band separation
    const tasks: CleaningTask[] = eligibleDirtyRooms.map((room) => {
      const slaDeadlineMin = (room.dirtySinceMin ?? input.hotelTimeMin) + CLEAN_SLA_MIN;
      const noticeIdx = priorityIndexByRoom.get(room.room);
      const match = dirtyMatchByRoom.get(room.room);

      if (noticeIdx !== undefined) {
        const orderBoost = Math.max(0, 200 - noticeIdx);
        const scarcityBoost = room.floor === 1 ? 40 : room.type === 'family' ? 30 : 0;
        const bookingBoost = match ? 100 : 0;
        return {
          room: room.room,
          priority: CLEAN_PRIORITY_NOTICE + orderBoost + bookingBoost + scarcityBoost,
          slaDeadlineMin,
          reason: `Notice/relocation priority clean (room ${room.room}, ${room.type}, Floor ${room.floor})`,
          neededByBookingId: match ? match.booking.bookingId : null,
        };
      }

      if (match) {
        const b = match.booking;
        if (b.status === 'arrived') {
          const waitMin = computeBookingWaitMin(b, input.hotelTimeMin);
          const waitBoost = Math.min(200, Math.round(waitMin * 6));
          const fitBoost = Math.max(0, match.fitScore);
          const tags: string[] = [`arrived guest ${b.bookingId} (wait ${waitMin}m)`];
          if (isStepFreeRequired(b) && room.floor === 1) tags.push('Floor 1 step-free');
          if (room.type === 'family') tags.push('family scarcity');
          return {
            room: room.room,
            priority: CLEAN_PRIORITY_ARRIVED_DEFICIT + fitBoost + waitBoost,
            slaDeadlineMin,
            reason: `Needed by ${tags.join(', ')}`,
            neededByBookingId: b.bookingId,
          };
        }

        const etaDelta = b.arrivalTimeMin !== null ? Math.max(0, b.arrivalTimeMin - input.hotelTimeMin) : 0;
        const etaBoost = Math.min(200, Math.max(0, 180 - etaDelta));
        const fitBoost = Math.max(0, match.fitScore);
        const tags: string[] = [`upcoming guest ${b.bookingId} (ETA ${etaDelta}m)`];
        if (isStepFreeRequired(b) && room.floor === 1) tags.push('Floor 1 step-free');
        if (room.type === 'family') tags.push('family scarcity');
        return {
          room: room.room,
          priority: CLEAN_PRIORITY_UPCOMING_DEFICIT + fitBoost + etaBoost,
          slaDeadlineMin,
          reason: `Needed by ${tags.join(', ')}`,
          neededByBookingId: b.bookingId,
        };
      }

      const slaMinutesLeft = slaDeadlineMin - input.hotelTimeMin;
      return {
        room: room.room,
        priority: CLEAN_PRIORITY_SLA_ONLY,
        slaDeadlineMin,
        reason: `4h cleaning SLA queue (${slaMinutesLeft >= 0 ? `${slaMinutesLeft}m left` : `${Math.abs(slaMinutesLeft)}m overdue`})`,
        neededByBookingId: null,
      };
    });

    const roomByNumber = new Map(eligibleDirtyRooms.map((r) => [r.room, r]));
    tasks.sort((a, b) => {
      if (a.priority !== b.priority) return b.priority - a.priority;
      if (a.slaDeadlineMin !== b.slaDeadlineMin) return a.slaDeadlineMin - b.slaDeadlineMin;
      const roomA = roomByNumber.get(a.room);
      const roomB = roomByNumber.get(b.room);
      const scarcityA = roomA ? roomScarcityTieBreak(roomA) : 0;
      const scarcityB = roomB ? roomScarcityTieBreak(roomB) : 0;
      if (scarcityA !== scarcityB) return scarcityB - scarcityA;
      return a.room - b.room;
    });

    return tasks;
  }

  pickCleanDispatches(input: CleaningQueueInput): CleaningTask[] {
    const capacity = Math.max(0, input.effectiveMaxCleaners - input.activeCleanRooms.size);
    if (capacity === 0) return [];
    return this.planCleaningQueue(input).slice(0, capacity);
  }

  planRepairQueue(input: RepairQueueInput): RepairTask[] {
    const roomByNumber = new Map(input.rooms.map((r) => [r.room, r]));
    const merged = new Map<number, RepairTask>();

    const upsert = (incoming: {
      room: number;
      slaDeadlineMin: number;
      urgent: boolean;
      reason: string;
      occupied: boolean;
    }): void => {
      if (input.activeRepairRoom !== null && incoming.room === input.activeRepairRoom) return;
      const liveRoom = roomByNumber.get(incoming.room);
      if (liveRoom?.repairActive) return;

      const occupied = liveRoom !== undefined ? liveRoom.occupiedBy !== null : incoming.occupied;
      const existing = merged.get(incoming.room);

      if (!existing) {
        merged.set(incoming.room, {
          room: incoming.room,
          priority: this.computeRepairPriority(incoming.urgent, occupied),
          slaDeadlineMin: incoming.slaDeadlineMin,
          urgent: incoming.urgent,
          reason: incoming.reason,
          occupied,
        });
        return;
      }

      const urgent = existing.urgent || incoming.urgent;
      const slaDeadlineMin = Math.min(existing.slaDeadlineMin, incoming.slaDeadlineMin);
      let reason = existing.reason;
      if (incoming.urgent && !existing.urgent && incoming.reason.trim().length > 0) {
        reason = incoming.reason;
      } else if (existing.reason.trim().length === 0 && incoming.reason.trim().length > 0) {
        reason = incoming.reason;
      }

      merged.set(incoming.room, {
        room: incoming.room,
        priority: this.computeRepairPriority(urgent, occupied),
        slaDeadlineMin,
        urgent,
        reason,
        occupied,
      });
    };

    for (const task of input.pendingRepairs) {
      const liveRoom = roomByNumber.get(task.room);
      upsert({
        room: task.room,
        slaDeadlineMin: task.slaDeadlineMin,
        urgent: task.urgent || (liveRoom?.repairUrgent ?? false),
        reason: task.reason,
        occupied: task.occupied,
      });
    }

    for (const room of input.rooms) {
      if (!room.repairPending || room.repairActive) continue;
      upsert({
        room: room.room,
        slaDeadlineMin: (room.repairReportedAtMin ?? input.hotelTimeMin) + REPAIR_SLA_MIN,
        urgent: room.repairUrgent,
        reason: room.repairReason ?? (room.repairUrgent ? 'Urgent safety repair' : 'Pending room repair'),
        occupied: room.occupiedBy !== null,
      });
    }

    const tasks = Array.from(merged.values());
    tasks.sort((a, b) => {
      if (a.priority !== b.priority) return b.priority - a.priority;
      if (a.slaDeadlineMin !== b.slaDeadlineMin) return a.slaDeadlineMin - b.slaDeadlineMin;
      if (a.occupied !== b.occupied) return a.occupied ? -1 : 1;
      return a.room - b.room;
    });

    return tasks;
  }

  pickRepairDispatch(input: RepairQueueInput): RepairTask | null {
    if (input.activeRepairRoom !== null || input.effectiveMaxRepairs <= 0) {
      return null;
    }
    return this.planRepairQueue(input)[0] ?? null;
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // Companion-Pair-Aware Demand Matching
  // -------------------------------------------------------------------------

  private solveDemandMatching(
    demandBookings: readonly BookingRecord[],
    supplyRooms: readonly RoomState[],
    allBookings: readonly BookingRecord[],
    cleaningEligibilityOpts: Parameters<typeof checkRoomMatchesBookingConstraintsForCleaning>[2],
    hotelTimeMin: number,
  ): number[] {
    const n = demandBookings.length;
    const m = supplyRooms.length;
    if (n === 0) return [];
    if (m === 0) return new Array<number>(n).fill(-1);

    const demandIndexById = new Map<string, number>();
    for (let i = 0; i < n; i++) {
      demandIndexById.set(demandBookings[i]!.bookingId, i);
    }

    // Ordinal SLA rank across dirty supply rooms so earlier SLAs win deterministically without overflowing.
    const dirtyRoomsBySla = supplyRooms
      .filter((r) => !r.clean)
      .sort((a, b) => {
        const slaA = (a.dirtySinceMin ?? hotelTimeMin) + CLEAN_SLA_MIN;
        const slaB = (b.dirtySinceMin ?? hotelTimeMin) + CLEAN_SLA_MIN;
        return slaA - slaB || a.room - b.room;
      });
    const dirtySlaRankByRoom = new Map<number, number>();
    for (let i = 0; i < dirtyRoomsBySla.length; i++) {
      dirtySlaRankByRoom.set(dirtyRoomsBySla[i]!.room, i);
    }

    const unassignedCost = new Array<number>(n);
    const outgoingEdges: DemandCompanionEdge[][] = Array.from({ length: n }, () => []);
    const incomingEdges: DemandCompanionEdge[][] = Array.from({ length: n }, () => []);
    const fixedAdjByBooking: number[][] = Array.from({ length: n }, () => []);
    const fixedSameFloorByBooking: number[][] = Array.from({ length: n }, () => []);

    for (let i = 0; i < n; i++) {
      const b = demandBookings[i]!;
      if (b.status === 'arrived') {
        const waitMin = computeBookingWaitMin(b, hotelTimeMin);
        unassignedCost[i] =
          DEMAND_UNASSIGNED_ARRIVED_BASE + Math.min(1_000, waitMin) * DEMAND_UNASSIGNED_ARRIVED_WAIT_STEP;
      } else {
        const etaDelta = b.arrivalTimeMin !== null ? Math.max(0, b.arrivalTimeMin - hotelTimeMin) : 0;
        unassignedCost[i] =
          DEMAND_UNASSIGNED_UPCOMING_BASE + Math.max(0, 180 - etaDelta) * DEMAND_UNASSIGNED_UPCOMING_ETA_STEP;
      }

      if (!b.constraints || !isSecondaryConstraintEnforced(b, hotelTimeMin)) continue;

      const adjTargets = resolveDemandCompanionTargets(
        b,
        b.constraints.adjacentToGuest,
        demandIndexById,
        allBookings,
      );
      if (adjTargets.fixedRooms.length > 0) {
        fixedAdjByBooking[i] = adjTargets.fixedRooms;
      } else {
        for (const target of adjTargets.demandIndices) {
          const edge: DemandCompanionEdge = { source: i, target, kind: 'adjacent' };
          outgoingEdges[i]!.push(edge);
          incomingEdges[target]!.push(edge);
        }
      }

      const sameTargets = resolveDemandCompanionTargets(
        b,
        b.constraints.sameFloorAsGuest,
        demandIndexById,
        allBookings,
      );
      if (sameTargets.fixedRooms.length > 0) {
        fixedSameFloorByBooking[i] = sameTargets.fixedRooms;
      } else {
        for (const target of sameTargets.demandIndices) {
          const edge: DemandCompanionEdge = { source: i, target, kind: 'sameFloor' };
          outgoingEdges[i]!.push(edge);
          incomingEdges[target]!.push(edge);
        }
      }
    }

    const candidates: DemandCandidate[][] = [];
    const unaryCostByCell: number[][] = [];
    const unaryMatrix: number[][] = [];

    for (let i = 0; i < n; i++) {
      const b = demandBookings[i]!;
      const rowCands: DemandCandidate[] = [];
      const rowLookup = new Array<number>(m).fill(DEMAND_HUNGARIAN_INF);
      const rowMatrix = new Array<number>(m + n).fill(DEMAND_HUNGARIAN_INF);
      rowMatrix[m + i] = unassignedCost[i]!;
      const urgencyDirtyPenalty = Math.max(0, 20 - Math.min(20, i)) * DEMAND_URGENCY_DIRTY_STEP;

      for (let j = 0; j < m; j++) {
        const room = supplyRooms[j]!;
        if (!checkRoomMatchesBookingConstraintsForCleaning(room, b, cleaningEligibilityOpts)) {
          continue;
        }
        const fit = Math.max(
          DEMAND_FIT_MIN,
          Math.min(DEMAND_FIT_MAX, bookingConstraintFitScore(b, room)),
        );
        const fitCost = (DEMAND_FIT_MAX - fit) * DEMAND_FIT_STEP;
        const dirtyPenalty = room.clean
          ? 0
          : DEMAND_DIRTY_ROOM_COST +
            (dirtySlaRankByRoom.get(room.room) ?? 0) * DEMAND_SLA_STEP +
            urgencyDirtyPenalty;
        const fixedPenalty =
          fixedCompanionPenalty(room.room, fixedAdjByBooking[i]!, 'adjacent') +
          fixedCompanionPenalty(room.room, fixedSameFloorByBooking[i]!, 'sameFloor');
        const cost = fixedPenalty + dirtyPenalty + fitCost + j;

        rowCands.push({ roomIdx: j, unaryCost: cost });
        rowLookup[j] = cost;
        rowMatrix[j] = cost;
      }

      rowCands.sort((a, bCand) => a.unaryCost - bCand.unaryCost || a.roomIdx - bCand.roomIdx);
      candidates.push(rowCands);
      unaryCostByCell.push(rowLookup);
      unaryMatrix.push(rowMatrix);
    }

    const roomNumbers = supplyRooms.map((r) => r.room);
    const evaluateSolution = (sol: readonly number[]): number => {
      let total = 0;
      const used = new Set<number>();
      for (let i = 0; i < n; i++) {
        const rIdx = sol[i] ?? -1;
        if (rIdx < 0) {
          total += unassignedCost[i]!;
          continue;
        }
        if (used.has(rIdx)) return DEMAND_HUNGARIAN_INF;
        const cell = unaryCostByCell[i]?.[rIdx] ?? DEMAND_HUNGARIAN_INF;
        if (cell >= DEMAND_HUNGARIAN_INF) return DEMAND_HUNGARIAN_INF;
        used.add(rIdx);
        total += cell;
        const myRoom = roomNumbers[rIdx]!;
        for (const edge of outgoingEdges[i]!) {
          const tIdx = sol[edge.target] ?? -1;
          if (tIdx >= 0) {
            total += companionViolationCost(edge.kind, myRoom, roomNumbers[tIdx]!);
          }
        }
      }
      return total;
    };

    const solveUncoupledHungarian = (
      bookingIndices: readonly number[],
      availableRoomIndices: readonly number[],
    ): { assignment: Map<number, number>; cost: number } => {
      const remN = bookingIndices.length;
      const remM = availableRoomIndices.length;
      const assignment = new Map<number, number>();
      if (remN === 0) return { assignment, cost: 0 };

      const matrix: number[][] = [];
      for (let r = 0; r < remN; r++) {
        const bIdx = bookingIndices[r]!;
        const row = new Array<number>(remM + remN).fill(DEMAND_HUNGARIAN_INF);
        row[remM + r] = unassignedCost[bIdx]!;
        const lookup = unaryCostByCell[bIdx]!;
        for (let c = 0; c < remM; c++) {
          row[c] = lookup[availableRoomIndices[c]!]!;
        }
        matrix.push(row);
      }

      const raw = solveHungarianMinCost(matrix, DEMAND_HUNGARIAN_INF);
      let cost = 0;
      for (let r = 0; r < remN; r++) {
        const bIdx = bookingIndices[r]!;
        const col = raw[r] ?? remM + r;
        const cell = matrix[r]?.[col] ?? unassignedCost[bIdx]!;
        if (col >= 0 && col < remM && cell < DEMAND_HUNGARIAN_INF) {
          assignment.set(bIdx, availableRoomIndices[col]!);
          cost += cell;
        } else {
          assignment.set(bIdx, -1);
          cost += unassignedCost[bIdx]!;
        }
      }
      return { assignment, cost };
    };

    // 1. Fast Hungarian warm-start on unary costs (proves global optimality immediately if no edges violated).
    const rawHung = solveHungarianMinCost(unaryMatrix, DEMAND_HUNGARIAN_INF);
    const hungSol = new Array<number>(n).fill(-1);
    let hungUnaryTotal = 0;
    for (let i = 0; i < n; i++) {
      const col = rawHung[i] ?? m + i;
      const cell = unaryMatrix[i]?.[col] ?? unassignedCost[i]!;
      if (col >= 0 && col < m && cell < DEMAND_HUNGARIAN_INF) {
        hungSol[i] = col;
        hungUnaryTotal += cell;
      } else {
        hungUnaryTotal += unassignedCost[i]!;
      }
    }

    const hasAnyInterBookingEdge = outgoingEdges.some((list) => list.length > 0);
    if (!hasAnyInterBookingEdge) {
      return hungSol;
    }

    const hungTrueTotal = evaluateSolution(hungSol);
    if (hungTrueTotal === hungUnaryTotal) {
      return hungSol;
    }

    let bestSol = hungSol;
    let bestCost = hungTrueTotal;

    // 2. Partition into coupled bookings (components of size >= 2) followed by uncoupled singletons.
    const isCoupled = new Array<boolean>(n).fill(false);
    for (let i = 0; i < n; i++) {
      if (outgoingEdges[i]!.length > 0 || incomingEdges[i]!.length > 0) {
        isCoupled[i] = true;
      }
    }

    const order: number[] = [];
    const visited = new Array<boolean>(n).fill(false);
    for (let start = 0; start < n; start++) {
      if (!isCoupled[start] || visited[start]) continue;
      const queue: number[] = [start];
      visited[start] = true;
      while (queue.length > 0) {
        const cur = queue.shift()!;
        order.push(cur);
        for (const edge of outgoingEdges[cur]!) {
          if (!visited[edge.target]) {
            visited[edge.target] = true;
            queue.push(edge.target);
          }
        }
        for (const edge of incomingEdges[cur]!) {
          if (!visited[edge.source]) {
            visited[edge.source] = true;
            queue.push(edge.source);
          }
        }
      }
    }
    const coupledCount = order.length;
    const uncoupledIndices: number[] = [];
    for (let i = 0; i < n; i++) {
      if (!isCoupled[i]) {
        uncoupledIndices.push(i);
        order.push(i);
      }
    }

    // 3. Pair-aware greedy warm-start for coupled bookings + exact Hungarian for uncoupled tail.
    const greedySol = new Array<number>(n).fill(-1);
    const greedyUsed = new Array<boolean>(m).fill(false);
    const pairCostAgainstPlaced = (
      bIdx: number,
      roomIdx: number,
      placed: readonly number[],
    ): number => {
      let cost = 0;
      const myRoom = roomNumbers[roomIdx]!;
      for (const edge of outgoingEdges[bIdx]!) {
        const otherRoomIdx = placed[edge.target] ?? -1;
        if (otherRoomIdx >= 0) {
          cost += companionViolationCost(edge.kind, myRoom, roomNumbers[otherRoomIdx]!);
        }
      }
      for (const edge of incomingEdges[bIdx]!) {
        const otherRoomIdx = placed[edge.source] ?? -1;
        if (otherRoomIdx >= 0) {
          cost += companionViolationCost(edge.kind, roomNumbers[otherRoomIdx]!, myRoom);
        }
      }
      return cost;
    };
    const directEdgeCost = (
      aIdx: number,
      aRoomIdx: number,
      bIdx: number,
      bRoomIdx: number,
    ): number => {
      let cost = 0;
      const roomA = roomNumbers[aRoomIdx]!;
      const roomB = roomNumbers[bRoomIdx]!;
      for (const edge of outgoingEdges[aIdx]!) {
        if (edge.target === bIdx) {
          cost += companionViolationCost(edge.kind, roomA, roomB);
        }
      }
      for (const edge of outgoingEdges[bIdx]!) {
        if (edge.target === aIdx) {
          cost += companionViolationCost(edge.kind, roomB, roomA);
        }
      }
      return cost;
    };

    const greedyPlaced = new Array<boolean>(n).fill(false);
    for (let pos = 0; pos < coupledCount; pos++) {
      const aIdx = order[pos]!;
      if (greedyPlaced[aIdx]) continue;

      let partnerIdx = -1;
      for (const edge of outgoingEdges[aIdx]!) {
        if (!greedyPlaced[edge.target]) {
          partnerIdx = edge.target;
          break;
        }
      }
      if (partnerIdx < 0) {
        for (const edge of incomingEdges[aIdx]!) {
          if (!greedyPlaced[edge.source]) {
            partnerIdx = edge.source;
            break;
          }
        }
      }

      if (partnerIdx >= 0) {
        let bestPairCost = unassignedCost[aIdx]! + unassignedCost[partnerIdx]!;
        let bestA = -1;
        let bestB = -1;
        const candsA = candidates[aIdx]!;
        const candsB = candidates[partnerIdx]!;

        for (const ca of candsA) {
          if (greedyUsed[ca.roomIdx]) continue;
          const costA = ca.unaryCost + pairCostAgainstPlaced(aIdx, ca.roomIdx, greedySol);
          for (const cb of candsB) {
            if (greedyUsed[cb.roomIdx] || cb.roomIdx === ca.roomIdx) continue;
            const costB = cb.unaryCost + pairCostAgainstPlaced(partnerIdx, cb.roomIdx, greedySol);
            const total = costA + costB + directEdgeCost(aIdx, ca.roomIdx, partnerIdx, cb.roomIdx);
            if (total < bestPairCost) {
              bestPairCost = total;
              bestA = ca.roomIdx;
              bestB = cb.roomIdx;
            }
          }
        }

        if (bestA >= 0 && bestB >= 0) {
          greedySol[aIdx] = bestA;
          greedySol[partnerIdx] = bestB;
          greedyUsed[bestA] = true;
          greedyUsed[bestB] = true;
          greedyPlaced[aIdx] = true;
          greedyPlaced[partnerIdx] = true;
          continue;
        }
      }

      let bestSingleCost = unassignedCost[aIdx]!;
      let bestSingle = -1;
      for (const cand of candidates[aIdx]!) {
        if (greedyUsed[cand.roomIdx]) continue;
        const total = cand.unaryCost + pairCostAgainstPlaced(aIdx, cand.roomIdx, greedySol);
        if (total < bestSingleCost) {
          bestSingleCost = total;
          bestSingle = cand.roomIdx;
        }
      }
      greedySol[aIdx] = bestSingle;
      if (bestSingle >= 0) greedyUsed[bestSingle] = true;
      greedyPlaced[aIdx] = true;
    }

    const greedyAvailRooms: number[] = [];
    for (let j = 0; j < m; j++) {
      if (!greedyUsed[j]) greedyAvailRooms.push(j);
    }
    const greedyTail = solveUncoupledHungarian(uncoupledIndices, greedyAvailRooms);
    for (const [bIdx, rIdx] of greedyTail.assignment) {
      greedySol[bIdx] = rIdx;
    }
    const greedyCost = evaluateSolution(greedySol);
    if (greedyCost < bestCost) {
      bestCost = greedyCost;
      bestSol = greedySol;
    }

    // 4. Exact branch-and-bound over coupled bookings, finishing each surviving leaf via Hungarian.
    const current = new Array<number>(n).fill(-1);
    const usedRoom = new Array<boolean>(m).fill(false);
    const minRemainingSuffix = new Array<number>(n + 1).fill(0);
    for (let k = n - 1; k >= 0; k--) {
      const idx = order[k]!;
      const bestCand = candidates[idx]![0];
      const floorCost = bestCand
        ? Math.min(bestCand.unaryCost, unassignedCost[idx]!)
        : unassignedCost[idx]!;
      minRemainingSuffix[k] = minRemainingSuffix[k + 1]! + floorCost;
    }

    let nodesVisited = 0;
    const deadlineMs = performance.now() + DEMAND_MAX_BNB_TIME_MS;
    let hitCutoff = false;

    const dfs = (depth: number, currentCost: number): void => {
      if (hitCutoff) return;
      nodesVisited++;
      if (
        nodesVisited > DEMAND_MAX_BNB_NODES ||
        ((nodesVisited & 255) === 0 && performance.now() > deadlineMs)
      ) {
        hitCutoff = true;
        return;
      }

      if (depth === coupledCount) {
        if (uncoupledIndices.length === 0) {
          if (currentCost < bestCost) {
            bestCost = currentCost;
            bestSol = current.slice();
          }
          return;
        }
        const availRooms: number[] = [];
        for (let j = 0; j < m; j++) {
          if (!usedRoom[j]) availRooms.push(j);
        }
        const tail = solveUncoupledHungarian(uncoupledIndices, availRooms);
        const total = currentCost + tail.cost;
        if (total < bestCost) {
          bestCost = total;
          const nextSol = current.slice();
          for (const [bIdx, rIdx] of tail.assignment) {
            nextSol[bIdx] = rIdx;
          }
          bestSol = nextSol;
        }
        return;
      }

      if (currentCost + minRemainingSuffix[depth]! >= bestCost) {
        return;
      }

      // Admissible pair-aware lower bound across remaining bookings.
      let dynamicLB = 0;
      for (let k = depth; k < n; k++) {
        const remIdx = order[k]!;
        const remCands = candidates[remIdx]!;
        let minAvail = unassignedCost[remIdx]!;
        for (let c = 0; c < remCands.length; c++) {
          const cand = remCands[c]!;
          if (usedRoom[cand.roomIdx]) continue;
          if (cand.unaryCost >= minAvail) break;
          const pc = k < coupledCount ? pairCostAgainstPlaced(remIdx, cand.roomIdx, current) : 0;
          const totalEst = cand.unaryCost + pc;
          if (totalEst < minAvail) minAvail = totalEst;
          if (pc === 0) break;
        }
        dynamicLB += minAvail;
        if (currentCost + dynamicLB >= bestCost) {
          return;
        }
      }

      const bIdx = order[depth]!;
      const cands = candidates[bIdx]!;
      const scored: Array<{ roomIdx: number; incCost: number }> = [];
      for (const cand of cands) {
        if (usedRoom[cand.roomIdx]) continue;
        const incCost = cand.unaryCost + pairCostAgainstPlaced(bIdx, cand.roomIdx, current);
        if (currentCost + incCost + minRemainingSuffix[depth + 1]! >= bestCost) continue;
        scored.push({ roomIdx: cand.roomIdx, incCost });
      }
      scored.sort((a, b) => a.incCost - b.incCost || a.roomIdx - b.roomIdx);

      for (const item of scored) {
        if (hitCutoff) break;
        const nextCost = currentCost + item.incCost;
        if (nextCost + minRemainingSuffix[depth + 1]! >= bestCost) break;
        usedRoom[item.roomIdx] = true;
        current[bIdx] = item.roomIdx;
        dfs(depth + 1, nextCost);
        current[bIdx] = -1;
        usedRoom[item.roomIdx] = false;
      }

      if (!hitCutoff) {
        const leaveCost = currentCost + unassignedCost[bIdx]!;
        if (leaveCost + minRemainingSuffix[depth + 1]! < bestCost) {
          current[bIdx] = -1;
          dfs(depth + 1, leaveCost);
        }
      }
    };

    dfs(0, 0);
    return bestSol;
  }

  private computeRepairPriority(urgent: boolean, occupied: boolean): number {
    if (urgent) return REPAIR_PRIORITY_URGENT;
    if (occupied) return REPAIR_PRIORITY_OCCUPIED;
    return REPAIR_PRIORITY_VACANT;
  }

  private compareDemandBookingOrder(a: BookingRecord, b: BookingRecord, hotelTimeMin: number): number {
    const aArrived = a.status === 'arrived' ? 0 : 1;
    const bArrived = b.status === 'arrived' ? 0 : 1;
    if (aArrived !== bArrived) return aArrived - bArrived;

    if (a.status === 'arrived' && b.status === 'arrived') {
      const aWait = computeBookingWaitMin(a, hotelTimeMin);
      const bWait = computeBookingWaitMin(b, hotelTimeMin);
      if (aWait !== bWait) return bWait - aWait;
    }

    const aStep = isStepFreeRequired(a) ? 0 : 1;
    const bStep = isStepFreeRequired(b) ? 0 : 1;
    if (aStep !== bStep) return aStep - bStep;

    const aTier = ROOM_TIER_RANK[effectiveRequiredTier(a)];
    const bTier = ROOM_TIER_RANK[effectiveRequiredTier(b)];
    if (aTier !== bTier) return bTier - aTier;

    const aArr = a.arrivalTimeMin ?? Number.MAX_SAFE_INTEGER;
    const bArr = b.arrivalTimeMin ?? Number.MAX_SAFE_INTEGER;
    if (aArr !== bArr) return aArr - bArr;

    return a.bookingId.localeCompare(b.bookingId);
  }
}
