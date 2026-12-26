import {
  CLEAN_DURATION_MIN,
  ROOM_TIER_RANK,
  type AssignmentDecision,
  type BookingConstraints,
  type BookingRecord,
  type NoticeRelocationFloorOverrides,
  type RelocationPlan,
  type RoomState,
  type RoomType,
} from '../types/contracts.js';
import {
  HELD_FALLBACK_MIN_WAIT_MIN,
  SECONDARY_RELAX_MIN_WAIT_MIN,
  canRoomBeCleaned,
  checkRoomAssignmentEligibility,
  isRoomHardBlocked,
  isRoomReservedByOther,
} from '../api/eligibility.js';

// ---------------------------------------------------------------------------
// Public Inputs
// ---------------------------------------------------------------------------

export interface SolverStateInput {
  rooms: RoomState[];
  bookings: BookingRecord[];
  hotelTimeMin: number;
  blockedFloors: number[];
  heldRooms: number[];
  preAssignLeadMinutes: number;
}

export interface NoticeRelocationInput {
  rooms: RoomState[];
  bookings: BookingRecord[];
  affectedBookingIds: string[];
  hotelTimeMin: number;
  blockedFloors: number[];
  blockedRooms?: number[];
  heldRooms?: number[];
  requiredFloorByBookingId?: NoticeRelocationFloorOverrides;
}

// ---------------------------------------------------------------------------
// Constants & Tuning Weights
// ---------------------------------------------------------------------------

const LOOKAHEAD_WINDOW_MIN = 180;
const HUNGARIAN_INF = 1e12;
const MAX_BNB_NODES = 50_000;
const MAX_BNB_TIME_MS = 3.5;
const SEARCH_CUTOFF_TAG = 'search_cutoff_fallback';

// Unassigned penalties (strictly dominate all valid assignment penalties)
const UNASSIGNED_ARRIVED_HIGH = 1_000_000;
const UNASSIGNED_ARRIVED_MID = 500_000;
const UNASSIGNED_ARRIVED_LOW = 200_000;
const UNASSIGNED_UPCOMING = 100_000;
const UNASSIGNED_RELOCATION = 1_000_000;

// Fallback penalties
const HELD_ROOM_FALLBACK_PENALTY = 40_000;
const REPAIR_PENDING_PENALTY = 15_000;

// Hard-preferred / secondary comment constraint penalties (relaxed only when allowed)
const FORBIDDEN_FLOOR_PENALTY = 6_000;
const REQUIRED_FLOOR_PENALTY = 5_000;
const REQUIRED_MIN_TIER_BASE_PENALTY = 4_000;
const REQUIRED_MIN_TIER_STEP_PENALTY = 500;
const FLOOR_BOUND_BASE_PENALTY = 3_500;
const FLOOR_BOUND_STEP_PENALTY = 250;
const ADJACENT_DIFF_FLOOR_PENALTY = 3_000;
const ADJACENT_SAME_FLOOR_FAR_PENALTY = 1_800;
const SAME_FLOOR_VIOLATION_PENALTY = 2_400;

// Soft preference penalties
const PREFERRED_ROOM_MISS_PENALTY = 220;
const QUIET_ADJACENT_NOISE_PENALTY = 500;
const QUIET_SAME_FLOOR_NOISE_PENALTY = 300;
const LOOKAHEAD_COMPANION_NO_ADJ_PENALTY = 200;
const LOOKAHEAD_COMPANION_DIRTY_ADJ_PENALTY = 80;
const LOOKAHEAD_COMPANION_NO_SAME_FLOOR_PENALTY = 150;
const LOOKAHEAD_COMPANION_DIRTY_SAME_FLOOR_PENALTY = 60;

// Scarcity & tier preservation penalties
const FLOOR1_NON_STEP_FREE_BASE = 200;
const FLOOR1_LOW_SUPPLY_EXTRA = 100;
const FLOOR1_STEP_FREE_SHORTAGE_EXTRA = 3_300;
const UPGRADE_SINGLE_TO_DOUBLE = 60;
const UPGRADE_DOUBLE_TO_FAMILY = 100;
const UPGRADE_SINGLE_TO_FAMILY = 220;
const DOUBLE_SCARCITY_EXTRA = 450;
const FAMILY_SCARCITY_EXTRA = 650;

const QUIET_ELEVATOR_UNIT_PENALTY: Record<number, number> = {
  1: 35,
  2: 10,
  3: 0,
  4: 0,
  5: 0,
};

const AWAY_FROM_ELEVATOR_UNIT_PENALTY: Record<number, number> = {
  1: 140,
  2: 70,
  3: 5,
  4: 5,
  5: 0,
};

const NEAR_ELEVATOR_UNIT_PENALTY: Record<number, number> = {
  1: 0,
  2: 20,
  3: 80,
  4: 130,
  5: 180,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function normalizeGuestName(name: string): string {
  return name.trim().toLowerCase();
}

function isActiveStatus(status: BookingRecord['status']): boolean {
  return status === 'upcoming' || status === 'arrived' || status === 'staying';
}

function isStepFreeRequired(booking: BookingRecord): boolean {
  return booking.stepFree || booking.constraints?.requiresStepFree === true;
}

function isNoisyFamilyBooking(booking: BookingRecord): boolean {
  return booking.children > 0 || booking.roomType === 'family';
}

function areRoomsAdjacent(roomA: number, roomB: number): boolean {
  return Math.floor(roomA / 100) === Math.floor(roomB / 100) && Math.abs(roomA - roomB) === 1;
}

function areRoomsSameFloor(roomA: number, roomB: number): boolean {
  return Math.floor(roomA / 100) === Math.floor(roomB / 100);
}

function roomUnit(room: number): number {
  return room % 10;
}

function effectiveRequiredTier(booking: BookingRecord): RoomType {
  const minTier = booking.constraints?.requiredMinTier ?? null;
  if (minTier && ROOM_TIER_RANK[minTier] > ROOM_TIER_RANK[booking.roomType]) {
    return minTier;
  }
  return booking.roomType;
}

function computeWaitMin(booking: BookingRecord, hotelTimeMin: number): number {
  if (booking.status !== 'arrived' || booking.arrivedAtMin === null) return 0;
  return Math.max(0, hotelTimeMin - booking.arrivedAtMin);
}

function upgradeBasePenalty(bookedType: RoomType, roomType: RoomType, requiredMinTier: RoomType | null): number {
  const bookedRank = ROOM_TIER_RANK[bookedType];
  const minRank = requiredMinTier ? Math.max(bookedRank, ROOM_TIER_RANK[requiredMinTier]) : bookedRank;
  const roomRank = ROOM_TIER_RANK[roomType];
  const diff = roomRank - minRank;
  if (diff <= 0) return 0;
  if (minRank === 1 && roomRank === 2) return UPGRADE_SINGLE_TO_DOUBLE;
  if (minRank === 2 && roomRank === 3) return UPGRADE_DOUBLE_TO_FAMILY;
  return UPGRADE_SINGLE_TO_FAMILY;
}

function isQuietRequested(booking: BookingRecord): boolean {
  return booking.constraints?.quiet === true;
}

function normalizeHardRequiredFloor(
  overrides: NoticeRelocationFloorOverrides | undefined,
  bookingId: string,
): number | null {
  if (!overrides || !Object.prototype.hasOwnProperty.call(overrides, bookingId)) {
    return null;
  }
  const value = overrides[bookingId];
  return typeof value === 'number' && Number.isInteger(value) ? value : null;
}

function emptyConstraints(): BookingConstraints {
  return {
    requiredFloor: null,
    minFloor: null,
    maxFloor: null,
    forbiddenFloors: [],
    preferredRoom: null,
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
    notes: '',
    source: 'none',
    rawCommentHash: '',
  };
}

interface CompanionTarget {
  fixedRooms: number[];
  batchIndices: number[];
  lookaheadPartners: BookingRecord[];
}

interface ScarcityDemand {
  stepFreeLookahead: number;
  stepFreeLookaheadByTier: Record<RoomType, number>;
  doubleLookahead: number;
  familyLookahead: number;
  initialCleanF1: number;
  initialCleanF1ByTier: Record<RoomType, number>;
  initialCleanDouble: number;
  initialCleanFamily: number;
}

interface ScarcityState {
  remCleanF1: number;
  remCleanF1Single: number;
  remCleanF1Double: number;
  remCleanF1Family: number;
  remCleanDouble: number;
  remCleanFamily: number;
  usedNonStepFreeF1: number;
  usedNonStepFreeF1Single: number;
  usedNonStepFreeF1Double: number;
  usedNonStepFreeF1Family: number;
  usedUnnecessaryDouble: number;
  usedUnnecessaryFamily: number;
}

function createInitialScarcityState(scarcity: ScarcityDemand): ScarcityState {
  return {
    remCleanF1: scarcity.initialCleanF1,
    remCleanF1Single: scarcity.initialCleanF1ByTier.single,
    remCleanF1Double: scarcity.initialCleanF1ByTier.double,
    remCleanF1Family: scarcity.initialCleanF1ByTier.family,
    remCleanDouble: scarcity.initialCleanDouble,
    remCleanFamily: scarcity.initialCleanFamily,
    usedNonStepFreeF1: 0,
    usedNonStepFreeF1Single: 0,
    usedNonStepFreeF1Double: 0,
    usedNonStepFreeF1Family: 0,
    usedUnnecessaryDouble: 0,
    usedUnnecessaryFamily: 0,
  };
}

function computeScarcityPenalty(scarcity: ScarcityDemand, state: ScarcityState): number {
  let penalty = 0;

  // Floor 1 low-supply buffer (order-independent)
  if (state.usedNonStepFreeF1 > 0) {
    const lowSupplyCount = Math.max(0, 2 - state.remCleanF1);
    penalty += Math.min(state.usedNonStepFreeF1, lowSupplyCount) * FLOOR1_LOW_SUPPLY_EXTRA;

    const totalF1Shortfall = Math.max(0, scarcity.stepFreeLookahead - state.remCleanF1);
    const tierF1Shortfall =
      Math.min(
        state.usedNonStepFreeF1Single,
        Math.max(0, scarcity.stepFreeLookaheadByTier.single - state.remCleanF1Single),
      ) +
      Math.min(
        state.usedNonStepFreeF1Double,
        Math.max(0, scarcity.stepFreeLookaheadByTier.double - state.remCleanF1Double),
      ) +
      Math.min(
        state.usedNonStepFreeF1Family,
        Math.max(0, scarcity.stepFreeLookaheadByTier.family - state.remCleanF1Family),
      );
    const effectiveShortfall = Math.min(
      state.usedNonStepFreeF1,
      Math.max(totalF1Shortfall, tierF1Shortfall),
    );
    penalty += effectiveShortfall * FLOOR1_STEP_FREE_SHORTAGE_EXTRA;
  }

  // Double / Family upgrade scarcity (order-independent)
  if (state.usedUnnecessaryDouble > 0) {
    const doubleShortfall = Math.max(0, scarcity.doubleLookahead - state.remCleanDouble);
    penalty += Math.min(state.usedUnnecessaryDouble, doubleShortfall) * DOUBLE_SCARCITY_EXTRA;
  }
  if (state.usedUnnecessaryFamily > 0) {
    const familyShortfall = Math.max(0, scarcity.familyLookahead - state.remCleanFamily);
    penalty += Math.min(state.usedUnnecessaryFamily, familyShortfall) * FAMILY_SCARCITY_EXTRA;
  }

  return penalty;
}

function advanceScarcityState(
  state: ScarcityState,
  ctx: BatchBookingContext,
  room: RoomState,
  isHeldFallback: boolean,
): ScarcityState {
  if (isHeldFallback || room.repairPending) {
    return state;
  }
  const requiredRank = ROOM_TIER_RANK[effectiveRequiredTier(ctx.booking)];
  const roomRank = ROOM_TIER_RANK[room.type];
  const isUnnecessaryUpgrade = roomRank > requiredRank;
  const isNonStepFreeF1 = !ctx.stepFree && room.floor === 1;

  return {
    remCleanF1: room.floor === 1 ? state.remCleanF1 - 1 : state.remCleanF1,
    remCleanF1Single: room.floor === 1 && room.type === 'single' ? state.remCleanF1Single - 1 : state.remCleanF1Single,
    remCleanF1Double: room.floor === 1 && room.type === 'double' ? state.remCleanF1Double - 1 : state.remCleanF1Double,
    remCleanF1Family: room.floor === 1 && room.type === 'family' ? state.remCleanF1Family - 1 : state.remCleanF1Family,
    remCleanDouble: room.type === 'double' ? state.remCleanDouble - 1 : state.remCleanDouble,
    remCleanFamily: room.type === 'family' ? state.remCleanFamily - 1 : state.remCleanFamily,
    usedNonStepFreeF1: isNonStepFreeF1 ? state.usedNonStepFreeF1 + 1 : state.usedNonStepFreeF1,
    usedNonStepFreeF1Single:
      isNonStepFreeF1 && room.type === 'single'
        ? state.usedNonStepFreeF1Single + 1
        : state.usedNonStepFreeF1Single,
    usedNonStepFreeF1Double:
      isNonStepFreeF1 && room.type === 'double'
        ? state.usedNonStepFreeF1Double + 1
        : state.usedNonStepFreeF1Double,
    usedNonStepFreeF1Family:
      isNonStepFreeF1 && room.type === 'family'
        ? state.usedNonStepFreeF1Family + 1
        : state.usedNonStepFreeF1Family,
    usedUnnecessaryDouble:
      isUnnecessaryUpgrade && room.type === 'double'
        ? state.usedUnnecessaryDouble + 1
        : state.usedUnnecessaryDouble,
    usedUnnecessaryFamily:
      isUnnecessaryUpgrade && room.type === 'family'
        ? state.usedUnnecessaryFamily + 1
        : state.usedUnnecessaryFamily,
  };
}

interface BatchBookingContext {
  booking: BookingRecord;
  waitMin: number;
  stepFree: boolean;
  hardRequiredFloor: number | null;
  noisy: boolean;
  quiet: boolean;
  constraints: BookingConstraints;
  allowSecondaryRelaxation: boolean;
  allowHeldFallback: boolean;
  unassignedPenalty: number;
  isMove: boolean;
  oldFloor: number | null;
  adjTargets: CompanionTarget;
  sameFloorTargets: CompanionTarget;
  hasAnyBatchCoupling: boolean;
  isUnnecessaryDoubleUpgradeIf: boolean;
  isUnnecessaryFamilyUpgradeIf: boolean;
}

interface SolverCandidate {
  room: RoomState;
  roomIdx: number;
  unaryCost: number;
  isHeldFallback: boolean;
}

interface FixedOccupancyInfo {
  room: number;
  floor: number;
  noisy: boolean;
  quiet: boolean;
}

interface LookaheadContext {
  allRooms: readonly RoomState[];
  allBookings: readonly BookingRecord[];
  lookaheadBookings: readonly BookingRecord[];
  blockedFloors: Set<number>;
  blockedRooms: Set<number>;
  heldRooms: Set<number>;
  hotelTimeMin: number;
  batchEligibleByIndex: Set<number>[];
  batchContexts: readonly BatchBookingContext[];
  lookaheadPoolCache: Map<string, Set<number>>;
}

interface MatchResult {
  solution: number[];
  hitCutoff: boolean;
}

interface PreparedProblem {
  batch: BatchBookingContext[];
  rooms: RoomState[];
  candidates: SolverCandidate[][];
  unaryMatrix: number[][];
  fixedOccupants: FixedOccupancyInfo[];
  scarcity: ScarcityDemand;
  isRelocation: boolean;
}

interface EvaluatedConstraintOutcome {
  satisfied: string[];
  relaxed: string[];
  usedHeldFallback: boolean;
  usedRepairPending: boolean;
}

// ---------------------------------------------------------------------------
// Exact Hungarian Algorithm (minimizes rectangular cost matrix, n <= m)
// ---------------------------------------------------------------------------

function solveHungarian(cost: number[][]): number[] {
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
    const minv = new Array<number>(m + 1).fill(HUNGARIAN_INF);
    const used = new Array<boolean>(m + 1).fill(false);

    do {
      used[j0] = true;
      const i0 = p[j0] ?? 0;
      const row = cost[i0 - 1];
      let delta = HUNGARIAN_INF;
      let j1 = 0;
      const ui0 = u[i0] ?? 0;

      for (let j = 1; j <= m; j++) {
        if (used[j]) continue;
        const cell = row?.[j - 1] ?? HUNGARIAN_INF;
        const vj = v[j] ?? 0;
        const cur = cell - ui0 - vj;
        const prevMin = minv[j] ?? HUNGARIAN_INF;
        if (cur < prevMin) {
          minv[j] = cur;
          way[j] = j0;
        }
        const curMin = minv[j] ?? HUNGARIAN_INF;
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
          minv[j] = (minv[j] ?? HUNGARIAN_INF) - delta;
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

// ---------------------------------------------------------------------------
// RoomSolver
// ---------------------------------------------------------------------------

/**
 * Pure deterministic constraint-solving room allocator and notice relocation planner.
 * Never mutates input arrays or objects.
 */
export class RoomSolver {
  planAssignments(input: SolverStateInput): AssignmentDecision[] {
    const blockedFloors = new Set<number>(input.blockedFloors);
    const blockedRooms = new Set<number>();
    const heldRooms = new Set<number>(input.heldRooms);

    const activeBookingById = new Map<string, BookingRecord>();
    for (const b of input.bookings) {
      if (isActiveStatus(b.status)) {
        activeBookingById.set(b.bookingId, b);
      }
    }

    const batchBookings = input.bookings
      .filter((b) => {
        if (b.room !== null) return false;
        if (b.status === 'arrived') return true;
        if (b.status === 'upcoming') {
          return (
            b.arrivalTimeMin !== null &&
            b.arrivalTimeMin <= input.hotelTimeMin + input.preAssignLeadMinutes
          );
        }
        return false;
      })
      .sort((a, b) => this.compareInitialBookingOrder(a, b, input.hotelTimeMin));

    if (batchBookings.length === 0) {
      return [];
    }

    const batchIdSet = new Set(batchBookings.map((b) => b.bookingId));
    const lookaheadBookings = input.bookings.filter((b) => {
      if (b.room !== null || batchIdSet.has(b.bookingId)) return false;
      if (b.status !== 'upcoming') return false;
      if (b.arrivalTimeMin === null) return false;
      return b.arrivalTimeMin <= input.hotelTimeMin + Math.max(LOOKAHEAD_WINDOW_MIN, input.preAssignLeadMinutes);
    });

    const contexts = this.buildBatchContexts({
      batchBookings,
      allBookings: input.bookings,
      lookaheadBookings,
      hotelTimeMin: input.hotelTimeMin,
      isRelocation: false,
    });

    const availableRooms = input.rooms
      .filter((room) =>
        contexts.some(
          (ctx) =>
            checkRoomAssignmentEligibility(room, ctx.booking, {
              requestBookingId: ctx.booking.bookingId,
              allowMove: false,
              blockedFloors,
              heldRooms,
              allowHeldFallback: ctx.allowHeldFallback,
              bookings: input.bookings,
              ignoreCleanForPlanning: false,
            }).allowed,
        ),
      )
      .sort((a, b) => a.room - b.room);

    const fixedOccupants = this.collectFixedOccupants(input.rooms, input.bookings, activeBookingById, new Set());
    const scarcity = this.computeScarcityDemand(availableRooms, heldRooms, lookaheadBookings);

    const problem = this.prepareProblem({
      contexts,
      rooms: availableRooms,
      allRooms: input.rooms,
      allBookings: input.bookings,
      lookaheadBookings,
      blockedFloors,
      blockedRooms,
      heldRooms,
      hotelTimeMin: input.hotelTimeMin,
      fixedOccupants,
      scarcity,
      isRelocation: false,
      ignoreCleanForPlanning: false,
    });

    const match = this.solveOptimalMatching(problem);
    return this.buildDecisions(problem, match.solution, input.hotelTimeMin, heldRooms, false, match.hitCutoff);
  }

  planNoticeRelocations(input: NoticeRelocationInput): RelocationPlan {
    const blockedFloors = new Set<number>(input.blockedFloors);
    const blockedRooms = new Set<number>(input.blockedRooms ?? []);
    const heldRooms = new Set<number>(input.heldRooms ?? []);
    const notes: string[] = [];

    const activeBookingById = new Map<string, BookingRecord>();
    for (const b of input.bookings) {
      if (isActiveStatus(b.status)) {
        activeBookingById.set(b.bookingId, b);
      }
    }

    const seenIds = new Set<string>();
    const affectedBookings: BookingRecord[] = [];
    const evacuatingRooms = new Set<number>();

    for (const id of input.affectedBookingIds) {
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      const booking = activeBookingById.get(id);
      if (!booking) {
        notes.push(`Skipped booking ${id}: not active`);
        continue;
      }
      if (booking.room === null) {
        notes.push(`Skipped booking ${id}: no assigned room to relocate`);
        continue;
      }
      affectedBookings.push(booking);
      evacuatingRooms.add(booking.room);
    }

    if (affectedBookings.length === 0) {
      return { moves: [], priorityCleanRooms: [], unresolvedBookingIds: [], notes };
    }

    affectedBookings.sort((a, b) => this.compareRelocationBookingOrder(a, b, input.hotelTimeMin));

    const affectedIdSet = new Set(affectedBookings.map((b) => b.bookingId));

    const lookaheadBookings = input.bookings.filter((b) => {
      if (b.room !== null || affectedIdSet.has(b.bookingId)) return false;
      if (b.status !== 'upcoming' || b.arrivalTimeMin === null) return false;
      return b.arrivalTimeMin <= input.hotelTimeMin + LOOKAHEAD_WINDOW_MIN;
    });

    const contexts = this.buildBatchContexts({
      batchBookings: affectedBookings,
      allBookings: input.bookings,
      lookaheadBookings,
      hotelTimeMin: input.hotelTimeMin,
      isRelocation: true,
      requiredFloorByBookingId: input.requiredFloorByBookingId,
    });

    const cleanRooms = input.rooms
      .filter((room) => {
        if (evacuatingRooms.has(room.room) || blockedRooms.has(room.room)) return false;
        return contexts.some(
          (ctx) =>
            (ctx.hardRequiredFloor === null || room.floor === ctx.hardRequiredFloor) &&
            checkRoomAssignmentEligibility(room, ctx.booking, {
              requestBookingId: ctx.booking.bookingId,
              allowMove: true,
              moveReason: this.buildRelocationMoveReason(ctx.booking),
              blockedFloors,
              heldRooms,
              allowHeldFallback: false,
              bookings: input.bookings,
              ignoreCleanForPlanning: false,
            }).allowed,
        );
      })
      .sort((a, b) => a.room - b.room);

    const fixedOccupants = this.collectFixedOccupants(input.rooms, input.bookings, activeBookingById, affectedIdSet);
    const scarcity = this.computeScarcityDemand(cleanRooms, heldRooms, lookaheadBookings);

    const problem = this.prepareProblem({
      contexts,
      rooms: cleanRooms,
      allRooms: input.rooms,
      allBookings: input.bookings,
      lookaheadBookings,
      blockedFloors,
      blockedRooms,
      heldRooms,
      hotelTimeMin: input.hotelTimeMin,
      fixedOccupants,
      scarcity,
      isRelocation: true,
      ignoreCleanForPlanning: false,
    });

    const match = this.solveOptimalMatching(problem);
    if (match.hitCutoff) {
      notes.push(
        `Relocation solver hit branch-and-bound search cutoff (${SEARCH_CUTOFF_TAG}); returned best incumbent found.`,
      );
    }
    const moves = this.buildDecisions(problem, match.solution, input.hotelTimeMin, heldRooms, true, match.hitCutoff);

    const unresolvedBookings: BookingRecord[] = [];
    for (let i = 0; i < problem.batch.length; i++) {
      const assignedRoomIdx = match.solution[i] ?? -1;
      if (assignedRoomIdx < 0) {
        const ctx = problem.batch[i];
        if (ctx) {
          unresolvedBookings.push(ctx.booking);
        }
      }
    }

    const unresolvedBookingIds = unresolvedBookings.map((b) => b.bookingId);
    const priorityCleanRooms: number[] = [];

    if (unresolvedBookings.length > 0) {
      const dirtyContexts = this.buildBatchContexts({
        batchBookings: unresolvedBookings,
        allBookings: input.bookings,
        lookaheadBookings,
        hotelTimeMin: input.hotelTimeMin,
        isRelocation: true,
        requiredFloorByBookingId: input.requiredFloorByBookingId,
      });

      const dirtyVacantRooms = input.rooms
        .filter((room) => {
          if (evacuatingRooms.has(room.room) || blockedRooms.has(room.room)) return false;
          if (!canRoomBeCleaned(room, blockedFloors, input.bookings).allowed) return false;
          return dirtyContexts.some(
            (ctx) =>
              (ctx.hardRequiredFloor === null || room.floor === ctx.hardRequiredFloor) &&
              checkRoomAssignmentEligibility(room, ctx.booking, {
                requestBookingId: ctx.booking.bookingId,
                allowMove: true,
                moveReason: this.buildRelocationMoveReason(ctx.booking),
                blockedFloors,
                heldRooms,
                allowHeldFallback: false,
                bookings: input.bookings,
                ignoreCleanForPlanning: true,
              }).allowed,
          );
        })
        .sort((a, b) => a.room - b.room);

      const inProgressDirty = input.rooms.filter(
        (room) =>
          !evacuatingRooms.has(room.room) &&
          !blockedRooms.has(room.room) &&
          !heldRooms.has(room.room) &&
          !isRoomHardBlocked(room, blockedFloors) &&
          room.occupiedBy === null &&
          !isRoomReservedByOther(room, '__clean__', input.bookings).reserved &&
          !room.clean &&
          room.cleanerInside &&
          !room.repairActive &&
          !room.repairUrgent,
      );
      if (inProgressDirty.length > 0) {
        notes.push(
          `Cleaning already in progress on vacant room(s): ${inProgressDirty.map((r) => r.room).join(', ')}`,
        );
      }

      const dirtyScarcity = this.computeScarcityDemand(dirtyVacantRooms, heldRooms, lookaheadBookings);
      const dirtyProblem = this.prepareProblem({
        contexts: dirtyContexts,
        rooms: dirtyVacantRooms,
        allRooms: input.rooms,
        allBookings: input.bookings,
        lookaheadBookings,
        blockedFloors,
        blockedRooms,
        heldRooms,
        hotelTimeMin: input.hotelTimeMin,
        fixedOccupants,
        scarcity: dirtyScarcity,
        isRelocation: true,
        ignoreCleanForPlanning: true,
      });

      const dirtyMatch = this.solveOptimalMatching(dirtyProblem);
      if (dirtyMatch.hitCutoff) {
        notes.push(
          `Dirty room prioritization hit branch-and-bound search cutoff (${SEARCH_CUTOFF_TAG}); returned best incumbent found.`,
        );
      }
      const seenDirty = new Set<number>();
      for (let i = 0; i < dirtyProblem.batch.length; i++) {
        const roomIdx = dirtyMatch.solution[i] ?? -1;
        if (roomIdx >= 0) {
          const room = dirtyProblem.rooms[roomIdx];
          if (room && !seenDirty.has(room.room)) {
            seenDirty.add(room.room);
            priorityCleanRooms.push(room.room);
          }
        }
      }

      if (priorityCleanRooms.length > 0) {
        notes.push(
          `Insufficient clean rooms; prioritized dirty vacant room(s) for cleaning: ${priorityCleanRooms.join(', ')}`,
        );
      }
      if (unresolvedBookings.length > priorityCleanRooms.length) {
        notes.push(
          `No vacant matching clean or dirty rooms available for ${unresolvedBookings.length - priorityCleanRooms.length} unresolved booking(s)`,
        );
      }
    }

    return {
      moves,
      priorityCleanRooms,
      unresolvedBookingIds,
      notes,
    };
  }

  private buildRelocationMoveReason(booking: BookingRecord): string {
    return `Notice evacuation from room ${booking.room ?? 'unknown'}`;
  }

  // -------------------------------------------------------------------------
  // Problem Construction
  // -------------------------------------------------------------------------

  private compareInitialBookingOrder(a: BookingRecord, b: BookingRecord, hotelTimeMin: number): number {
    const aArrived = a.status === 'arrived' ? 0 : 1;
    const bArrived = b.status === 'arrived' ? 0 : 1;
    if (aArrived !== bArrived) return aArrived - bArrived;

    const aWait = computeWaitMin(a, hotelTimeMin);
    const bWait = computeWaitMin(b, hotelTimeMin);
    if (aWait !== bWait) return bWait - aWait;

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

  private compareRelocationBookingOrder(a: BookingRecord, b: BookingRecord, hotelTimeMin: number): number {
    const aStep = isStepFreeRequired(a) ? 0 : 1;
    const bStep = isStepFreeRequired(b) ? 0 : 1;
    if (aStep !== bStep) return aStep - bStep;

    const aTier = ROOM_TIER_RANK[effectiveRequiredTier(a)];
    const bTier = ROOM_TIER_RANK[effectiveRequiredTier(b)];
    if (aTier !== bTier) return bTier - aTier;

    const aStay = a.status === 'staying' ? 0 : a.status === 'arrived' ? 1 : 2;
    const bStay = b.status === 'staying' ? 0 : b.status === 'arrived' ? 1 : 2;
    if (aStay !== bStay) return aStay - bStay;

    const aWait = computeWaitMin(a, hotelTimeMin);
    const bWait = computeWaitMin(b, hotelTimeMin);
    if (aWait !== bWait) return bWait - aWait;

    return a.bookingId.localeCompare(b.bookingId);
  }

  private collectFixedOccupants(
    rooms: RoomState[],
    allBookings: BookingRecord[],
    activeBookingById: Map<string, BookingRecord>,
    excludedBookingIds: Set<string>,
  ): FixedOccupancyInfo[] {
    const result: FixedOccupancyInfo[] = [];
    const seenRooms = new Set<number>();

    const activeByGuest = new Map<string, BookingRecord[]>();
    for (const b of allBookings) {
      if (!isActiveStatus(b.status) || excludedBookingIds.has(b.bookingId)) continue;
      const key = normalizeGuestName(b.guest);
      const list = activeByGuest.get(key) ?? [];
      list.push(b);
      activeByGuest.set(key, list);

      if (b.room !== null) {
        seenRooms.add(b.room);
        result.push({
          room: b.room,
          floor: Math.floor(b.room / 100),
          noisy: isNoisyFamilyBooking(b),
          quiet: isQuietRequested(b),
        });
      }
    }

    for (const room of rooms) {
      if (room.occupiedBy === null || seenRooms.has(room.room)) continue;
      let matchedBooking: BookingRecord | undefined;
      if (room.assignedBookingId !== null) {
        const byId = activeBookingById.get(room.assignedBookingId);
        if (byId && !excludedBookingIds.has(byId.bookingId)) {
          matchedBooking = byId;
        }
      }
      if (!matchedBooking) {
        const byGuest = activeByGuest.get(normalizeGuestName(room.occupiedBy));
        matchedBooking = byGuest?.[0];
      }
      if (matchedBooking && excludedBookingIds.has(matchedBooking.bookingId)) continue;
      result.push({
        room: room.room,
        floor: room.floor,
        noisy: matchedBooking ? isNoisyFamilyBooking(matchedBooking) : room.type === 'family',
        quiet: matchedBooking ? isQuietRequested(matchedBooking) : false,
      });
    }

    return result;
  }

  private computeScarcityDemand(
    availableRooms: RoomState[],
    heldRooms: Set<number>,
    lookaheadBookings: BookingRecord[],
  ): ScarcityDemand {
    let initialCleanF1 = 0;
    const initialCleanF1ByTier: Record<RoomType, number> = { single: 0, double: 0, family: 0 };
    let initialCleanDouble = 0;
    let initialCleanFamily = 0;

    for (const room of availableRooms) {
      if (heldRooms.has(room.room) || room.repairPending) continue;
      if (room.floor === 1) {
        initialCleanF1++;
        initialCleanF1ByTier[room.type]++;
      }
      if (room.type === 'double') initialCleanDouble++;
      if (room.type === 'family') initialCleanFamily++;
    }

    let stepFreeLookahead = 0;
    const stepFreeLookaheadByTier: Record<RoomType, number> = { single: 0, double: 0, family: 0 };
    let doubleLookahead = 0;
    let familyLookahead = 0;

    for (const b of lookaheadBookings) {
      const tier = effectiveRequiredTier(b);
      if (isStepFreeRequired(b)) {
        stepFreeLookahead++;
        stepFreeLookaheadByTier[tier]++;
      }
      if (tier === 'double') doubleLookahead++;
      if (tier === 'family') familyLookahead++;
    }

    return {
      stepFreeLookahead,
      stepFreeLookaheadByTier,
      doubleLookahead,
      familyLookahead,
      initialCleanF1,
      initialCleanF1ByTier,
      initialCleanDouble,
      initialCleanFamily,
    };
  }

  private resolveCompanionTarget(
    selfBooking: BookingRecord,
    guestQuery: string | null,
    batchBookings: BookingRecord[],
    allBookings: BookingRecord[],
    lookaheadBookings: BookingRecord[],
  ): CompanionTarget {
    if (!guestQuery || guestQuery.trim().length === 0) {
      return { fixedRooms: [], batchIndices: [], lookaheadPartners: [] };
    }

    const needle = normalizeGuestName(guestQuery);
    const batchIndexById = new Map<string, number>();
    for (let i = 0; i < batchBookings.length; i++) {
      const b = batchBookings[i];
      if (b) batchIndexById.set(b.bookingId, i);
    }

    const lookaheadIds = new Set(lookaheadBookings.map((b) => b.bookingId));
    const fixedRooms: number[] = [];
    const batchIndices: number[] = [];
    const lookaheadPartners: BookingRecord[] = [];

    for (const candidate of allBookings) {
      if (candidate.bookingId === selfBooking.bookingId) continue;
      if (!isActiveStatus(candidate.status)) continue;
      if (normalizeGuestName(candidate.guest) !== needle) continue;

      const batchIdx = batchIndexById.get(candidate.bookingId);
      if (batchIdx !== undefined) {
        batchIndices.push(batchIdx);
      } else if (candidate.room !== null) {
        fixedRooms.push(candidate.room);
      } else if (lookaheadIds.has(candidate.bookingId)) {
        lookaheadPartners.push(candidate);
      }
    }

    return { fixedRooms, batchIndices, lookaheadPartners };
  }

  private buildBatchContexts(args: {
    batchBookings: BookingRecord[];
    allBookings: BookingRecord[];
    lookaheadBookings: BookingRecord[];
    hotelTimeMin: number;
    isRelocation: boolean;
    requiredFloorByBookingId?: NoticeRelocationFloorOverrides;
  }): BatchBookingContext[] {
    const { batchBookings, allBookings, lookaheadBookings, hotelTimeMin, isRelocation, requiredFloorByBookingId } = args;
    const anyNoisyInBatch = batchBookings.some(isNoisyFamilyBooking);
    const anyQuietInBatch = batchBookings.some(isQuietRequested);

    return batchBookings.map((booking) => {
      const waitMin = computeWaitMin(booking, hotelTimeMin);
      const constraints = booking.constraints ?? emptyConstraints();
      const adjTargets = this.resolveCompanionTarget(
        booking,
        constraints.adjacentToGuest,
        batchBookings,
        allBookings,
        lookaheadBookings,
      );
      const sameFloorTargets = this.resolveCompanionTarget(
        booking,
        constraints.sameFloorAsGuest,
        batchBookings,
        allBookings,
        lookaheadBookings,
      );

      let unassignedPenalty: number;
      if (isRelocation) {
        const stayBoost = booking.status === 'staying' ? 20_000 : booking.status === 'arrived' ? 10_000 : 0;
        const stepBoost = isStepFreeRequired(booking) ? 5_000 : 0;
        const tierBoost = ROOM_TIER_RANK[effectiveRequiredTier(booking)] * 1_000;
        unassignedPenalty = UNASSIGNED_RELOCATION + stayBoost + stepBoost + tierBoost;
      } else if (booking.status === 'arrived') {
        if (waitMin >= HELD_FALLBACK_MIN_WAIT_MIN) {
          unassignedPenalty = UNASSIGNED_ARRIVED_HIGH + waitMin * 1_000;
        } else if (waitMin >= SECONDARY_RELAX_MIN_WAIT_MIN) {
          unassignedPenalty = UNASSIGNED_ARRIVED_MID + waitMin * 1_000;
        } else {
          unassignedPenalty = UNASSIGNED_ARRIVED_LOW + waitMin * 1_000;
        }
      } else {
        const timeUntilArrival =
          booking.arrivalTimeMin === null ? 0 : Math.max(0, booking.arrivalTimeMin - hotelTimeMin);
        unassignedPenalty = UNASSIGNED_UPCOMING + Math.max(0, 180 - timeUntilArrival) * 500;
      }

      const allowSecondaryRelaxation =
        isRelocation || (booking.status === 'arrived' && waitMin >= SECONDARY_RELAX_MIN_WAIT_MIN);
      const allowHeldFallback =
        !isRelocation && booking.status === 'arrived' && waitMin >= HELD_FALLBACK_MIN_WAIT_MIN;

      const noisy = isNoisyFamilyBooking(booking);
      const quiet = isQuietRequested(booking);
      const hasCompanionCoupling =
        adjTargets.batchIndices.length > 0 || sameFloorTargets.batchIndices.length > 0;
      const hasNoiseCoupling = (noisy && anyQuietInBatch) || (quiet && anyNoisyInBatch);

      const requiredRank = ROOM_TIER_RANK[effectiveRequiredTier(booking)];

      return {
        booking,
        waitMin,
        stepFree: isStepFreeRequired(booking),
        hardRequiredFloor: normalizeHardRequiredFloor(requiredFloorByBookingId, booking.bookingId),
        noisy,
        quiet,
        constraints,
        allowSecondaryRelaxation,
        allowHeldFallback,
        unassignedPenalty,
        isMove: isRelocation,
        oldFloor: booking.room !== null ? Math.floor(booking.room / 100) : null,
        adjTargets,
        sameFloorTargets,
        hasAnyBatchCoupling: hasCompanionCoupling || hasNoiseCoupling,
        isUnnecessaryDoubleUpgradeIf: requiredRank < ROOM_TIER_RANK.double,
        isUnnecessaryFamilyUpgradeIf: requiredRank < ROOM_TIER_RANK.family,
      };
    });
  }

  private prepareProblem(args: {
    contexts: BatchBookingContext[];
    rooms: RoomState[];
    allRooms: readonly RoomState[];
    allBookings: readonly BookingRecord[];
    lookaheadBookings: readonly BookingRecord[];
    blockedFloors: Set<number>;
    blockedRooms: Set<number>;
    heldRooms: Set<number>;
    hotelTimeMin: number;
    fixedOccupants: FixedOccupancyInfo[];
    scarcity: ScarcityDemand;
    isRelocation: boolean;
    ignoreCleanForPlanning: boolean;
  }): PreparedProblem {
    const {
      contexts,
      rooms,
      allRooms,
      allBookings,
      lookaheadBookings,
      blockedFloors,
      blockedRooms,
      heldRooms,
      hotelTimeMin,
      fixedOccupants,
      scarcity,
      isRelocation,
      ignoreCleanForPlanning,
    } = args;
    const n = contexts.length;
    const m = rooms.length;

    const eligiblePairs: Array<Array<{ room: RoomState; roomIdx: number; isHeld: boolean }>> = [];
    const batchEligibleByIndex: Set<number>[] = [];

    for (let i = 0; i < n; i++) {
      const ctx = contexts[i]!;
      const pairs: Array<{ room: RoomState; roomIdx: number; isHeld: boolean }> = [];
      const roomNumSet = new Set<number>();
      for (let j = 0; j < m; j++) {
        const room = rooms[j]!;
        if (blockedRooms.has(room.room)) continue;

        // Single source of truth for all hard eligibility checks (tier, stepFree, forbiddenRooms,
        // occupied, cleanerInside, clean, repair, blocked, reserved, held fallback, move approval).
        const eligibility = checkRoomAssignmentEligibility(room, ctx.booking, {
          requestBookingId: ctx.booking.bookingId,
          allowMove: isRelocation,
          moveReason: isRelocation ? this.buildRelocationMoveReason(ctx.booking) : undefined,
          blockedFloors,
          heldRooms,
          allowHeldFallback: ctx.allowHeldFallback,
          bookings: allBookings,
          ignoreCleanForPlanning,
        });
        if (!eligibility.allowed) continue;

        // Enforce notice-level hard floor overrides regardless of secondary relaxation.
        if (ctx.hardRequiredFloor !== null && room.floor !== ctx.hardRequiredFloor) {
          continue;
        }

        // Enforce secondary hard-preferred constraints before relaxation threshold
        if (!ctx.allowSecondaryRelaxation && !this.satisfiesSecondaryHardConstraints(ctx, room)) {
          continue;
        }

        pairs.push({ room, roomIdx: j, isHeld: heldRooms.has(room.room) });
        roomNumSet.add(room.room);
      }
      eligiblePairs.push(pairs);
      batchEligibleByIndex.push(roomNumSet);
    }

    const hasLookaheadCompanionQueries = contexts.some(
      (ctx) =>
        (ctx.adjTargets.lookaheadPartners.length > 0 &&
          ctx.adjTargets.fixedRooms.length === 0 &&
          ctx.adjTargets.batchIndices.length === 0) ||
        (ctx.sameFloorTargets.lookaheadPartners.length > 0 &&
          ctx.sameFloorTargets.fixedRooms.length === 0 &&
          ctx.sameFloorTargets.batchIndices.length === 0),
    );

    const lookaheadCtx: LookaheadContext | null = hasLookaheadCompanionQueries
      ? {
          allRooms,
          allBookings,
          lookaheadBookings,
          blockedFloors,
          blockedRooms,
          heldRooms,
          hotelTimeMin,
          batchEligibleByIndex,
          batchContexts: contexts,
          lookaheadPoolCache: new Map<string, Set<number>>(),
        }
      : null;

    const candidates: SolverCandidate[][] = [];
    const unaryMatrix: number[][] = [];

    for (let i = 0; i < n; i++) {
      const ctx = contexts[i]!;
      const rowCandidates: SolverCandidate[] = [];
      const rowCosts = new Array<number>(m + n).fill(HUNGARIAN_INF);
      rowCosts[m + i] = ctx.unassignedPenalty;

      for (const pair of eligiblePairs[i]!) {
        const unaryCost = this.computeUnaryCost(ctx, pair.room, pair.isHeld, fixedOccupants, lookaheadCtx);
        rowCandidates.push({
          room: pair.room,
          roomIdx: pair.roomIdx,
          unaryCost,
          isHeldFallback: pair.isHeld,
        });
        rowCosts[pair.roomIdx] = unaryCost;
      }

      rowCandidates.sort((a, b) => a.unaryCost - b.unaryCost || a.room.room - b.room.room);
      candidates.push(rowCandidates);
      unaryMatrix.push(rowCosts);
    }

    return {
      batch: contexts,
      rooms,
      candidates,
      unaryMatrix,
      fixedOccupants,
      scarcity,
      isRelocation,
    };
  }

  private satisfiesSecondaryFloorAndTierConstraints(c: BookingConstraints, room: RoomState): boolean {
    if (c.requiredFloor !== null && room.floor !== c.requiredFloor) return false;
    if (c.minFloor !== null && room.floor < c.minFloor) return false;
    if (c.maxFloor !== null && room.floor > c.maxFloor) return false;
    if (c.forbiddenFloors.includes(room.floor)) return false;
    if (c.requiredMinTier !== null && ROOM_TIER_RANK[room.type] < ROOM_TIER_RANK[c.requiredMinTier]) {
      return false;
    }
    return true;
  }

  private satisfiesSecondaryHardConstraints(ctx: BatchBookingContext, room: RoomState): boolean {
    if (!this.satisfiesSecondaryFloorAndTierConstraints(ctx.constraints, room)) return false;
    if (
      ctx.adjTargets.fixedRooms.length > 0 &&
      !ctx.adjTargets.fixedRooms.some((partnerRoom) => areRoomsAdjacent(room.room, partnerRoom))
    ) {
      return false;
    }
    if (
      ctx.sameFloorTargets.fixedRooms.length > 0 &&
      !ctx.sameFloorTargets.fixedRooms.some((partnerRoom) => areRoomsSameFloor(room.room, partnerRoom))
    ) {
      return false;
    }
    return true;
  }

  private getUsableRoomPoolForLookahead(
    booking: BookingRecord,
    lookaheadCtx: LookaheadContext,
  ): Set<number> {
    const cached = lookaheadCtx.lookaheadPoolCache.get(booking.bookingId);
    if (cached) return cached;

    const etaMin =
      booking.arrivalTimeMin !== null ? Math.max(0, booking.arrivalTimeMin - lookaheadCtx.hotelTimeMin) : 0;
    const allowDirty = etaMin >= CLEAN_DURATION_MIN;
    const c = booking.constraints;
    const pool = new Set<number>();

    for (const room of lookaheadCtx.allRooms) {
      if (lookaheadCtx.blockedRooms.has(room.room)) continue;
      if (c && !this.satisfiesSecondaryFloorAndTierConstraints(c, room)) continue;
      if (room.clean) {
        if (
          checkRoomAssignmentEligibility(room, booking, {
            requestBookingId: booking.bookingId,
            blockedFloors: lookaheadCtx.blockedFloors,
            heldRooms: lookaheadCtx.heldRooms,
            allowHeldFallback: false,
            bookings: lookaheadCtx.allBookings,
            ignoreCleanForPlanning: false,
          }).allowed
        ) {
          pool.add(room.room);
        }
      } else if (
        allowDirty &&
        canRoomBeCleaned(room, lookaheadCtx.blockedFloors, lookaheadCtx.allBookings).allowed &&
        checkRoomAssignmentEligibility(room, booking, {
          requestBookingId: booking.bookingId,
          blockedFloors: lookaheadCtx.blockedFloors,
          heldRooms: lookaheadCtx.heldRooms,
          allowHeldFallback: false,
          bookings: lookaheadCtx.allBookings,
          ignoreCleanForPlanning: true,
        }).allowed
      ) {
        pool.add(room.room);
      }
    }

    lookaheadCtx.lookaheadPoolCache.set(booking.bookingId, pool);
    return pool;
  }

  private isSubsetExcluding(subset: Set<number>, superset: Set<number>, excludeRoom: number): {
    nonEmpty: boolean;
    isSubset: boolean;
  } {
    let nonEmpty = false;
    for (const r of subset) {
      if (r === excludeRoom) continue;
      nonEmpty = true;
      if (!superset.has(r)) {
        return { nonEmpty: true, isSubset: false };
      }
    }
    return { nonEmpty, isSubset: nonEmpty };
  }

  private isRoomSolelyClaimedByOtherBatch(
    roomNumber: number,
    candidateRoomNum: number,
    selfBookingId: string,
    partnerBookingId: string,
    lookaheadCtx: LookaheadContext,
  ): boolean {
    for (let k = 0; k < lookaheadCtx.batchContexts.length; k++) {
      const otherCtx = lookaheadCtx.batchContexts[k]!;
      if (otherCtx.booking.bookingId === selfBookingId || otherCtx.booking.bookingId === partnerBookingId) {
        continue;
      }
      const eligible = lookaheadCtx.batchEligibleByIndex[k]!;
      let remaining = 0;
      let hasRoom = false;
      for (const r of eligible) {
        if (r === candidateRoomNum) continue;
        remaining++;
        if (r === roomNumber) hasRoom = true;
        if (remaining > 1) break;
      }
      if (remaining === 1 && hasRoom) {
        return true;
      }
    }
    return false;
  }

  private isPartnerPoolExhausted(
    candidateRoomNum: number,
    selfBookingId: string,
    partner: BookingRecord,
    partnerPool: Set<number>,
    lookaheadCtx: LookaheadContext,
  ): boolean {
    let poolSize = 0;
    for (const r of partnerPool) {
      if (r !== candidateRoomNum) poolSize++;
    }
    if (poolSize === 0) return true;

    let strictCompetitors = 0;
    for (let k = 0; k < lookaheadCtx.batchContexts.length; k++) {
      const otherCtx = lookaheadCtx.batchContexts[k]!;
      if (otherCtx.booking.bookingId === selfBookingId || otherCtx.booking.bookingId === partner.bookingId) {
        continue;
      }
      const eligible = lookaheadCtx.batchEligibleByIndex[k]!;
      const rel = this.isSubsetExcluding(eligible, partnerPool, candidateRoomNum);
      if (rel.nonEmpty && rel.isSubset) {
        strictCompetitors++;
        if (strictCompetitors >= poolSize) return true;
      }
    }

    const partnerArr = partner.arrivalTimeMin ?? Number.MAX_SAFE_INTEGER;
    for (const otherLook of lookaheadCtx.lookaheadBookings) {
      if (otherLook.bookingId === partner.bookingId || otherLook.bookingId === selfBookingId) continue;
      const otherArr = otherLook.arrivalTimeMin ?? Number.MAX_SAFE_INTEGER;
      const arrivesEarlier =
        otherArr < partnerArr || (otherArr === partnerArr && otherLook.bookingId < partner.bookingId);
      if (!arrivesEarlier) continue;

      const otherPool = this.getUsableRoomPoolForLookahead(otherLook, lookaheadCtx);
      const rel = this.isSubsetExcluding(otherPool, partnerPool, candidateRoomNum);
      if (rel.nonEmpty && rel.isSubset) {
        strictCompetitors++;
        if (strictCompetitors >= poolSize) return true;
      }
    }

    return false;
  }

  private computeLookaheadCompanionPenalty(
    selfBookingId: string,
    candidateRoom: RoomState,
    partners: readonly BookingRecord[],
    mode: 'adjacent' | 'sameFloor',
    lookaheadCtx: LookaheadContext,
  ): number {
    let hasCleanMatch = false;
    let hasDirtyCleanableMatch = false;

    for (const partner of partners) {
      const partnerPool = this.getUsableRoomPoolForLookahead(partner, lookaheadCtx);
      if (
        this.isPartnerPoolExhausted(
          candidateRoom.room,
          selfBookingId,
          partner,
          partnerPool,
          lookaheadCtx,
        )
      ) {
        continue;
      }

      const etaMin =
        partner.arrivalTimeMin !== null ? Math.max(0, partner.arrivalTimeMin - lookaheadCtx.hotelTimeMin) : 0;
      const allowDirty = etaMin >= CLEAN_DURATION_MIN;

      for (const other of lookaheadCtx.allRooms) {
        if (other.room === candidateRoom.room) continue;
        if (!partnerPool.has(other.room)) continue;
        const matchesGeometry =
          mode === 'adjacent'
            ? areRoomsAdjacent(candidateRoom.room, other.room)
            : areRoomsSameFloor(candidateRoom.room, other.room);
        if (!matchesGeometry) continue;

        if (
          this.isRoomSolelyClaimedByOtherBatch(
            other.room,
            candidateRoom.room,
            selfBookingId,
            partner.bookingId,
            lookaheadCtx,
          )
        ) {
          continue;
        }

        if (other.clean) {
          hasCleanMatch = true;
          break;
        } else if (allowDirty) {
          hasDirtyCleanableMatch = true;
        }
      }
      if (hasCleanMatch) return 0;
    }

    if (hasDirtyCleanableMatch) {
      return mode === 'adjacent'
        ? LOOKAHEAD_COMPANION_DIRTY_ADJ_PENALTY
        : LOOKAHEAD_COMPANION_DIRTY_SAME_FLOOR_PENALTY;
    }
    return mode === 'adjacent'
      ? LOOKAHEAD_COMPANION_NO_ADJ_PENALTY
      : LOOKAHEAD_COMPANION_NO_SAME_FLOOR_PENALTY;
  }

  private computeUnaryCost(
    ctx: BatchBookingContext,
    room: RoomState,
    isHeldFallback: boolean,
    fixedOccupants: FixedOccupancyInfo[],
    lookaheadCtx: LookaheadContext | null,
  ): number {
    const c = ctx.constraints;
    let cost = 0;

    if (isHeldFallback) cost += HELD_ROOM_FALLBACK_PENALTY;
    if (room.repairPending) cost += REPAIR_PENDING_PENALTY;

    // Secondary / hard-preferred comment constraints
    if (c.forbiddenFloors.includes(room.floor)) {
      cost += FORBIDDEN_FLOOR_PENALTY;
    }
    if (c.requiredFloor !== null && room.floor !== c.requiredFloor) {
      cost += REQUIRED_FLOOR_PENALTY;
    }
    if (c.minFloor !== null && room.floor < c.minFloor) {
      cost += FLOOR_BOUND_BASE_PENALTY + FLOOR_BOUND_STEP_PENALTY * (c.minFloor - room.floor);
    }
    if (c.maxFloor !== null && room.floor > c.maxFloor) {
      cost += FLOOR_BOUND_BASE_PENALTY + FLOOR_BOUND_STEP_PENALTY * (room.floor - c.maxFloor);
    }
    if (c.requiredMinTier !== null) {
      const reqRank = ROOM_TIER_RANK[c.requiredMinTier];
      const roomRank = ROOM_TIER_RANK[room.type];
      if (roomRank < reqRank) {
        cost += REQUIRED_MIN_TIER_BASE_PENALTY + REQUIRED_MIN_TIER_STEP_PENALTY * (reqRank - roomRank);
      }
    }

    // Companion constraints against fixed (already placed / staying) bookings
    if (ctx.adjTargets.fixedRooms.length > 0) {
      cost += this.bestAdjacencyPenalty(room.room, ctx.adjTargets.fixedRooms);
    }
    if (ctx.sameFloorTargets.fixedRooms.length > 0) {
      cost += this.bestSameFloorPenalty(room.room, ctx.sameFloorTargets.fixedRooms);
    }

    // Soft comment preferences
    if (c.preferredRoom !== null && room.room !== c.preferredRoom) {
      cost += PREFERRED_ROOM_MISS_PENALTY;
    }

    const unit = roomUnit(room.room);
    if (ctx.quiet) {
      cost += QUIET_ELEVATOR_UNIT_PENALTY[unit] ?? 0;
      const noisyPenalty = this.computeNoisePenaltyAgainstFixed(room, fixedOccupants);
      cost += noisyPenalty;
    }
    if (ctx.noisy) {
      cost += this.computeDisturbanceToFixedQuiet(room, fixedOccupants);
    }

    if (c.awayFromElevator) {
      cost += AWAY_FROM_ELEVATOR_UNIT_PENALTY[unit] ?? 0;
    }
    if (c.nearElevator) {
      cost += NEAR_ELEVATOR_UNIT_PENALTY[unit] ?? 0;
    }

    // Base scarcity & upgrade preservation (dynamic scarcity threshold added during search)
    if (!ctx.stepFree && room.floor === 1) {
      cost += FLOOR1_NON_STEP_FREE_BASE;
    }
    cost += upgradeBasePenalty(ctx.booking.roomType, room.type, c.requiredMinTier);

    // Lookahead companion headroom (verify prospective companion can actually use an uncontended open room)
    if (lookaheadCtx) {
      if (
        ctx.adjTargets.lookaheadPartners.length > 0 &&
        ctx.adjTargets.fixedRooms.length === 0 &&
        ctx.adjTargets.batchIndices.length === 0
      ) {
        cost += this.computeLookaheadCompanionPenalty(
          ctx.booking.bookingId,
          room,
          ctx.adjTargets.lookaheadPartners,
          'adjacent',
          lookaheadCtx,
        );
      }
      if (
        ctx.sameFloorTargets.lookaheadPartners.length > 0 &&
        ctx.sameFloorTargets.fixedRooms.length === 0 &&
        ctx.sameFloorTargets.batchIndices.length === 0
      ) {
        cost += this.computeLookaheadCompanionPenalty(
          ctx.booking.bookingId,
          room,
          ctx.sameFloorTargets.lookaheadPartners,
          'sameFloor',
          lookaheadCtx,
        );
      }
    }

    // Gentle minimal-disruption preference on evacuations
    if (ctx.isMove && ctx.oldFloor !== null) {
      cost += Math.abs(room.floor - ctx.oldFloor) * 2;
    }

    return cost;
  }

  private bestAdjacencyPenalty(roomNumber: number, partnerRooms: number[]): number {
    let best = ADJACENT_DIFF_FLOOR_PENALTY;
    for (const pRoom of partnerRooms) {
      if (areRoomsAdjacent(roomNumber, pRoom)) return 0;
      if (areRoomsSameFloor(roomNumber, pRoom) && ADJACENT_SAME_FLOOR_FAR_PENALTY < best) {
        best = ADJACENT_SAME_FLOOR_FAR_PENALTY;
      }
    }
    return best;
  }

  private bestSameFloorPenalty(roomNumber: number, partnerRooms: number[]): number {
    for (const pRoom of partnerRooms) {
      if (areRoomsSameFloor(roomNumber, pRoom)) return 0;
    }
    return SAME_FLOOR_VIOLATION_PENALTY;
  }

  private computeNoisePenaltyAgainstFixed(room: RoomState, fixedOccupants: FixedOccupancyInfo[]): number {
    let penalty = 0;
    for (const occ of fixedOccupants) {
      if (!occ.noisy) continue;
      if (areRoomsAdjacent(room.room, occ.room)) {
        return QUIET_ADJACENT_NOISE_PENALTY;
      }
      if (occ.floor === room.floor) {
        penalty = QUIET_SAME_FLOOR_NOISE_PENALTY;
      }
    }
    return penalty;
  }

  private computeDisturbanceToFixedQuiet(room: RoomState, fixedOccupants: FixedOccupancyInfo[]): number {
    let penalty = 0;
    for (const occ of fixedOccupants) {
      if (!occ.quiet) continue;
      if (areRoomsAdjacent(room.room, occ.room)) {
        return QUIET_ADJACENT_NOISE_PENALTY;
      }
      if (occ.floor === room.floor) {
        penalty = QUIET_SAME_FLOOR_NOISE_PENALTY;
      }
    }
    return penalty;
  }

  // -------------------------------------------------------------------------
  // Exact Matching: Hungarian Warm-Start + Optimality Proof + Branch & Bound
  // -------------------------------------------------------------------------

  private solveOptimalMatching(problem: PreparedProblem): MatchResult {
    const n = problem.batch.length;
    const m = problem.rooms.length;
    if (n === 0) return { solution: [], hitCutoff: false };
    if (m === 0) return { solution: new Array<number>(n).fill(-1), hitCutoff: false };

    // 1. Solve exact Hungarian on unary cost matrix (gives mathematically valid lower bound!)
    const rawHung = solveHungarian(problem.unaryMatrix);
    const hungSol = rawHung.map((col) => (col >= 0 && col < m ? col : -1));
    let hungUnaryTotal = 0;
    for (let i = 0; i < n; i++) {
      const col = rawHung[i] ?? m + i;
      hungUnaryTotal += problem.unaryMatrix[i]?.[col] ?? problem.batch[i]?.unassignedPenalty ?? 0;
    }

    const hungTrueTotal = this.evaluateFullCost(problem, hungSol);
    // All dynamic terms (pairwise + scarcity) are >= 0, so hungTrueTotal === hungUnaryTotal
    // proves global optimality immediately!
    if (hungTrueTotal === hungUnaryTotal) {
      return { solution: hungSol, hitCutoff: false };
    }

    let bestSol = hungSol;
    let bestCost = hungTrueTotal;

    // 2. Build search ordering keeping coupled companions adjacent and tightest bookings first
    const order = this.buildBranchOrder(problem);

    // 3. Try a quick greedy pass in branch order to tighten incumbent before DFS
    const greedySol = this.greedyPairAwareSolution(problem, order);
    const greedyCost = this.evaluateFullCost(problem, greedySol);
    if (greedyCost < bestCost) {
      bestCost = greedyCost;
      bestSol = greedySol;
    }

    // 4. Exact branch-and-bound DFS with tight pair-aware lower bounds and mutable scarcity state
    const current = new Array<number>(n).fill(-1);
    const usedRoom = new Array<boolean>(m).fill(false);
    const minRemainingSuffix = new Array<number>(order.length + 1).fill(0);
    for (let k = order.length - 1; k >= 0; k--) {
      const idx = order[k]!;
      const ctx = problem.batch[idx]!;
      const bestCand = problem.candidates[idx]?.[0];
      const floorCost = bestCand ? Math.min(bestCand.unaryCost, ctx.unassignedPenalty) : ctx.unassignedPenalty;
      minRemainingSuffix[k] = (minRemainingSuffix[k + 1] ?? 0) + floorCost;
    }

    const adjPartnerLists = problem.batch.map((b) =>
      b.adjTargets.fixedRooms.length === 0 ? b.adjTargets.batchIndices : [],
    );
    const sameFloorPartnerLists = problem.batch.map((b) =>
      b.sameFloorTargets.fixedRooms.length === 0 ? b.sameFloorTargets.batchIndices : [],
    );
    const incomingAdjLists: number[][] = Array.from({ length: n }, () => []);
    const incomingSameFloorLists: number[][] = Array.from({ length: n }, () => []);
    for (let i = 0; i < n; i++) {
      for (const p of adjPartnerLists[i] ?? []) {
        incomingAdjLists[p]?.push(i);
      }
      for (const p of sameFloorPartnerLists[i] ?? []) {
        incomingSameFloorLists[p]?.push(i);
      }
    }

    // Track placed noisy/quiet rooms per floor so incremental pairwise scoring matches
    // evaluateFullCost / computeIncrementalPairCost identically (one penalty per pair).
    const placedNoisyRoomsByFloor: number[][] = [[], [], [], [], []];
    const placedQuietRoomsByFloor: number[][] = [[], [], [], [], []];

    const scarcity = problem.scarcity;
    const scState = createInitialScarcityState(scarcity);
    const roomFloorByIdx = problem.rooms.map((r) => r.floor);
    const roomNumberByIdx = problem.rooms.map((r) => r.room);

    const mutateScarcity = (ctx: BatchBookingContext, room: RoomState, isHeld: boolean, dir: 1 | -1): void => {
      if (isHeld || room.repairPending) return;
      if (room.floor === 1) {
        scState.remCleanF1 -= dir;
        if (room.type === 'single') scState.remCleanF1Single -= dir;
        else if (room.type === 'double') scState.remCleanF1Double -= dir;
        else scState.remCleanF1Family -= dir;
        if (!ctx.stepFree) {
          scState.usedNonStepFreeF1 += dir;
          if (room.type === 'single') scState.usedNonStepFreeF1Single += dir;
          else if (room.type === 'double') scState.usedNonStepFreeF1Double += dir;
          else scState.usedNonStepFreeF1Family += dir;
        }
      }
      if (room.type === 'double') {
        scState.remCleanDouble -= dir;
        if (ctx.isUnnecessaryDoubleUpgradeIf) scState.usedUnnecessaryDouble += dir;
      } else if (room.type === 'family') {
        scState.remCleanFamily -= dir;
        if (ctx.isUnnecessaryFamilyUpgradeIf) scState.usedUnnecessaryFamily += dir;
      }
    };

    const quickPairCost = (bIdx: number, ctx: BatchBookingContext, room: RoomState): number => {
      let cost = 0;
      const roomNum = room.room;
      const floor = room.floor;

      // Companion constraints owned by bIdx
      const myAdj = adjPartnerLists[bIdx]!;
      for (let t = 0; t < myAdj.length; t++) {
        const otherIdx = myAdj[t]!;
        const otherRoomIdx = current[otherIdx] ?? -1;
        if (otherRoomIdx < 0) continue;
        const otherRoomNum = roomNumberByIdx[otherRoomIdx]!;
        if (!areRoomsAdjacent(roomNum, otherRoomNum)) {
          if (!ctx.allowSecondaryRelaxation) return -1;
          cost += areRoomsSameFloor(roomNum, otherRoomNum)
            ? ADJACENT_SAME_FLOOR_FAR_PENALTY
            : ADJACENT_DIFF_FLOOR_PENALTY;
        }
      }
      const mySame = sameFloorPartnerLists[bIdx]!;
      for (let t = 0; t < mySame.length; t++) {
        const otherIdx = mySame[t]!;
        const otherRoomIdx = current[otherIdx] ?? -1;
        if (otherRoomIdx < 0) continue;
        if ((roomFloorByIdx[otherRoomIdx] ?? -1) !== floor) {
          if (!ctx.allowSecondaryRelaxation) return -1;
          cost += SAME_FLOOR_VIOLATION_PENALTY;
        }
      }

      // Companion constraints referencing bIdx
      const incAdj = incomingAdjLists[bIdx]!;
      for (let t = 0; t < incAdj.length; t++) {
        const otherIdx = incAdj[t]!;
        const otherRoomIdx = current[otherIdx] ?? -1;
        if (otherRoomIdx < 0) continue;
        const otherRoomNum = roomNumberByIdx[otherRoomIdx]!;
        if (!areRoomsAdjacent(otherRoomNum, roomNum)) {
          if (!problem.batch[otherIdx]!.allowSecondaryRelaxation) return -1;
          cost += areRoomsSameFloor(otherRoomNum, roomNum)
            ? ADJACENT_SAME_FLOOR_FAR_PENALTY
            : ADJACENT_DIFF_FLOOR_PENALTY;
        }
      }
      const incSame = incomingSameFloorLists[bIdx]!;
      for (let t = 0; t < incSame.length; t++) {
        const otherIdx = incSame[t]!;
        const otherRoomIdx = current[otherIdx] ?? -1;
        if (otherRoomIdx < 0) continue;
        if ((roomFloorByIdx[otherRoomIdx] ?? -1) !== floor) {
          if (!problem.batch[otherIdx]!.allowSecondaryRelaxation) return -1;
          cost += SAME_FLOOR_VIOLATION_PENALTY;
        }
      }

      // Quiet vs noisy family/children coupling: sum every pair on the same floor so
      // DFS incremental cost and pruning bounds match evaluateFullCost identically.
      if (ctx.quiet) {
        const noisyOnFloor = placedNoisyRoomsByFloor[floor]!;
        for (let t = 0; t < noisyOnFloor.length; t++) {
          cost += areRoomsAdjacent(roomNum, noisyOnFloor[t]!)
            ? QUIET_ADJACENT_NOISE_PENALTY
            : QUIET_SAME_FLOOR_NOISE_PENALTY;
        }
      }
      if (ctx.noisy) {
        const quietOnFloor = placedQuietRoomsByFloor[floor]!;
        for (let t = 0; t < quietOnFloor.length; t++) {
          cost += areRoomsAdjacent(roomNum, quietOnFloor[t]!)
            ? QUIET_ADJACENT_NOISE_PENALTY
            : QUIET_SAME_FLOOR_NOISE_PENALTY;
        }
      }

      return cost;
    };

    let nodesVisited = 0;
    let hitCutoff = false;
    const deadlineMs = performance.now() + MAX_BNB_TIME_MS;

    const dfs = (depth: number, currentCost: number, currentScarcityPenalty: number): void => {
      if (hitCutoff) return;
      nodesVisited++;
      if (nodesVisited > MAX_BNB_NODES || ((nodesVisited & 255) === 0 && performance.now() > deadlineMs)) {
        hitCutoff = true;
        return;
      }

      if (depth === order.length) {
        if (currentCost < bestCost) {
          bestCost = currentCost;
          bestSol = current.slice();
        }
        return;
      }

      if (currentCost + (minRemainingSuffix[depth] ?? 0) >= bestCost) {
        return;
      }

      // Pair-aware admissible lower bound across remaining bookings (prunes massively!)
      let dynamicLB = 0;
      for (let k = depth; k < order.length; k++) {
        const remIdx = order[k]!;
        const remCtx = problem.batch[remIdx]!;
        const remCands = problem.candidates[remIdx] ?? [];
        let minAvail = remCtx.unassignedPenalty;
        for (let c = 0; c < remCands.length; c++) {
          const cand = remCands[c]!;
          if (usedRoom[cand.roomIdx]) continue;
          // Early exit: unary alone cannot beat current minAvail
          if (cand.unaryCost >= minAvail) break;
          const pc = quickPairCost(remIdx, remCtx, cand.room);
          if (pc < 0) continue;
          const totalEst = cand.unaryCost + pc;
          if (totalEst < minAvail) {
            minAvail = totalEst;
          }
          // If no pair penalty was added and candidates are sorted by unaryCost, we hit the min!
          if (pc === 0) break;
        }
        dynamicLB += minAvail;
        if (currentCost + dynamicLB >= bestCost) {
          return;
        }
      }

      const bIdx = order[depth]!;
      const ctx = problem.batch[bIdx]!;
      const cands = problem.candidates[bIdx] ?? [];

      const candIdxList: number[] = [];
      const candCostList: number[] = [];
      const candScarcityList: number[] = [];

      for (let c = 0; c < cands.length; c++) {
        const cand = cands[c]!;
        if (usedRoom[cand.roomIdx]) continue;
        const pc = quickPairCost(bIdx, ctx, cand.room);
        if (pc < 0) continue;
        mutateScarcity(ctx, cand.room, cand.isHeldFallback, 1);
        const nextScPenalty = computeScarcityPenalty(scarcity, scState);
        mutateScarcity(ctx, cand.room, cand.isHeldFallback, -1);
        const totalInc = cand.unaryCost + pc + (nextScPenalty - currentScarcityPenalty);
        if (currentCost + totalInc + (minRemainingSuffix[depth + 1] ?? 0) >= bestCost) {
          continue;
        }
        candIdxList.push(c);
        candCostList.push(totalInc);
        candScarcityList.push(nextScPenalty);
      }

      // Simple insertion sort (fast, zero-object allocation for <= 20 candidates)
      for (let i = 1; i < candIdxList.length; i++) {
        const keyIdx = candIdxList[i]!;
        const keyCost = candCostList[i]!;
        const keySc = candScarcityList[i]!;
        let j = i - 1;
        while (j >= 0 && (candCostList[j] ?? 0) > keyCost) {
          candIdxList[j + 1] = candIdxList[j]!;
          candCostList[j + 1] = candCostList[j]!;
          candScarcityList[j + 1] = candScarcityList[j]!;
          j--;
        }
        candIdxList[j + 1] = keyIdx;
        candCostList[j + 1] = keyCost;
        candScarcityList[j + 1] = keySc;
      }

      for (let i = 0; i < candIdxList.length; i++) {
        if (hitCutoff) break;
        const incCost = candCostList[i]!;
        const nextCost = currentCost + incCost;
        if (nextCost + (minRemainingSuffix[depth + 1] ?? 0) >= bestCost) {
          break;
        }
        const cand = cands[candIdxList[i]!]!;
        const room = cand.room;
        const floor = room.floor;

        usedRoom[cand.roomIdx] = true;
        current[bIdx] = cand.roomIdx;
        mutateScarcity(ctx, room, cand.isHeldFallback, 1);
        if (ctx.noisy) {
          placedNoisyRoomsByFloor[floor]!.push(room.room);
        }
        if (ctx.quiet) {
          placedQuietRoomsByFloor[floor]!.push(room.room);
        }

        dfs(depth + 1, nextCost, candScarcityList[i]!);

        if (ctx.quiet) {
          placedQuietRoomsByFloor[floor]!.pop();
        }
        if (ctx.noisy) {
          placedNoisyRoomsByFloor[floor]!.pop();
        }
        mutateScarcity(ctx, room, cand.isHeldFallback, -1);
        current[bIdx] = -1;
        usedRoom[cand.roomIdx] = false;
      }

      // Explore leaving this booking unassigned
      if (!hitCutoff) {
        const leaveCost = currentCost + ctx.unassignedPenalty;
        if (leaveCost + (minRemainingSuffix[depth + 1] ?? 0) < bestCost) {
          current[bIdx] = -1;
          dfs(depth + 1, leaveCost, currentScarcityPenalty);
        }
      }
    };

    dfs(0, 0, computeScarcityPenalty(scarcity, scState));

    return { solution: bestSol, hitCutoff };
  }

  private buildBranchOrder(problem: PreparedProblem): number[] {
    const n = problem.batch.length;
    const baseOrder = Array.from({ length: n }, (_, i) => i).sort((a, b) => {
      const ba = problem.batch[a]!;
      const bb = problem.batch[b]!;
      if (ba.stepFree !== bb.stepFree) return ba.stepFree ? -1 : 1;
      const aArr = ba.booking.status === 'arrived' ? 0 : ba.booking.status === 'staying' ? 0 : 1;
      const bArr = bb.booking.status === 'arrived' ? 0 : bb.booking.status === 'staying' ? 0 : 1;
      if (aArr !== bArr) return aArr - bArr;
      if (ba.waitMin !== bb.waitMin) return bb.waitMin - ba.waitMin;
      const aPair = ba.adjTargets.batchIndices.length + ba.sameFloorTargets.batchIndices.length > 0 ? 0 : 1;
      const bPair = bb.adjTargets.batchIndices.length + bb.sameFloorTargets.batchIndices.length > 0 ? 0 : 1;
      if (aPair !== bPair) return aPair - bPair;
      const aCount = problem.candidates[a]?.length ?? 0;
      const bCount = problem.candidates[b]?.length ?? 0;
      if (aCount !== bCount) return aCount - bCount;
      const aTier = ROOM_TIER_RANK[effectiveRequiredTier(ba.booking)];
      const bTier = ROOM_TIER_RANK[effectiveRequiredTier(bb.booking)];
      if (aTier !== bTier) return bTier - aTier;
      return a - b;
    });

    // Pull coupled companion partners immediately after the first placed member of their component
    const placed = new Set<number>();
    const grouped: number[] = [];
    const queue: number[] = [];

    for (const startIdx of baseOrder) {
      if (placed.has(startIdx)) continue;
      queue.push(startIdx);
      while (queue.length > 0) {
        const cur = queue.shift()!;
        if (placed.has(cur)) continue;
        placed.add(cur);
        grouped.push(cur);

        const ctx = problem.batch[cur]!;
        for (const partnerIdx of ctx.adjTargets.batchIndices) {
          if (!placed.has(partnerIdx)) queue.push(partnerIdx);
        }
        for (const partnerIdx of ctx.sameFloorTargets.batchIndices) {
          if (!placed.has(partnerIdx)) queue.push(partnerIdx);
        }
        for (let other = 0; other < n; other++) {
          if (placed.has(other)) continue;
          const oCtx = problem.batch[other]!;
          if (
            oCtx.adjTargets.batchIndices.includes(cur) ||
            oCtx.sameFloorTargets.batchIndices.includes(cur)
          ) {
            queue.push(other);
          }
        }
      }
    }

    return grouped;
  }

  private greedyPairAwareSolution(problem: PreparedProblem, order: number[]): number[] {
    const n = problem.batch.length;
    const m = problem.rooms.length;
    const current = new Array<number>(n).fill(-1);
    const usedRoom = new Array<boolean>(m).fill(false);

    let scarcityState = createInitialScarcityState(problem.scarcity);
    let scarcityPenalty = computeScarcityPenalty(problem.scarcity, scarcityState);

    for (const bIdx of order) {
      const ctx = problem.batch[bIdx]!;
      const cands = problem.candidates[bIdx] ?? [];
      let bestCand: SolverCandidate | null = null;
      let bestNextScarcity = scarcityState;
      let bestNextScarcityPenalty = scarcityPenalty;
      let bestCandCost = ctx.unassignedPenalty;

      for (const cand of cands) {
        if (usedRoom[cand.roomIdx]) continue;
        const pair = this.computeIncrementalPairCost(problem, bIdx, ctx, cand.room, current);
        if (!pair.validHardPair) continue;
        const nextScarcity = advanceScarcityState(scarcityState, ctx, cand.room, cand.isHeldFallback);
        const nextScarcityPenalty = computeScarcityPenalty(problem.scarcity, nextScarcity);
        const total = cand.unaryCost + pair.cost + (nextScarcityPenalty - scarcityPenalty);
        if (total < bestCandCost) {
          bestCandCost = total;
          bestCand = cand;
          bestNextScarcity = nextScarcity;
          bestNextScarcityPenalty = nextScarcityPenalty;
        }
      }

      if (bestCand) {
        usedRoom[bestCand.roomIdx] = true;
        current[bIdx] = bestCand.roomIdx;
        scarcityState = bestNextScarcity;
        scarcityPenalty = bestNextScarcityPenalty;
      }
    }

    return current;
  }

  private computeIncrementalPairCost(
    problem: PreparedProblem,
    bIdx: number,
    ctx: BatchBookingContext,
    room: RoomState,
    current: number[],
  ): { cost: number; validHardPair: boolean } {
    let cost = 0;

    for (let otherIdx = 0; otherIdx < problem.batch.length; otherIdx++) {
      if (otherIdx === bIdx) continue;
      const otherRoomIdx = current[otherIdx] ?? -1;
      if (otherRoomIdx < 0) continue;
      const otherRoom = problem.rooms[otherRoomIdx]!;
      const otherCtx = problem.batch[otherIdx]!;

      // My companion requirements against already-placed other
      if (ctx.adjTargets.batchIndices.includes(otherIdx) && ctx.adjTargets.fixedRooms.length === 0) {
        if (!areRoomsAdjacent(room.room, otherRoom.room)) {
          if (!ctx.allowSecondaryRelaxation) {
            return { cost: HUNGARIAN_INF, validHardPair: false };
          }
          cost += areRoomsSameFloor(room.room, otherRoom.room)
            ? ADJACENT_SAME_FLOOR_FAR_PENALTY
            : ADJACENT_DIFF_FLOOR_PENALTY;
        }
      }
      if (
        ctx.sameFloorTargets.batchIndices.includes(otherIdx) &&
        ctx.sameFloorTargets.fixedRooms.length === 0
      ) {
        if (!areRoomsSameFloor(room.room, otherRoom.room)) {
          if (!ctx.allowSecondaryRelaxation) {
            return { cost: HUNGARIAN_INF, validHardPair: false };
          }
          cost += SAME_FLOOR_VIOLATION_PENALTY;
        }
      }

      // Already-placed other's companion requirements against me
      if (otherCtx.adjTargets.batchIndices.includes(bIdx) && otherCtx.adjTargets.fixedRooms.length === 0) {
        if (!areRoomsAdjacent(otherRoom.room, room.room)) {
          if (!otherCtx.allowSecondaryRelaxation) {
            return { cost: HUNGARIAN_INF, validHardPair: false };
          }
          cost += areRoomsSameFloor(otherRoom.room, room.room)
            ? ADJACENT_SAME_FLOOR_FAR_PENALTY
            : ADJACENT_DIFF_FLOOR_PENALTY;
        }
      }
      if (
        otherCtx.sameFloorTargets.batchIndices.includes(bIdx) &&
        otherCtx.sameFloorTargets.fixedRooms.length === 0
      ) {
        if (!areRoomsSameFloor(otherRoom.room, room.room)) {
          if (!otherCtx.allowSecondaryRelaxation) {
            return { cost: HUNGARIAN_INF, validHardPair: false };
          }
          cost += SAME_FLOOR_VIOLATION_PENALTY;
        }
      }

      // Quiet vs noisy family/children coupling
      if (ctx.quiet && otherCtx.noisy) {
        if (areRoomsAdjacent(room.room, otherRoom.room)) {
          cost += QUIET_ADJACENT_NOISE_PENALTY;
        } else if (room.floor === otherRoom.floor) {
          cost += QUIET_SAME_FLOOR_NOISE_PENALTY;
        }
      }
      if (ctx.noisy && otherCtx.quiet) {
        if (areRoomsAdjacent(room.room, otherRoom.room)) {
          cost += QUIET_ADJACENT_NOISE_PENALTY;
        } else if (room.floor === otherRoom.floor) {
          cost += QUIET_SAME_FLOOR_NOISE_PENALTY;
        }
      }
    }

    return { cost, validHardPair: true };
  }

  private evaluateFullCost(problem: PreparedProblem, solution: number[]): number {
    const n = problem.batch.length;
    const assignedRooms = new Set<number>();
    let total = 0;

    let scarcityState = createInitialScarcityState(problem.scarcity);
    const partial = new Array<number>(n).fill(-1);

    for (let i = 0; i < n; i++) {
      const roomIdx = solution[i] ?? -1;
      const ctx = problem.batch[i]!;
      if (roomIdx < 0) {
        total += ctx.unassignedPenalty;
        continue;
      }
      if (assignedRooms.has(roomIdx)) return HUNGARIAN_INF;
      const room = problem.rooms[roomIdx];
      if (!room) return HUNGARIAN_INF;

      const cand = problem.candidates[i]?.find((c) => c.roomIdx === roomIdx);
      if (!cand) return HUNGARIAN_INF;

      const pair = this.computeIncrementalPairCost(problem, i, ctx, room, partial);
      if (!pair.validHardPair) return HUNGARIAN_INF;

      assignedRooms.add(roomIdx);
      partial[i] = roomIdx;
      total += cand.unaryCost + pair.cost;
      scarcityState = advanceScarcityState(scarcityState, ctx, room, cand.isHeldFallback);
    }

    return total + computeScarcityPenalty(problem.scarcity, scarcityState);
  }

  // -------------------------------------------------------------------------
  // Decision Reporting & Constraint Audit
  // -------------------------------------------------------------------------

  private buildDecisions(
    problem: PreparedProblem,
    solution: number[],
    hotelTimeMin: number,
    heldRooms: Set<number>,
    isMove: boolean,
    hitCutoff: boolean,
  ): AssignmentDecision[] {
    const decisions: AssignmentDecision[] = [];
    const partial = new Array<number>(problem.batch.length).fill(-1);
    let scarcityState = createInitialScarcityState(problem.scarcity);
    let scarcityPenalty = computeScarcityPenalty(problem.scarcity, scarcityState);

    for (let i = 0; i < problem.batch.length; i++) {
      const roomIdx = solution[i] ?? -1;
      if (roomIdx < 0) continue;

      const ctx = problem.batch[i]!;
      const room = problem.rooms[roomIdx]!;
      const cand = problem.candidates[i]?.find((c) => c.roomIdx === roomIdx);
      const pair = this.computeIncrementalPairCost(problem, i, ctx, room, partial);
      const nextScarcity = advanceScarcityState(scarcityState, ctx, room, cand?.isHeldFallback ?? false);
      const nextScarcityPenalty = computeScarcityPenalty(problem.scarcity, nextScarcity);
      const scarcityDelta = nextScarcityPenalty - scarcityPenalty;
      partial[i] = roomIdx;
      scarcityState = nextScarcity;
      scarcityPenalty = nextScarcityPenalty;

      const outcome = this.auditConstraints(problem, i, room, solution, heldRooms);
      if (hitCutoff) {
        outcome.relaxed.push(SEARCH_CUTOFF_TAG);
      }
      const score = (cand ? cand.unaryCost : 0) + (pair.validHardPair ? pair.cost : 0) + scarcityDelta;
      const reasonParts: string[] = [];

      if (isMove) {
        reasonParts.push(
          `Evacuate room ${ctx.booking.room ?? 'unknown'} -> room ${room.room} (${room.type}, Floor ${room.floor})`,
        );
      } else if (ctx.booking.status === 'arrived') {
        reasonParts.push(
          `Assign arrived guest (wait ${ctx.waitMin}m) -> room ${room.room} (${room.type}, Floor ${room.floor})`,
        );
      } else {
        const etaDelta =
          ctx.booking.arrivalTimeMin !== null ? ctx.booking.arrivalTimeMin - hotelTimeMin : null;
        reasonParts.push(
          `Pre-assign upcoming guest${etaDelta !== null ? ` (ETA ${etaDelta}m)` : ''} -> room ${room.room} (${room.type}, Floor ${room.floor})`,
        );
      }

      if (room.type !== ctx.booking.roomType) {
        reasonParts.push(`upgraded from ${ctx.booking.roomType}`);
      }
      if (outcome.usedHeldFallback) {
        reasonParts.push('used held room fallback near timeout');
      }
      if (outcome.usedRepairPending) {
        reasonParts.push('used room with pending non-urgent repair');
      }
      if (hitCutoff) {
        reasonParts.push('search cutoff reached; returned best incumbent (optimality not proven)');
      }
      if (outcome.relaxed.length > 0) {
        reasonParts.push(`relaxed: ${outcome.relaxed.join(', ')}`);
      }
      if (outcome.satisfied.length > 0) {
        reasonParts.push(`satisfied: ${outcome.satisfied.join(', ')}`);
      }

      decisions.push({
        bookingId: ctx.booking.bookingId,
        room: room.room,
        isMove,
        reason: reasonParts.join('; '),
        score,
        constraintsSatisfied: outcome.satisfied,
        constraintsRelaxed: outcome.relaxed,
      });
    }

    return decisions;
  }

  private auditConstraints(
    problem: PreparedProblem,
    bIdx: number,
    room: RoomState,
    solution: number[],
    heldRooms: Set<number>,
  ): EvaluatedConstraintOutcome {
    const ctx = problem.batch[bIdx]!;
    const c = ctx.constraints;
    const satisfied: string[] = [];
    const relaxed: string[] = [];

    if (ctx.stepFree) {
      if (room.floor === 1) satisfied.push('stepFree');
      else relaxed.push('stepFree');
    }
    if (ctx.hardRequiredFloor !== null) {
      if (room.floor === ctx.hardRequiredFloor) satisfied.push('noticeRequiredFloor');
      else relaxed.push('noticeRequiredFloor');
    }
    if (c.requiredFloor !== null) {
      if (room.floor === c.requiredFloor) satisfied.push('requiredFloor');
      else relaxed.push('requiredFloor');
    }
    if (c.minFloor !== null) {
      if (room.floor >= c.minFloor) satisfied.push('minFloor');
      else relaxed.push('minFloor');
    }
    if (c.maxFloor !== null) {
      if (room.floor <= c.maxFloor) satisfied.push('maxFloor');
      else relaxed.push('maxFloor');
    }
    if (c.forbiddenFloors.length > 0) {
      if (!c.forbiddenFloors.includes(room.floor)) satisfied.push('forbiddenFloors');
      else relaxed.push('forbiddenFloors');
    }
    if (c.forbiddenRooms.length > 0) {
      if (!c.forbiddenRooms.includes(room.room)) satisfied.push('forbiddenRooms');
      else relaxed.push('forbiddenRooms');
    }
    if (c.preferredRoom !== null) {
      if (room.room === c.preferredRoom) satisfied.push('preferredRoom');
      else relaxed.push('preferredRoom');
    }
    if (c.requiredMinTier !== null) {
      if (ROOM_TIER_RANK[room.type] >= ROOM_TIER_RANK[c.requiredMinTier]) {
        satisfied.push('requiredMinTier');
      } else {
        relaxed.push('requiredMinTier');
      }
    }

    if (ctx.quiet) {
      let noisyConflict = false;
      for (const occ of problem.fixedOccupants) {
        if (occ.noisy && occ.floor === room.floor) {
          noisyConflict = true;
          break;
        }
      }
      if (!noisyConflict) {
        for (let otherIdx = 0; otherIdx < problem.batch.length; otherIdx++) {
          if (otherIdx === bIdx) continue;
          const otherRoomIdx = solution[otherIdx] ?? -1;
          if (otherRoomIdx < 0) continue;
          const otherCtx = problem.batch[otherIdx]!;
          const otherRoom = problem.rooms[otherRoomIdx]!;
          if (otherCtx.noisy && otherRoom.floor === room.floor) {
            noisyConflict = true;
            break;
          }
        }
      }
      if (noisyConflict) relaxed.push('quiet');
      else satisfied.push('quiet');
    }

    const unit = roomUnit(room.room);
    if (c.awayFromElevator) {
      if (unit >= 3) satisfied.push('awayFromElevator');
      else relaxed.push('awayFromElevator');
    }
    if (c.nearElevator) {
      if (unit <= 2) satisfied.push('nearElevator');
      else relaxed.push('nearElevator');
    }

    const resolvedAdjRooms = this.collectResolvedPartnerRooms(ctx.adjTargets, problem, solution);
    if (resolvedAdjRooms.length > 0) {
      if (resolvedAdjRooms.some((p) => areRoomsAdjacent(room.room, p))) {
        satisfied.push('adjacentToGuest');
      } else {
        relaxed.push('adjacentToGuest');
      }
    }

    const resolvedSameFloorRooms = this.collectResolvedPartnerRooms(
      ctx.sameFloorTargets,
      problem,
      solution,
    );
    if (resolvedSameFloorRooms.length > 0) {
      if (resolvedSameFloorRooms.some((p) => areRoomsSameFloor(room.room, p))) {
        satisfied.push('sameFloorAsGuest');
      } else {
        relaxed.push('sameFloorAsGuest');
      }
    }

    const usedHeldFallback = heldRooms.has(room.room);
    if (usedHeldFallback) {
      relaxed.push('heldRoomAvoidance');
    }

    const usedRepairPending = room.repairPending;
    if (usedRepairPending) {
      relaxed.push('repairPendingAvoidance');
    }

    return { satisfied, relaxed, usedHeldFallback, usedRepairPending };
  }

  private collectResolvedPartnerRooms(
    target: CompanionTarget,
    problem: PreparedProblem,
    solution: number[],
  ): number[] {
    const rooms: number[] = [...target.fixedRooms];
    for (const partnerIdx of target.batchIndices) {
      const pRoomIdx = solution[partnerIdx] ?? -1;
      if (pRoomIdx >= 0) {
        const pRoom = problem.rooms[pRoomIdx];
        if (pRoom) rooms.push(pRoom.room);
      }
    }
    return rooms;
  }
}
