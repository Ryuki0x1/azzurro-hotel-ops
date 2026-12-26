import { describe, expect, it, vi } from 'vitest';
import {
  CLEAN_SLA_MIN,
  REPAIR_SLA_MIN,
  ROOM_NUMBERS,
  ROOM_TIER_RANK,
  floorFromNumber,
  roomTypeFromNumber,
  type AssignmentDecision,
  type BookingConstraints,
  type BookingRecord,
  type RepairTask,
  type RoomState,
  type RoomType,
} from '../src/types/contracts.js';
import {
  HELD_FALLBACK_MIN_WAIT_MIN,
  SECONDARY_RELAX_MIN_WAIT_MIN,
  checkRoomAssignmentEligibility,
} from '../src/api/eligibility.js';
import { validateAssign } from '../src/api/guards.js';
import { RoomSolver } from '../src/planner/roomSolver.js';
import { ResourceScheduler } from '../src/planner/resourceScheduler.js';

// ---------------------------------------------------------------------------
// Test Factories
// ---------------------------------------------------------------------------

function makeRoom(room: number, overrides: Partial<RoomState> = {}): RoomState {
  return {
    room,
    floor: floorFromNumber(room),
    type: roomTypeFromNumber(room),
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

function makeHotelRooms(overridesByRoom: Partial<Record<number, Partial<RoomState>>> = {}): RoomState[] {
  return ROOM_NUMBERS.map((room) => makeRoom(room, overridesByRoom[room] ?? {}));
}

function makeConstraints(overrides: Partial<BookingConstraints> = {}): BookingConstraints {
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
    source: 'deterministic',
    rawCommentHash: 'test',
    ...overrides,
  };
}

function makeBooking(overrides: Partial<BookingRecord> & { bookingId: string; guest: string }): BookingRecord {
  return {
    roomType: 'single',
    children: 0,
    stepFree: false,
    nights: 1,
    status: 'arrived',
    room: null,
    comment: '',
    arrivalTime: '10:00',
    arrivalTimeMin: 600,
    checkoutDue: null,
    checkoutDueMin: null,
    arrivedAtMin: 600,
    checkedOutAtMin: null,
    lastEventId: 1,
    constraints: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// RoomSolver Tests
// ---------------------------------------------------------------------------

describe('RoomSolver', () => {
  const solver = new RoomSolver();

  it('preserves Floor 1 for an upcoming step_free arrival via 180m lookahead', () => {
    // Only 101 (Floor 1 single) and 201 (Floor 2 single) are clean right now.
    const rooms = makeHotelRooms();
    for (const r of rooms) {
      if (r.room !== 101 && r.room !== 201) {
        r.clean = false;
      }
    }

    const bookings: BookingRecord[] = [
      makeBooking({
        bookingId: 'B1',
        guest: 'Normal Guest',
        roomType: 'single',
        status: 'arrived',
        arrivedAtMin: 600,
        constraints: makeConstraints({ preferredRoom: 101 }), // even with soft preference for 101!
      }),
      makeBooking({
        bookingId: 'B2',
        guest: 'Accessible Arrival',
        roomType: 'single',
        stepFree: true,
        status: 'upcoming',
        arrivalTime: '11:30',
        arrivalTimeMin: 690, // 90m away (inside 180m lookahead, outside 15m pre-assign lead)
      }),
    ];

    const decisions = solver.planAssignments({
      rooms,
      bookings,
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [],
      preAssignLeadMinutes: 15,
    });

    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.bookingId).toBe('B1');
    expect(decisions[0]?.room).toBe(201);
    expect(decisions[0]?.isMove).toBe(false);
    expect(decisions[0]?.constraintsRelaxed).toContain('preferredRoom');
  });

  it('never places a step_free booking off Floor 1 even when Floor 1 is full and timeout is near', () => {
    const rooms = makeHotelRooms();
    for (const r of rooms) {
      if (r.floor === 1) {
        r.occupiedBy = `Occupied-${r.room}`;
      }
    }

    const bookings: BookingRecord[] = [
      makeBooking({
        bookingId: 'B-SF1',
        guest: 'Wheelchair Guest',
        roomType: 'single',
        stepFree: true,
        status: 'arrived',
        arrivedAtMin: 572, // waiting 28m, right before 30m limit
      }),
      makeBooking({
        bookingId: 'B-SF2',
        guest: 'Comment StepFree Guest',
        roomType: 'double',
        stepFree: false,
        status: 'arrived',
        arrivedAtMin: 575,
        constraints: makeConstraints({ requiresStepFree: true }),
      }),
    ];

    const decisions = solver.planAssignments({
      rooms,
      bookings,
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [],
      preAssignLeadMinutes: 15,
    });

    expect(decisions).toHaveLength(0);
  });

  it('never assigns occupied, dirty, cleanerInside, repairActive, repairUrgent, blocked, or held rooms before fallback', () => {
    const rooms = makeHotelRooms({
      101: { occupiedBy: 'G1' },
      102: { clean: false },
      103: { cleanerInside: true },
      104: { repairActive: true },
      105: { repairPending: true, repairUrgent: true },
      201: { blockedByNotice: true },
      202: { assignedBookingId: 'B-EXISTING' },
      203: { clean: true }, // floor 2 blocked
      204: { clean: true }, // floor 2 blocked
      205: { clean: true }, // floor 2 blocked
      301: { clean: true }, // held
      302: { clean: true }, // forbiddenRooms
      303: { clean: true }, // valid double (upgrade)
      304: { clean: false },
      305: { clean: false },
      401: { clean: false },
      402: { clean: false },
      403: { clean: false },
      404: { clean: false },
      405: { clean: false },
    });

    const bookings: BookingRecord[] = [
      makeBooking({
        bookingId: 'B-EXISTING',
        guest: 'Already Staying',
        roomType: 'single',
        status: 'staying',
        room: 202,
      }),
      makeBooking({
        bookingId: 'B-NEW',
        guest: 'New Guest',
        roomType: 'single',
        status: 'arrived',
        arrivedAtMin: 595,
        constraints: makeConstraints({ forbiddenRooms: [302] }),
      }),
    ];

    const decisions = solver.planAssignments({
      rooms,
      bookings,
      hotelTimeMin: 600,
      blockedFloors: [2],
      heldRooms: [301],
      preAssignLeadMinutes: 15,
    });

    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.bookingId).toBe('B-NEW');
    expect(decisions[0]?.room).toBe(303);
    expect(decisions[0]?.constraintsSatisfied).toContain('forbiddenRooms');
  });

  it('never moves already-staying or pre-assigned bookings in planAssignments', () => {
    const rooms = makeHotelRooms({
      201: { occupiedBy: 'Staying Guest', assignedBookingId: 'B-STAY' },
    });
    const bookings: BookingRecord[] = [
      makeBooking({
        bookingId: 'B-STAY',
        guest: 'Staying Guest',
        roomType: 'single',
        status: 'staying',
        room: 201,
        constraints: makeConstraints({ requiredFloor: 4, preferredRoom: 401 }), // unsatisfied!
      }),
      makeBooking({
        bookingId: 'B-PRE',
        guest: 'Preassigned Guest',
        roomType: 'single',
        status: 'upcoming',
        room: 301,
        arrivalTimeMin: 605,
      }),
    ];

    const decisions = solver.planAssignments({
      rooms,
      bookings,
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [],
      preAssignLeadMinutes: 15,
    });

    expect(decisions).toHaveLength(0);
  });

  it('preserves tier upgrades when matching tier exists, upgrades when full, and never downgrades', () => {
    // Part 1: Single stays in single even if doubles/family are free
    const roomsAll = makeHotelRooms();
    const d1 = solver.planAssignments({
      rooms: roomsAll,
      bookings: [makeBooking({ bookingId: 'S1', guest: 'Solo', roomType: 'single', arrivedAtMin: 600 })],
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [],
      preAssignLeadMinutes: 15,
    });
    expect(d1).toHaveLength(1);
    expect(roomTypeFromNumber(d1[0]!.room)).toBe('single');
    expect(floorFromNumber(d1[0]!.room)).toBeGreaterThanOrEqual(2);

    // Part 2: Singles full -> single cleanly upgrades to double (not family!)
    const noSingles = makeHotelRooms();
    for (const r of noSingles) {
      if (r.type === 'single') r.occupiedBy = `Occ-${r.room}`;
    }
    const d2 = solver.planAssignments({
      rooms: noSingles,
      bookings: [makeBooking({ bookingId: 'S2', guest: 'Solo2', roomType: 'single', arrivedAtMin: 600 })],
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [],
      preAssignLeadMinutes: 15,
    });
    expect(d2).toHaveLength(1);
    expect(roomTypeFromNumber(d2[0]!.room)).toBe('double');

    // Part 3: Family booking with only singles & doubles clean -> unassigned (never downgrades!)
    const noFamily = makeHotelRooms();
    for (const r of noFamily) {
      if (r.type === 'family') r.clean = false;
    }
    const d3 = solver.planAssignments({
      rooms: noFamily,
      bookings: [makeBooking({ bookingId: 'F1', guest: 'Family', roomType: 'family', arrivedAtMin: 575 })],
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [],
      preAssignLeadMinutes: 15,
    });
    expect(d3).toHaveLength(0);
  });

  it('resolves adjacentToGuest and sameFloorAsGuest case-insensitively against staying and paired upcoming guests', () => {
    // Part 1: Staying companion in 202 -> adjacentToGuest gets 201 or 203
    const rooms1 = makeHotelRooms({
      202: { occupiedBy: 'Alice Smith', assignedBookingId: 'B-ALICE' },
      201: { occupiedBy: 'Other' }, // force 203
    });
    const d1 = solver.planAssignments({
      rooms: rooms1,
      bookings: [
        makeBooking({
          bookingId: 'B-ALICE',
          guest: 'Alice Smith',
          roomType: 'single',
          status: 'staying',
          room: 202,
        }),
        makeBooking({
          bookingId: 'B-BOB',
          guest: 'Bob Jones',
          roomType: 'single',
          status: 'arrived',
          arrivedAtMin: 600,
          constraints: makeConstraints({ adjacentToGuest: '  alice smith ' }),
        }),
      ],
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [],
      preAssignLeadMinutes: 15,
    });
    expect(d1).toHaveLength(1);
    expect(d1[0]?.room).toBe(203);
    expect(d1[0]?.constraintsSatisfied).toContain('adjacentToGuest');

    // Part 2: Paired upcoming arrivals in the same pre-assign batch
    const rooms2 = makeHotelRooms();
    for (const r of rooms2) {
      if (![201, 202, 301, 401].includes(r.room)) r.clean = false;
    }
    const d2 = solver.planAssignments({
      rooms: rooms2,
      bookings: [
        makeBooking({
          bookingId: 'P1',
          guest: 'Maya Lin',
          roomType: 'single',
          status: 'upcoming',
          arrivalTimeMin: 605,
          constraints: makeConstraints({ adjacentToGuest: 'NOAH LIN' }),
        }),
        makeBooking({
          bookingId: 'P2',
          guest: 'Noah Lin',
          roomType: 'single',
          status: 'upcoming',
          arrivalTimeMin: 610,
        }),
      ],
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [],
      preAssignLeadMinutes: 15,
    });
    expect(d2).toHaveLength(2);
    const p1 = d2.find((d) => d.bookingId === 'P1')!;
    const p2 = d2.find((d) => d.bookingId === 'P2')!;
    expect(floorFromNumber(p1.room)).toBe(floorFromNumber(p2.room));
    expect(Math.abs(p1.room - p2.room)).toBe(1);
    expect(p1.constraintsSatisfied).toContain('adjacentToGuest');

    // Part 3: sameFloorAsGuest against staying companion on Floor 4
    const rooms3 = makeHotelRooms({
      405: { occupiedBy: 'Elena', assignedBookingId: 'B-ELENA' },
    });
    const d3 = solver.planAssignments({
      rooms: rooms3,
      bookings: [
        makeBooking({
          bookingId: 'B-ELENA',
          guest: 'Elena',
          roomType: 'family',
          status: 'staying',
          room: 405,
        }),
        makeBooking({
          bookingId: 'B-COUSIN',
          guest: 'Marco',
          roomType: 'single',
          status: 'arrived',
          arrivedAtMin: 600,
          constraints: makeConstraints({ sameFloorAsGuest: 'elena' }),
        }),
      ],
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [],
      preAssignLeadMinutes: 15,
    });
    expect(d3).toHaveLength(1);
    expect(floorFromNumber(d3[0]!.room)).toBe(4);
    expect(d3[0]?.constraintsSatisfied).toContain('sameFloorAsGuest');
  });

  it('respects quiet (away from families/children & elevator), floor ranges, forbiddenFloors, and preferredRoom', () => {
    const rooms = makeHotelRooms({
      205: { occupiedBy: 'Family With Kids', assignedBookingId: 'B-FAM' },
      305: { occupiedBy: 'Single Parent', assignedBookingId: 'B-KIDS' },
    });
    const bookings: BookingRecord[] = [
      makeBooking({
        bookingId: 'B-FAM',
        guest: 'Family With Kids',
        roomType: 'family',
        children: 2,
        status: 'staying',
        room: 205,
      }),
      makeBooking({
        bookingId: 'B-KIDS',
        guest: 'Single Parent',
        roomType: 'single',
        children: 1,
        status: 'staying',
        room: 305,
      }),
      makeBooking({
        bookingId: 'B-QUIET',
        guest: 'Light Sleeper',
        roomType: 'single',
        status: 'arrived',
        arrivedAtMin: 600,
        constraints: makeConstraints({
          quiet: true,
          minFloor: 2,
          forbiddenFloors: [3],
        }),
      }),
      makeBooking({
        bookingId: 'B-PREF',
        guest: 'Regular Guest',
        roomType: 'double',
        status: 'arrived',
        arrivedAtMin: 600,
        constraints: makeConstraints({
          preferredRoom: 204,
          maxFloor: 3,
        }),
      }),
    ];

    const decisions = solver.planAssignments({
      rooms,
      bookings,
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [],
      preAssignLeadMinutes: 15,
    });

    const quietDecision = decisions.find((d) => d.bookingId === 'B-QUIET')!;
    const prefDecision = decisions.find((d) => d.bookingId === 'B-PREF')!;

    // Floor 2 has B-FAM, Floor 3 is forbidden and has B-KIDS -> quiet guest gets Floor 4, away from elevator (402 not 401!)
    expect(quietDecision.room).toBe(402);
    expect(quietDecision.constraintsSatisfied).toEqual(
      expect.arrayContaining(['quiet', 'minFloor', 'forbiddenFloors']),
    );

    expect(prefDecision.room).toBe(204);
    expect(prefDecision.constraintsSatisfied).toEqual(
      expect.arrayContaining(['preferredRoom', 'maxFloor']),
    );
  });

  it('gracefully relaxes constraints when an arrived guest waits toward timeout while keeping hard rules intact', () => {
    const rooms = makeHotelRooms();
    for (const r of rooms) {
      if (r.room !== 203 && r.room !== 101) {
        r.occupiedBy = `Occ-${r.room}`;
      }
    }
    // 101 is held, 203 is free double (only non-held clean room on Floor 2).
    const bookingWithFloorReq = makeBooking({
      bookingId: 'B-WAIT',
      guest: 'Patient Guest',
      roomType: 'single',
      status: 'arrived',
      arrivedAtMin: 595, // waiting 5m (< 10m threshold)
      constraints: makeConstraints({ requiredFloor: 4, forbiddenFloors: [2] }),
    });

    // At 5m wait, secondary floor constraints are NOT relaxed yet -> stays unassigned waiting for Floor 4.
    const early = solver.planAssignments({
      rooms,
      bookings: [bookingWithFloorReq],
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [101],
      preAssignLeadMinutes: 15,
    });
    expect(early).toHaveLength(0);

    // At 12m wait (>= 10m, < 18m), relaxes secondary constraints to 203 without touching held room 101.
    const mid = solver.planAssignments({
      rooms,
      bookings: [{ ...bookingWithFloorReq, arrivedAtMin: 588 }],
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [101],
      preAssignLeadMinutes: 15,
    });
    expect(mid).toHaveLength(1);
    expect(mid[0]?.room).toBe(203);
    expect(mid[0]?.constraintsRelaxed).toEqual(
      expect.arrayContaining(['requiredFloor', 'forbiddenFloors']),
    );

    // At 20m wait (>= 18m), held room fallback is allowed for non-step_free guest when nothing else is free.
    const roomsOnlyHeld = makeHotelRooms();
    for (const r of roomsOnlyHeld) {
      if (r.room !== 101) r.clean = false;
    }
    const late = solver.planAssignments({
      rooms: roomsOnlyHeld,
      bookings: [{ ...bookingWithFloorReq, arrivedAtMin: 580 }],
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [101],
      preAssignLeadMinutes: 15,
    });
    expect(late).toHaveLength(1);
    expect(late[0]?.room).toBe(101);
    expect(late[0]?.constraintsRelaxed).toContain('heldRoomAvoidance');

    // Step-free guest waiting 25m STILL cannot violate hard stepFree/tier rules.
    const roomsOnlyFloor2Dirty = makeHotelRooms();
    for (const r of roomsOnlyFloor2Dirty) {
      if (r.floor === 1) r.clean = false;
    }
    const stepFreeLate = solver.planAssignments({
      rooms: roomsOnlyFloor2Dirty,
      bookings: [
        makeBooking({
          bookingId: 'B-SF-LATE',
          guest: 'StepFree Waiter',
          roomType: 'single',
          stepFree: true,
          status: 'arrived',
          arrivedAtMin: 575,
        }),
      ],
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [],
      preAssignLeadMinutes: 15,
    });
    expect(stepFreeLate).toHaveLength(0);
  });

  it('produces minimum-disruption notice relocations and identifies priorityCleanRooms when clean rooms run short', () => {
    const rooms = makeHotelRooms({
      301: { occupiedBy: 'Evac Single', assignedBookingId: 'E1' },
      305: { occupiedBy: 'Evac Family', assignedBookingId: 'E2' },
      // Only one clean single on Floor 2 (201), NO clean family rooms anywhere, one dirty vacant family (405).
      201: { clean: true },
      202: { clean: false },
      203: { occupiedBy: 'Stay1' },
      204: { occupiedBy: 'Stay2' },
      205: { occupiedBy: 'Stay3' },
      101: { occupiedBy: 'Stay4' },
      102: { occupiedBy: 'Stay5' },
      103: { occupiedBy: 'Stay6' },
      104: { occupiedBy: 'Stay7' },
      105: { clean: false }, // dirty family on Floor 1 (fallback), 405 is dirty family on Floor 4 (preferred!)
      401: { occupiedBy: 'Stay8' },
      402: { occupiedBy: 'Stay9' },
      403: { occupiedBy: 'Stay10' },
      404: { occupiedBy: 'Stay11' },
      405: { clean: false },
    });

    const bookings: BookingRecord[] = [
      makeBooking({
        bookingId: 'E1',
        guest: 'Evac Single',
        roomType: 'single',
        status: 'staying',
        room: 301,
      }),
      makeBooking({
        bookingId: 'E2',
        guest: 'Evac Family',
        roomType: 'family',
        children: 2,
        status: 'staying',
        room: 305,
      }),
    ];

    const plan = solver.planNoticeRelocations({
      rooms,
      bookings,
      affectedBookingIds: ['E1', 'E2'],
      hotelTimeMin: 720,
      blockedFloors: [3],
    });

    expect(plan.moves).toHaveLength(1);
    expect(plan.moves[0]?.bookingId).toBe('E1');
    expect(plan.moves[0]?.room).toBe(201);
    expect(plan.moves[0]?.isMove).toBe(true);
    expect(plan.moves[0]?.reason).toContain('301');

    expect(plan.unresolvedBookingIds).toEqual(['E2']);
    // Must prefer 405 (Floor 4 family) over 105 (Floor 1 family) to preserve Floor 1!
    expect(plan.priorityCleanRooms).toEqual([405]);
  });

  it('evacuates step_free booking only to Floor 1 and prioritizes Floor 1 dirty room if full', () => {
    const rooms = makeHotelRooms({
      101: { occupiedBy: 'SF Guest', assignedBookingId: 'E-SF' },
      102: { clean: false },
      103: { occupiedBy: 'Other1' },
      104: { occupiedBy: 'Other2' },
      105: { occupiedBy: 'Other3' },
    });
    const bookings: BookingRecord[] = [
      makeBooking({
        bookingId: 'E-SF',
        guest: 'SF Guest',
        roomType: 'single',
        stepFree: true,
        status: 'staying',
        room: 101,
      }),
    ];

    const plan = solver.planNoticeRelocations({
      rooms,
      bookings,
      affectedBookingIds: ['E-SF'],
      hotelTimeMin: 720,
      blockedFloors: [],
      blockedRooms: [101],
    });

    expect(plan.moves).toHaveLength(0);
    expect(plan.unresolvedBookingIds).toEqual(['E-SF']);
    expect(plan.priorityCleanRooms).toEqual([102]);
  });

  // -------------------------------------------------------------------------
  // R-02 M08: Notice relocation requiredFloorByBookingId hard override
  // -------------------------------------------------------------------------

  it('enforces requiredFloorByBookingId as a hard floor constraint on clean relocation and dirty fallback (M08)', () => {
    // Part 1: Elevator outage mobility guest — dirty Floor 1 (102) & clean Floor 2 (202) & clean Floor 3 (302).
    // MUST refuse Floor 2 and Floor 3, stay unresolved, and prioritize dirty Floor 1 room 102.
    const dirtyF1Rooms = makeHotelRooms({
      101: { occupiedBy: 'F1-Occ1' },
      102: { clean: false, dirtySinceMin: 710 },
      103: { occupiedBy: 'F1-Occ3' },
      104: { occupiedBy: 'F1-Occ4' },
      105: { occupiedBy: 'F1-Occ5' },
      202: { clean: true },
      301: { occupiedBy: 'Mobility Guest', assignedBookingId: 'B-MOB' },
      302: { clean: true },
    });
    const mobBooking = makeBooking({
      bookingId: 'B-MOB',
      guest: 'Mobility Guest',
      roomType: 'single',
      stepFree: false, // NOT marked stepFree on the booking itself; enforced via notice override!
      status: 'staying',
      room: 301,
      constraints: makeConstraints({ requiredFloor: 3, forbiddenFloors: [1] }), // override must win!
    });

    const dirtyFallbackPlan = solver.planNoticeRelocations({
      rooms: dirtyF1Rooms,
      bookings: [mobBooking],
      affectedBookingIds: ['B-MOB'],
      hotelTimeMin: 720,
      blockedFloors: [],
      blockedRooms: [301],
      requiredFloorByBookingId: { 'B-MOB': 1 },
    });
    expect(dirtyFallbackPlan.moves).toHaveLength(0);
    expect(dirtyFallbackPlan.unresolvedBookingIds).toEqual(['B-MOB']);
    expect(dirtyFallbackPlan.priorityCleanRooms).toEqual([102]);

    // Part 2: Multi-booking relocation — B-MOB (override Floor 1) alongside B-NORM (no override).
    // B-NORM takes clean Floor 2 (202); B-MOB still refuses Floor 2 (clean 202 and dirty 201) and prioritizes 102.
    const mixedRooms = makeHotelRooms({
      101: { occupiedBy: 'F1-Occ1' },
      102: { clean: false, dirtySinceMin: 710 },
      103: { occupiedBy: 'F1-Occ3' },
      104: { occupiedBy: 'F1-Occ4' },
      105: { occupiedBy: 'F1-Occ5' },
      201: { clean: false, dirtySinceMin: 600 },
      202: { clean: true },
      301: { occupiedBy: 'Mobility Guest', assignedBookingId: 'B-MOB' },
      303: { occupiedBy: 'Normal Evac', assignedBookingId: 'B-NORM' },
    });
    const normBooking = makeBooking({
      bookingId: 'B-NORM',
      guest: 'Normal Evac',
      roomType: 'single',
      status: 'staying',
      room: 303,
    });

    const mixedPlan = solver.planNoticeRelocations({
      rooms: mixedRooms,
      bookings: [mobBooking, normBooking],
      affectedBookingIds: ['B-MOB', 'B-NORM'],
      hotelTimeMin: 720,
      blockedFloors: [3],
      requiredFloorByBookingId: { 'B-MOB': 1 },
    });
    expect(mixedPlan.moves).toHaveLength(1);
    expect(mixedPlan.moves[0]?.bookingId).toBe('B-NORM');
    expect(mixedPlan.moves[0]?.room).toBe(202);
    expect(mixedPlan.unresolvedBookingIds).toEqual(['B-MOB']);
    expect(mixedPlan.priorityCleanRooms).toEqual([102]);

    // Part 3: Clean Floor 1 (102) available alongside clean Floor 2 (202) and a lookahead stepFree arrival.
    // B-MOB MUST relocate to clean Floor 1 (102), never Floor 2.
    const cleanF1Rooms = makeHotelRooms({
      101: { occupiedBy: 'F1-Occ1' },
      102: { clean: true },
      103: { occupiedBy: 'F1-Occ3' },
      104: { occupiedBy: 'F1-Occ4' },
      105: { occupiedBy: 'F1-Occ5' },
      202: { clean: true },
      301: { occupiedBy: 'Mobility Guest', assignedBookingId: 'B-MOB' },
      302: { clean: true },
    });
    const lookaheadStepFree = makeBooking({
      bookingId: 'L-SF',
      guest: 'Later StepFree',
      roomType: 'single',
      stepFree: true,
      status: 'upcoming',
      arrivalTimeMin: 780,
    });

    const cleanRelocPlan = solver.planNoticeRelocations({
      rooms: cleanF1Rooms,
      bookings: [mobBooking, lookaheadStepFree],
      affectedBookingIds: ['B-MOB'],
      hotelTimeMin: 720,
      blockedFloors: [],
      blockedRooms: [301],
      requiredFloorByBookingId: { 'B-MOB': 1 },
    });
    expect(cleanRelocPlan.moves).toHaveLength(1);
    expect(cleanRelocPlan.moves[0]?.bookingId).toBe('B-MOB');
    expect(cleanRelocPlan.moves[0]?.room).toBe(102);
    expect(cleanRelocPlan.moves[0]?.isMove).toBe(true);
    expect(cleanRelocPlan.moves[0]?.constraintsSatisfied).toContain('noticeRequiredFloor');
    expect(cleanRelocPlan.moves[0]?.constraintsRelaxed).toEqual(
      expect.arrayContaining(['requiredFloor', 'forbiddenFloors']),
    );
    expect(cleanRelocPlan.unresolvedBookingIds).toEqual([]);
    expect(cleanRelocPlan.priorityCleanRooms).toEqual([]);

    const guardRes = validateAssign(
      { booking_id: 'B-MOB', room: 102 },
      cleanF1Rooms.find((r) => r.room === 102),
      mobBooking,
      {
        allowMove: true,
        moveReason: cleanRelocPlan.moves[0]!.reason,
        blockedFloors: [],
        heldRooms: [],
        bookings: [mobBooking, lookaheadStepFree],
      },
    );
    expect(guardRes.allowed).toBe(true);

    // Part 4: Floor 1 completely full (no clean or dirty vacant Floor 1 room) — refuses Floor 2 clean AND Floor 2 dirty!
    const fullF1Rooms = makeHotelRooms({
      101: { occupiedBy: 'F1-Occ1' },
      102: { occupiedBy: 'F1-Occ2' },
      103: { occupiedBy: 'F1-Occ3' },
      104: { occupiedBy: 'F1-Occ4' },
      105: { occupiedBy: 'F1-Occ5' },
      202: { clean: true },
      203: { clean: false, dirtySinceMin: 600 },
      301: { occupiedBy: 'Mobility Guest', assignedBookingId: 'B-MOB' },
    });
    const noF1Plan = solver.planNoticeRelocations({
      rooms: fullF1Rooms,
      bookings: [mobBooking],
      affectedBookingIds: ['B-MOB'],
      hotelTimeMin: 720,
      blockedFloors: [],
      blockedRooms: [301],
      requiredFloorByBookingId: { 'B-MOB': 1 },
    });
    expect(noF1Plan.moves).toHaveLength(0);
    expect(noF1Plan.unresolvedBookingIds).toEqual(['B-MOB']);
    expect(noF1Plan.priorityCleanRooms).toEqual([]);
  });

  it('solves 20 rooms + 12 mixed bookings well under 50ms', () => {
    const rooms = makeHotelRooms({
      101: { occupiedBy: 'Existing1', assignedBookingId: 'X1' },
      205: { occupiedBy: 'ExistingFam', assignedBookingId: 'X2' },
      304: { clean: false },
    });

    const bookings: BookingRecord[] = [
      makeBooking({ bookingId: 'X1', guest: 'Existing1', roomType: 'single', status: 'staying', room: 101 }),
      makeBooking({
        bookingId: 'X2',
        guest: 'ExistingFam',
        roomType: 'family',
        children: 2,
        status: 'staying',
        room: 205,
      }),
      makeBooking({ bookingId: 'B01', guest: 'G1', roomType: 'single', stepFree: true, arrivedAtMin: 590 }),
      makeBooking({ bookingId: 'B02', guest: 'G2', roomType: 'double', stepFree: true, arrivedAtMin: 592 }),
      makeBooking({ bookingId: 'B03', guest: 'G3', roomType: 'family', children: 2, arrivedAtMin: 595 }),
      makeBooking({
        bookingId: 'B04',
        guest: 'G4',
        roomType: 'single',
        arrivedAtMin: 594,
        constraints: makeConstraints({ quiet: true, minFloor: 3 }),
      }),
      makeBooking({
        bookingId: 'B05',
        guest: 'G5',
        roomType: 'single',
        arrivedAtMin: 598,
        constraints: makeConstraints({ adjacentToGuest: 'G6' }),
      }),
      makeBooking({ bookingId: 'B06', guest: 'G6', roomType: 'single', arrivedAtMin: 599 }),
      makeBooking({
        bookingId: 'B07',
        guest: 'G7',
        roomType: 'double',
        arrivedAtMin: 599,
        constraints: makeConstraints({ sameFloorAsGuest: 'G8', awayFromElevator: true }),
      }),
      makeBooking({ bookingId: 'B08', guest: 'G8', roomType: 'double', arrivedAtMin: 600 }),
      makeBooking({
        bookingId: 'B09',
        guest: 'G9',
        roomType: 'family',
        children: 1,
        status: 'upcoming',
        arrivalTimeMin: 605,
      }),
      makeBooking({
        bookingId: 'B10',
        guest: 'G10',
        roomType: 'single',
        status: 'upcoming',
        arrivalTimeMin: 608,
        constraints: makeConstraints({ forbiddenFloors: [1, 2] }),
      }),
      makeBooking({
        bookingId: 'B11',
        guest: 'G11',
        roomType: 'double',
        status: 'upcoming',
        arrivalTimeMin: 610,
        constraints: makeConstraints({ nearElevator: true }),
      }),
      makeBooking({
        bookingId: 'B12',
        guest: 'G12',
        roomType: 'single',
        status: 'upcoming',
        arrivalTimeMin: 612,
        constraints: makeConstraints({ quiet: true }),
      }),
    ];

    const start = performance.now();
    const decisions = solver.planAssignments({
      rooms,
      bookings,
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [],
      preAssignLeadMinutes: 15,
    });
    const elapsedMs = performance.now() - start;

    expect(decisions).toHaveLength(12);
    const assignedRooms = new Set(decisions.map((d) => d.room));
    expect(assignedRooms.size).toBe(12);
    expect(elapsedMs).toBeLessThan(50);

    // Confirm step_free constraints stayed on Floor 1
    const g1 = decisions.find((d) => d.bookingId === 'B01')!;
    const g2 = decisions.find((d) => d.bookingId === 'B02')!;
    expect(floorFromNumber(g1.room)).toBe(1);
    expect(floorFromNumber(g2.room)).toBe(1);

    // Confirm paired companions stayed adjacent / same floor
    const g5 = decisions.find((d) => d.bookingId === 'B05')!;
    const g6 = decisions.find((d) => d.bookingId === 'B06')!;
    expect(floorFromNumber(g5.room)).toBe(floorFromNumber(g6.room));
    expect(Math.abs(g5.room - g6.room)).toBe(1);

    const g7 = decisions.find((d) => d.bookingId === 'B07')!;
    const g8 = decisions.find((d) => d.bookingId === 'B08')!;
    expect(floorFromNumber(g7.room)).toBe(floorFromNumber(g8.room));
  });

  it('preserves double and family rooms for lookahead arrivals and enforces requiredMinTier before relaxation', () => {
    // Part 1: double lookahead prevents unnecessary single->double upgrade for soft awayFromElevator
    const doubleRooms = makeHotelRooms();
    for (const r of doubleRooms) {
      if (r.room !== 201 && r.room !== 204) r.clean = false;
    }
    const dDouble = solver.planAssignments({
      rooms: doubleRooms,
      bookings: [
        makeBooking({
          bookingId: 'S-AWAY',
          guest: 'Solo Away',
          roomType: 'single',
          status: 'arrived',
          arrivedAtMin: 600,
          constraints: makeConstraints({ awayFromElevator: true }),
        }),
        makeBooking({
          bookingId: 'D-SOON',
          guest: 'Double Soon',
          roomType: 'double',
          status: 'upcoming',
          arrivalTimeMin: 660,
        }),
      ],
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [],
      preAssignLeadMinutes: 15,
    });
    expect(dDouble).toHaveLength(1);
    expect(dDouble[0]?.room).toBe(201);
    expect(dDouble[0]?.constraintsRelaxed).toContain('awayFromElevator');

    // Part 2: family lookahead prevents single stealing last family room even with preferredRoom
    const famRooms = makeHotelRooms();
    for (const r of famRooms) {
      if (r.room !== 201 && r.room !== 205) r.clean = false;
    }
    const dFam = solver.planAssignments({
      rooms: famRooms,
      bookings: [
        makeBooking({
          bookingId: 'S-PREF-FAM',
          guest: 'Solo Pref',
          roomType: 'single',
          status: 'arrived',
          arrivedAtMin: 600,
          constraints: makeConstraints({ preferredRoom: 205 }),
        }),
        makeBooking({
          bookingId: 'F-SOON',
          guest: 'Family Soon',
          roomType: 'family',
          children: 2,
          status: 'upcoming',
          arrivalTimeMin: 660,
        }),
      ],
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [],
      preAssignLeadMinutes: 15,
    });
    expect(dFam).toHaveLength(1);
    expect(dFam[0]?.room).toBe(201);
    expect(dFam[0]?.constraintsRelaxed).toContain('preferredRoom');

    // Part 3: requiredMinTier holds at wait=4m and relaxes cleanly at wait=12m
    const onlySingle = makeHotelRooms();
    for (const r of onlySingle) {
      if (r.room !== 201) r.clean = false;
    }
    const minTierBooking = makeBooking({
      bookingId: 'S-MIN-DOUBLE',
      guest: 'Upgrade Req',
      roomType: 'single',
      status: 'arrived',
      arrivedAtMin: 596,
      constraints: makeConstraints({ requiredMinTier: 'double' }),
    });
    expect(
      solver.planAssignments({
        rooms: onlySingle,
        bookings: [minTierBooking],
        hotelTimeMin: 600,
        blockedFloors: [],
        heldRooms: [],
        preAssignLeadMinutes: 15,
      }),
    ).toHaveLength(0);

    const relaxedMinTier = solver.planAssignments({
      rooms: onlySingle,
      bookings: [{ ...minTierBooking, arrivedAtMin: 588 }],
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [],
      preAssignLeadMinutes: 15,
    });
    expect(relaxedMinTier).toHaveLength(1);
    expect(relaxedMinTier[0]?.room).toBe(201);
    expect(relaxedMinTier[0]?.constraintsRelaxed).toContain('requiredMinTier');
  });

  it('separates incoming family guests from already-staying quiet guests and does not mutate inputs', () => {
    const rooms = makeHotelRooms({
      202: { occupiedBy: 'Quiet Staying', assignedBookingId: 'Q1' },
    });
    const bookings: BookingRecord[] = [
      makeBooking({
        bookingId: 'Q1',
        guest: 'Quiet Staying',
        roomType: 'single',
        status: 'staying',
        room: 202,
        constraints: makeConstraints({ quiet: true }),
      }),
      makeBooking({
        bookingId: 'FAM-IN',
        guest: 'Incoming Family',
        roomType: 'family',
        children: 2,
        status: 'arrived',
        arrivedAtMin: 600,
      }),
    ];

    const roomsSnapshot = structuredClone(rooms);
    const bookingsSnapshot = structuredClone(bookings);

    const decisions = solver.planAssignments({
      rooms,
      bookings,
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [],
      preAssignLeadMinutes: 15,
    });

    expect(decisions).toHaveLength(1);
    expect(floorFromNumber(decisions[0]!.room)).not.toBe(2);
    expect(floorFromNumber(decisions[0]!.room)).toBeGreaterThanOrEqual(3);
    expect(rooms).toEqual(roomsSnapshot);
    expect(bookings).toEqual(bookingsSnapshot);
  });

  // -------------------------------------------------------------------------
  // R-01 MAJOR 1: Real validateAssign & checkRoomAssignmentEligibility audit
  // -------------------------------------------------------------------------

  it('passes real validateAssign on all planAssignments and planNoticeRelocations decisions (including wait >= 10m requiredMinTier and wait >= 18m heldRooms fallback)', () => {
    const assertDecisionsPassGuards = (
      decisions: AssignmentDecision[],
      rooms: RoomState[],
      bookings: BookingRecord[],
      blockedFloors: number[],
      heldRooms: number[],
      hotelTimeMin: number,
      label: string,
    ): void => {
      const roomByNum = new Map(rooms.map((r) => [r.room, r]));
      const bookingById = new Map(bookings.map((b) => [b.bookingId, b]));
      const blockedFloorSet = new Set(blockedFloors);
      const heldRoomSet = new Set(heldRooms);

      for (const d of decisions) {
        const room = roomByNum.get(d.room);
        const booking = bookingById.get(d.bookingId);
        expect(room, `${label}: room ${d.room} exists`).toBeDefined();
        expect(booking, `${label}: booking ${d.bookingId} exists`).toBeDefined();

        const waitMin =
          booking!.status === 'arrived' && booking!.arrivedAtMin !== null
            ? Math.max(0, hotelTimeMin - booking!.arrivedAtMin)
            : 0;
        const usedHeldFallback = d.constraintsRelaxed.includes('heldRoomAvoidance');
        const relaxedMinTier = d.constraintsRelaxed.includes('requiredMinTier');

        if (usedHeldFallback) {
          expect(d.isMove, `${label}: held fallback only for non-relocation`).toBe(false);
          expect(booking!.status, `${label}: held fallback only for arrived`).toBe('arrived');
          expect(waitMin, `${label}: held fallback only at wait >= ${HELD_FALLBACK_MIN_WAIT_MIN}`).toBeGreaterThanOrEqual(
            HELD_FALLBACK_MIN_WAIT_MIN,
          );
        }
        if (relaxedMinTier) {
          expect(
            ROOM_TIER_RANK[room!.type] >= ROOM_TIER_RANK[booking!.roomType],
            `${label}: booked roomType remains hard even when requiredMinTier is relaxed`,
          ).toBe(true);
          if (!d.isMove) {
            expect(booking!.status, `${label}: requiredMinTier relaxation only for arrived`).toBe('arrived');
            expect(waitMin, `${label}: requiredMinTier relaxation only at wait >= ${SECONDARY_RELAX_MIN_WAIT_MIN}`).toBeGreaterThanOrEqual(
              SECONDARY_RELAX_MIN_WAIT_MIN,
            );
          }
        }

        const eligRes = checkRoomAssignmentEligibility(room, booking, {
          requestBookingId: d.bookingId,
          allowMove: d.isMove,
          moveReason: d.isMove ? d.reason : undefined,
          blockedFloors: blockedFloorSet,
          heldRooms: heldRoomSet,
          allowHeldFallback: usedHeldFallback,
          bookings,
        });
        expect(eligRes, `${label} eligibility for ${d.bookingId} -> ${d.room}`).toMatchObject({ allowed: true });

        const guardRes = validateAssign(
          { booking_id: d.bookingId, room: d.room },
          room,
          booking,
          {
            allowMove: d.isMove,
            moveReason: d.isMove ? d.reason : undefined,
            blockedFloors,
            heldRooms,
            allowHeldFallback: usedHeldFallback,
            bookings,
          },
        );
        expect(guardRes, `${label} validateAssign for ${d.bookingId} -> ${d.room}`).toMatchObject({
          allowed: true,
        });
      }
    };

    // Case 1: Mixed planAssignments (stepFree, upgrades, forbidden, quiet/noisy, held, blocked)
    const rooms1 = makeHotelRooms({
      101: { occupiedBy: 'StayF1', assignedBookingId: 'S1' },
      201: { blockedByNotice: true },
      205: { clean: false },
      301: { clean: true }, // held
      405: { occupiedBy: 'StayFam', assignedBookingId: 'SFAM' },
    });
    const bookings1: BookingRecord[] = [
      makeBooking({ bookingId: 'S1', guest: 'StayF1', roomType: 'single', status: 'staying', room: 101 }),
      makeBooking({ bookingId: 'SFAM', guest: 'StayFam', roomType: 'family', children: 2, status: 'staying', room: 405 }),
      makeBooking({ bookingId: 'A1', guest: 'StepFree Arrived', roomType: 'single', stepFree: true, arrivedAtMin: 595 }),
      makeBooking({
        bookingId: 'A2',
        guest: 'Quiet Arrived',
        roomType: 'single',
        arrivedAtMin: 596,
        constraints: makeConstraints({ quiet: true, forbiddenRooms: [202], forbiddenFloors: [4] }),
      }),
      makeBooking({ bookingId: 'A3', guest: 'Family Arrived', roomType: 'family', children: 1, arrivedAtMin: 598 }),
      makeBooking({
        bookingId: 'U1',
        guest: 'Upcoming MinTier',
        roomType: 'single',
        status: 'upcoming',
        arrivalTimeMin: 605,
        constraints: makeConstraints({ requiredMinTier: 'double' }),
      }),
    ];
    const d1 = solver.planAssignments({
      rooms: rooms1,
      bookings: bookings1,
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [301],
      preAssignLeadMinutes: 15,
    });
    expect(d1).toHaveLength(4);
    assertDecisionsPassGuards(d1, rooms1, bookings1, [], [301], 600, 'mixed-planAssignments');

    // Case 2: Held fallback at wait >= 18m (and rejected at wait = 17m)
    const roomsHeld = makeHotelRooms();
    for (const r of roomsHeld) {
      if (r.room !== 201) r.clean = false;
    }
    const waiterAt17 = makeBooking({
      bookingId: 'H1',
      guest: 'Held Waiter',
      roomType: 'single',
      status: 'arrived',
      arrivedAtMin: 583,
    });
    expect(
      solver.planAssignments({
        rooms: roomsHeld,
        bookings: [waiterAt17],
        hotelTimeMin: 600,
        blockedFloors: [],
        heldRooms: [201],
        preAssignLeadMinutes: 15,
      }),
    ).toHaveLength(0);

    const waiterAt18 = { ...waiterAt17, arrivedAtMin: 582 };
    const dHeld = solver.planAssignments({
      rooms: roomsHeld,
      bookings: [waiterAt18],
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [201],
      preAssignLeadMinutes: 15,
    });
    expect(dHeld).toHaveLength(1);
    expect(dHeld[0]?.room).toBe(201);
    expect(dHeld[0]?.constraintsRelaxed).toContain('heldRoomAvoidance');
    assertDecisionsPassGuards(dHeld, roomsHeld, [waiterAt18], [], [201], 600, 'held-fallback-18m');

    // Case 3: requiredMinTier relaxation at wait >= 10m (while booked roomType stays hard)
    const roomsOnlySingle = makeHotelRooms();
    for (const r of roomsOnlySingle) {
      if (r.room !== 201) r.clean = false;
    }
    const minTierWaiter = makeBooking({
      bookingId: 'MT1',
      guest: 'MinTier Waiter',
      roomType: 'single',
      status: 'arrived',
      arrivedAtMin: 590, // 10m exact threshold
      constraints: makeConstraints({ requiredMinTier: 'double' }),
    });
    const dMinTier = solver.planAssignments({
      rooms: roomsOnlySingle,
      bookings: [minTierWaiter],
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [],
      preAssignLeadMinutes: 15,
    });
    expect(dMinTier).toHaveLength(1);
    expect(dMinTier[0]?.room).toBe(201);
    expect(dMinTier[0]?.constraintsRelaxed).toContain('requiredMinTier');
    assertDecisionsPassGuards(dMinTier, roomsOnlySingle, [minTierWaiter], [], [], 600, 'minTier-relax-10m');

    // Case 4: planNoticeRelocations including staying guest with requiredMinTier relaxed on evacuation
    const roomsEvac = makeHotelRooms({
      301: { occupiedBy: 'Evac1', assignedBookingId: 'E1' },
      302: { occupiedBy: 'Evac2', assignedBookingId: 'E2' },
    });
    for (const r of roomsEvac) {
      if (![301, 302, 201, 203].includes(r.room)) r.clean = false;
    }
    const bookingsEvac: BookingRecord[] = [
      makeBooking({
        bookingId: 'E1',
        guest: 'Evac1',
        roomType: 'single',
        status: 'staying',
        room: 301,
        constraints: makeConstraints({ requiredMinTier: 'double' }),
      }),
      makeBooking({
        bookingId: 'E2',
        guest: 'Evac2',
        roomType: 'double',
        status: 'staying',
        room: 302,
      }),
    ];
    const evacPlan = solver.planNoticeRelocations({
      rooms: roomsEvac,
      bookings: bookingsEvac,
      affectedBookingIds: ['E1', 'E2'],
      hotelTimeMin: 720,
      blockedFloors: [3],
      heldRooms: [401],
    });
    expect(evacPlan.moves).toHaveLength(2);
    expect(evacPlan.moves.find((m) => m.bookingId === 'E1')?.room).toBe(201);
    expect(evacPlan.moves.find((m) => m.bookingId === 'E1')?.constraintsRelaxed).toContain('requiredMinTier');
    expect(evacPlan.moves.find((m) => m.bookingId === 'E2')?.room).toBe(203);
    assertDecisionsPassGuards(evacPlan.moves, roomsEvac, bookingsEvac, [3], [401], 720, 'notice-relocations');
  });

  // -------------------------------------------------------------------------
  // R-01 MAJOR 9: Brute-force oracle parity for quiet/noisy multi-booking BnB
  // -------------------------------------------------------------------------

  it('matches exhaustive brute-force oracle on tricky multi-quiet and children>0 scenarios on the same floors', () => {
    const QUIET_ELEV: Record<number, number> = { 1: 35, 2: 10, 3: 0, 4: 0, 5: 0 };
    const AWAY_ELEV: Record<number, number> = { 1: 140, 2: 70, 3: 5, 4: 5, 5: 0 };
    const NEAR_ELEV: Record<number, number> = { 1: 0, 2: 20, 3: 80, 4: 130, 5: 180 };

    const isAdjacent = (a: number, b: number): boolean =>
      floorFromNumber(a) === floorFromNumber(b) && Math.abs(a - b) === 1;
    const isNoisy = (b: BookingRecord): boolean => b.children > 0 || b.roomType === 'family';
    const isQuiet = (b: BookingRecord): boolean => b.constraints?.quiet === true;
    const isSF = (b: BookingRecord): boolean => b.stepFree || b.constraints?.requiresStepFree === true;
    const effTier = (b: BookingRecord): RoomType => {
      const m = b.constraints?.requiredMinTier ?? null;
      return m && ROOM_TIER_RANK[m] > ROOM_TIER_RANK[b.roomType] ? m : b.roomType;
    };

    const bruteForceOptimalCost = (
      rooms: RoomState[],
      bookings: BookingRecord[],
      hotelTimeMin: number,
      lookaheadBookings: BookingRecord[] = [],
    ): number => {
      const cleanRooms = rooms.filter((r) => r.clean && !r.occupiedBy && !r.cleanerInside && !r.blockedByNotice);
      const n = bookings.length;
      const m = cleanRooms.length;

      let initF1 = 0;
      const initF1Tier: Record<RoomType, number> = { single: 0, double: 0, family: 0 };
      let initD = 0;
      let initF = 0;
      for (const r of cleanRooms) {
        if (r.repairPending) continue;
        if (r.floor === 1) {
          initF1++;
          initF1Tier[r.type]++;
        }
        if (r.type === 'double') initD++;
        if (r.type === 'family') initF++;
      }
      let sfLook = 0;
      const sfLookTier: Record<RoomType, number> = { single: 0, double: 0, family: 0 };
      let dLook = 0;
      let fLook = 0;
      for (const b of lookaheadBookings) {
        const t = effTier(b);
        if (isSF(b)) {
          sfLook++;
          sfLookTier[t]++;
        }
        if (t === 'double') dLook++;
        if (t === 'family') fLook++;
      }

      const evalAssignment = (assign: number[]): number => {
        let cost = 0;
        let remF1 = initF1;
        const remF1T: Record<RoomType, number> = { ...initF1Tier };
        let remD = initD;
        let remF = initF;
        let usedF1 = 0;
        const usedF1T: Record<RoomType, number> = { single: 0, double: 0, family: 0 };
        let usedD = 0;
        let usedF = 0;

        for (let i = 0; i < n; i++) {
          const b = bookings[i]!;
          const ri = assign[i]!;
          if (ri < 0) {
            const wait = b.status === 'arrived' && b.arrivedAtMin !== null ? Math.max(0, hotelTimeMin - b.arrivedAtMin) : 0;
            if (b.status === 'arrived') {
              cost += (wait >= 18 ? 1_000_000 : wait >= 10 ? 500_000 : 200_000) + wait * 1_000;
            } else {
              const eta = b.arrivalTimeMin === null ? 0 : Math.max(0, b.arrivalTimeMin - hotelTimeMin);
              cost += 100_000 + Math.max(0, 180 - eta) * 500;
            }
            continue;
          }
          const r = cleanRooms[ri]!;
          const c = b.constraints;
          const unit = r.room % 10;
          if (r.repairPending) cost += 15_000;
          if (c) {
            if (c.forbiddenFloors.includes(r.floor)) cost += 6_000;
            if (c.requiredFloor !== null && r.floor !== c.requiredFloor) cost += 5_000;
            if (c.minFloor !== null && r.floor < c.minFloor) cost += 3_500 + 250 * (c.minFloor - r.floor);
            if (c.maxFloor !== null && r.floor > c.maxFloor) cost += 3_500 + 250 * (r.floor - c.maxFloor);
            if (c.requiredMinTier !== null && ROOM_TIER_RANK[r.type] < ROOM_TIER_RANK[c.requiredMinTier]) {
              cost += 4_000 + 500 * (ROOM_TIER_RANK[c.requiredMinTier] - ROOM_TIER_RANK[r.type]);
            }
            if (c.preferredRoom !== null && r.room !== c.preferredRoom) cost += 220;
            if (c.awayFromElevator) cost += AWAY_ELEV[unit] ?? 0;
            if (c.nearElevator) cost += NEAR_ELEV[unit] ?? 0;
          }
          if (isQuiet(b)) cost += QUIET_ELEV[unit] ?? 0;
          if (!isSF(b) && r.floor === 1) cost += 200;
          const minRank = c?.requiredMinTier ? Math.max(ROOM_TIER_RANK[b.roomType], ROOM_TIER_RANK[c.requiredMinTier]) : ROOM_TIER_RANK[b.roomType];
          const rRank = ROOM_TIER_RANK[r.type];
          if (rRank > minRank) {
            cost += minRank === 1 && rRank === 2 ? 60 : minRank === 2 && rRank === 3 ? 100 : 220;
          }
          if (!r.repairPending) {
            if (r.floor === 1) {
              remF1--;
              remF1T[r.type]--;
              if (!isSF(b)) {
                usedF1++;
                usedF1T[r.type]++;
              }
            }
            if (r.type === 'double') {
              remD--;
              if (ROOM_TIER_RANK[effTier(b)] < 2) usedD++;
            } else if (r.type === 'family') {
              remF--;
              if (ROOM_TIER_RANK[effTier(b)] < 3) usedF++;
            }
          }
        }

        // Pairwise terms (sum every unordered pair once)
        for (let i = 0; i < n; i++) {
          const ri = assign[i]!;
          if (ri < 0) continue;
          const bi = bookings[i]!;
          const roomI = cleanRooms[ri]!;
          for (let j = i + 1; j < n; j++) {
            const rj = assign[j]!;
            if (rj < 0) continue;
            const bj = bookings[j]!;
            const roomJ = cleanRooms[rj]!;

            const iAdjJ = bi.constraints?.adjacentToGuest?.trim().toLowerCase() === bj.guest.trim().toLowerCase();
            const jAdjI = bj.constraints?.adjacentToGuest?.trim().toLowerCase() === bi.guest.trim().toLowerCase();
            if (iAdjJ && !isAdjacent(roomI.room, roomJ.room)) {
              const waitI = bi.status === 'arrived' && bi.arrivedAtMin !== null ? Math.max(0, hotelTimeMin - bi.arrivedAtMin) : 0;
              if (bi.status !== 'arrived' || waitI < 10) return Number.POSITIVE_INFINITY;
              cost += roomI.floor === roomJ.floor ? 1_800 : 3_000;
            }
            if (jAdjI && !isAdjacent(roomJ.room, roomI.room)) {
              const waitJ = bj.status === 'arrived' && bj.arrivedAtMin !== null ? Math.max(0, hotelTimeMin - bj.arrivedAtMin) : 0;
              if (bj.status !== 'arrived' || waitJ < 10) return Number.POSITIVE_INFINITY;
              cost += roomI.floor === roomJ.floor ? 1_800 : 3_000;
            }

            if (isQuiet(bi) && isNoisy(bj)) {
              if (isAdjacent(roomI.room, roomJ.room)) cost += 500;
              else if (roomI.floor === roomJ.floor) cost += 300;
            }
            if (isNoisy(bi) && isQuiet(bj)) {
              if (isAdjacent(roomI.room, roomJ.room)) cost += 500;
              else if (roomI.floor === roomJ.floor) cost += 300;
            }
          }
        }

        if (usedF1 > 0) {
          cost += Math.min(usedF1, Math.max(0, 2 - remF1)) * 100;
          const totalSF = Math.max(0, sfLook - remF1);
          const tierSF =
            Math.min(usedF1T.single, Math.max(0, sfLookTier.single - remF1T.single)) +
            Math.min(usedF1T.double, Math.max(0, sfLookTier.double - remF1T.double)) +
            Math.min(usedF1T.family, Math.max(0, sfLookTier.family - remF1T.family));
          cost += Math.min(usedF1, Math.max(totalSF, tierSF)) * 3_300;
        }
        if (usedD > 0) cost += Math.min(usedD, Math.max(0, dLook - remD)) * 450;
        if (usedF > 0) cost += Math.min(usedF, Math.max(0, fLook - remF)) * 650;

        return cost;
      };

      const used = new Array<boolean>(m).fill(false);
      const cur = new Array<number>(n).fill(-1);
      let best = Number.POSITIVE_INFINITY;

      const recurse = (idx: number): void => {
        if (idx === n) {
          const val = evalAssignment(cur);
          if (val < best) best = val;
          return;
        }
        const b = bookings[idx]!;
        const wait = b.status === 'arrived' && b.arrivedAtMin !== null ? Math.max(0, hotelTimeMin - b.arrivedAtMin) : 0;
        const allowSec = b.status === 'arrived' && wait >= 10;
        for (let r = 0; r < m; r++) {
          if (used[r]) continue;
          const room = cleanRooms[r]!;
          if (ROOM_TIER_RANK[room.type] < ROOM_TIER_RANK[b.roomType]) continue;
          if (isSF(b) && room.floor !== 1) continue;
          if (b.constraints?.forbiddenRooms?.includes(room.room)) continue;
          if (!allowSec && b.constraints) {
            if (b.constraints.requiredFloor !== null && room.floor !== b.constraints.requiredFloor) continue;
            if (b.constraints.minFloor !== null && room.floor < b.constraints.minFloor) continue;
            if (b.constraints.maxFloor !== null && room.floor > b.constraints.maxFloor) continue;
            if (b.constraints.forbiddenFloors.includes(room.floor)) continue;
            if (b.constraints.requiredMinTier && ROOM_TIER_RANK[room.type] < ROOM_TIER_RANK[b.constraints.requiredMinTier]) continue;
          }
          used[r] = true;
          cur[idx] = r;
          recurse(idx + 1);
          cur[idx] = -1;
          used[r] = false;
        }
        cur[idx] = -1;
        recurse(idx + 1);
      };

      recurse(0);
      return best;
    };

    const onlyClean = (allowed: number[]): RoomState[] => {
      const set = new Set(allowed);
      return makeHotelRooms().map((r) => ({ ...r, clean: set.has(r.room) }));
    };

    // Scenario A: 2 quiet + 2 children>0 noisy + 1 family noisy across Floors 2 & 3 (6 clean rooms)
    const roomsA = onlyClean([201, 202, 203, 301, 302, 305]);
    const bookingsA: BookingRecord[] = [
      makeBooking({ bookingId: 'Q1', guest: 'Quiet1', roomType: 'single', arrivedAtMin: 598, constraints: makeConstraints({ quiet: true }) }),
      makeBooking({ bookingId: 'Q2', guest: 'Quiet2', roomType: 'single', arrivedAtMin: 598, constraints: makeConstraints({ quiet: true }) }),
      makeBooking({ bookingId: 'N1', guest: 'NoisyKids1', roomType: 'single', children: 2, arrivedAtMin: 599 }),
      makeBooking({ bookingId: 'N2', guest: 'NoisyKids2', roomType: 'single', children: 1, arrivedAtMin: 599 }),
      makeBooking({ bookingId: 'F1', guest: 'NoisyFam', roomType: 'family', children: 2, arrivedAtMin: 600 }),
    ];
    const decA = solver.planAssignments({ rooms: roomsA, bookings: bookingsA, hotelTimeMin: 600, blockedFloors: [], heldRooms: [], preAssignLeadMinutes: 15 });
    expect(decA).toHaveLength(5);
    expect(decA.every((d) => !d.constraintsRelaxed.includes('search_cutoff_fallback'))).toBe(true);
    const oracleA = bruteForceOptimalCost(roomsA, bookingsA, 600);
    const solverTotalA = decA.reduce((s, d) => s + d.score, 0);
    expect(solverTotalA).toBe(oracleA);

    // Scenario B: Trap where single-hit noise capping mis-scores 2 noisy on one floor vs 1+1
    // Quiet guest Q1 prefers 202 (near 201 and 203 where 2 noisy kids can sit). Putting Q1 with 2 noisy
    // guests costs 500 + 500 = 1000 (NOT 500!), so Q1 MUST move to 303 (only 1 noisy guest on Floor 3 -> 300).
    const roomsB = onlyClean([201, 202, 203, 301, 303, 304]);
    const bookingsB: BookingRecord[] = [
      makeBooking({
        bookingId: 'Q1',
        guest: 'QuietTrap',
        roomType: 'single',
        arrivedAtMin: 595,
        constraints: makeConstraints({ quiet: true, preferredRoom: 202 }),
      }),
      makeBooking({ bookingId: 'N1', guest: 'KidsA', roomType: 'single', children: 2, arrivedAtMin: 596 }),
      makeBooking({ bookingId: 'N2', guest: 'KidsB', roomType: 'single', children: 1, arrivedAtMin: 597 }),
      makeBooking({ bookingId: 'N3', guest: 'KidsC', roomType: 'double', children: 2, arrivedAtMin: 598 }),
    ];
    const decB = solver.planAssignments({ rooms: roomsB, bookings: bookingsB, hotelTimeMin: 600, blockedFloors: [], heldRooms: [], preAssignLeadMinutes: 15 });
    expect(decB).toHaveLength(4);
    expect(decB.every((d) => !d.constraintsRelaxed.includes('search_cutoff_fallback'))).toBe(true);
    const oracleB = bruteForceOptimalCost(roomsB, bookingsB, 600);
    const solverTotalB = decB.reduce((s, d) => s + d.score, 0);
    expect(solverTotalB).toBe(oracleB);

    // Scenario C: Mixed quiet + children>0 + adjacent pair + stepFree + Floor 1 lookahead
    const roomsC = onlyClean([101, 102, 201, 202, 203, 301, 302]);
    const bookingsC: BookingRecord[] = [
      makeBooking({ bookingId: 'SF', guest: 'Access', roomType: 'single', stepFree: true, arrivedAtMin: 595 }),
      makeBooking({ bookingId: 'Q1', guest: 'QuietA', roomType: 'single', arrivedAtMin: 597, constraints: makeConstraints({ quiet: true }) }),
      makeBooking({ bookingId: 'N1', guest: 'Kids1', roomType: 'single', children: 2, arrivedAtMin: 598 }),
      makeBooking({ bookingId: 'P1', guest: 'Pair1', roomType: 'single', arrivedAtMin: 599, constraints: makeConstraints({ adjacentToGuest: 'Pair2' }) }),
      makeBooking({ bookingId: 'P2', guest: 'Pair2', roomType: 'single', arrivedAtMin: 599 }),
    ];
    const lookaheadC: BookingRecord[] = [
      makeBooking({ bookingId: 'L1', guest: 'LaterSF', roomType: 'single', stepFree: true, status: 'upcoming', arrivalTimeMin: 660 }),
    ];
    const decC = solver.planAssignments({
      rooms: roomsC,
      bookings: [...bookingsC, ...lookaheadC],
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [],
      preAssignLeadMinutes: 15,
    });
    expect(decC).toHaveLength(5);
    expect(decC.every((d) => !d.constraintsRelaxed.includes('search_cutoff_fallback'))).toBe(true);
    const oracleC = bruteForceOptimalCost(roomsC, bookingsC, 600, lookaheadC);
    const solverTotalC = decC.reduce((s, d) => s + d.score, 0);
    expect(solverTotalC).toBe(oracleC);
  });

  // -------------------------------------------------------------------------
  // R-01 MAJOR 9: Search cutoff explicitly tags returned decisions
  // -------------------------------------------------------------------------

  it('tags decisions with search_cutoff_fallback when DFS hits MAX_BNB_TIME_MS', () => {
    const rooms = makeHotelRooms();
    // 6 quiet + 6 children>0 noisy bookings guarantees Hungarian unary != true cost so DFS runs > 256 nodes.
    const bookings: BookingRecord[] = [
      ...Array.from({ length: 6 }, (_, i) =>
        makeBooking({
          bookingId: `Q${i}`,
          guest: `Quiet${i}`,
          roomType: 'single',
          arrivedAtMin: 595,
          constraints: makeConstraints({ quiet: true }),
        }),
      ),
      ...Array.from({ length: 6 }, (_, i) =>
        makeBooking({
          bookingId: `N${i}`,
          guest: `Noisy${i}`,
          roomType: 'single',
          children: 1,
          arrivedAtMin: 596,
        }),
      ),
    ];

    let nowCalls = 0;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => {
      nowCalls++;
      // First call sets deadlineMs = 1000 + 3.5; next call (at node 256) exceeds deadline.
      return nowCalls === 1 ? 1000 : 1010;
    });
    try {
      const decisions = solver.planAssignments({
        rooms,
        bookings,
        hotelTimeMin: 600,
        blockedFloors: [],
        heldRooms: [],
        preAssignLeadMinutes: 15,
      });
      expect(decisions).toHaveLength(12);
      for (const d of decisions) {
        expect(d.constraintsRelaxed).toContain('search_cutoff_fallback');
        expect(d.reason.toLowerCase()).toContain('search cutoff');
      }
    } finally {
      nowSpy.mockRestore();
    }

    // Verify planNoticeRelocations also surfaces cutoff on moves and notes.
    const evacRooms = makeHotelRooms();
    const evacBookings: BookingRecord[] = [];
    const affectedIds: string[] = [];
    for (let i = 0; i < 4; i++) {
      const roomNum = 301 + i;
      const roomObj = evacRooms.find((r) => r.room === roomNum)!;
      roomObj.occupiedBy = `EvacQ${i}`;
      roomObj.assignedBookingId = `EQ${i}`;
      evacBookings.push(
        makeBooking({
          bookingId: `EQ${i}`,
          guest: `EvacQ${i}`,
          roomType: 'single',
          status: 'staying',
          room: roomNum,
          constraints: makeConstraints({ quiet: true }),
        }),
      );
      affectedIds.push(`EQ${i}`);
    }
    for (let i = 0; i < 4; i++) {
      const roomNum = 401 + i;
      const roomObj = evacRooms.find((r) => r.room === roomNum)!;
      roomObj.occupiedBy = `EvacN${i}`;
      roomObj.assignedBookingId = `EN${i}`;
      evacBookings.push(
        makeBooking({
          bookingId: `EN${i}`,
          guest: `EvacN${i}`,
          roomType: 'single',
          children: 2,
          status: 'staying',
          room: roomNum,
        }),
      );
      affectedIds.push(`EN${i}`);
    }

    let evacNowCalls = 0;
    const evacNowSpy = vi.spyOn(performance, 'now').mockImplementation(() => {
      evacNowCalls++;
      return evacNowCalls === 1 ? 2000 : 2010;
    });
    try {
      const plan = solver.planNoticeRelocations({
        rooms: evacRooms,
        bookings: evacBookings,
        affectedBookingIds: affectedIds,
        hotelTimeMin: 720,
        blockedFloors: [3, 4],
      });
      expect(plan.moves).toHaveLength(8);
      expect(plan.moves.every((m) => m.constraintsRelaxed.includes('search_cutoff_fallback'))).toBe(true);
      expect(plan.notes.some((n) => n.includes('search_cutoff_fallback'))).toBe(true);
    } finally {
      evacNowSpy.mockRestore();
    }
  });

  // -------------------------------------------------------------------------
  // R-01 MAJOR 9: 180m lookahead companion usability & contention checks
  // -------------------------------------------------------------------------

  it('verifies lookahead companion rooms are eligible (tier, cleanliness/ETA, contention) for adjacentToGuest and sameFloorAsGuest', () => {
    // Part 1: Tier check — partner is family; 203 sits next to single 202 (unusable), 304 sits next to family 305 (usable)
    const roomsTier = makeHotelRooms();
    for (const r of roomsTier) {
      if (![202, 203, 304, 305].includes(r.room)) r.clean = false;
    }
    const dTier = solver.planAssignments({
      rooms: roomsTier,
      bookings: [
        makeBooking({
          bookingId: 'A-ADJ',
          guest: 'Double Host',
          roomType: 'double',
          status: 'arrived',
          arrivedAtMin: 600,
          constraints: makeConstraints({ adjacentToGuest: 'Family Partner' }),
        }),
        makeBooking({
          bookingId: 'B-FAM-LOOK',
          guest: 'Family Partner',
          roomType: 'family',
          children: 2,
          status: 'upcoming',
          arrivalTimeMin: 690,
        }),
      ],
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [],
      preAssignLeadMinutes: 15,
    });
    expect(dTier).toHaveLength(1);
    expect(dTier[0]?.room).toBe(304);

    // Part 2: Clean vs dirty neighbor when partner arrives in 20m (< 30m clean duration) vs 90m (>= 30m)
    const roomsDirtyAdj = makeHotelRooms();
    for (const r of roomsDirtyAdj) {
      if (![201, 301, 302].includes(r.room)) r.clean = false;
    }
    // 202 is dirty single, 302 is clean single
    const dShortEta = solver.planAssignments({
      rooms: roomsDirtyAdj,
      bookings: [
        makeBooking({
          bookingId: 'HOST',
          guest: 'Host',
          roomType: 'single',
          arrivedAtMin: 600,
          constraints: makeConstraints({ adjacentToGuest: 'Soon Partner' }),
        }),
        makeBooking({
          bookingId: 'PARTNER-SOON',
          guest: 'Soon Partner',
          roomType: 'single',
          status: 'upcoming',
          arrivalTimeMin: 620, // 20m away (< 30m clean time)
        }),
      ],
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [],
      preAssignLeadMinutes: 15,
    });
    expect(dShortEta[0]?.room).toBe(301);

    // When ETA is 90m (>= 30m clean duration), dirty cleanable 202 beats occupied 302
    const roomsLongEta = makeHotelRooms({
      302: { occupiedBy: 'OccupiedNeighbor' },
    });
    for (const r of roomsLongEta) {
      if (![201, 301, 302].includes(r.room)) r.clean = false;
    }
    const dLongEta = solver.planAssignments({
      rooms: roomsLongEta,
      bookings: [
        makeBooking({
          bookingId: 'HOST-L',
          guest: 'Host Long',
          roomType: 'single',
          arrivedAtMin: 600,
          constraints: makeConstraints({ adjacentToGuest: 'Later Partner' }),
        }),
        makeBooking({
          bookingId: 'PARTNER-LATER',
          guest: 'Later Partner',
          roomType: 'single',
          status: 'upcoming',
          arrivalTimeMin: 690, // 90m away (>= 30m clean time)
        }),
      ],
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [],
      preAssignLeadMinutes: 15,
    });
    expect(dLongEta[0]?.room).toBe(201);

    // Part 3: Contention check — 202 is solely needed by batch guest X, so 201 is NOT considered free for partner!
    const roomsContended = makeHotelRooms();
    for (const r of roomsContended) {
      if (![201, 202, 301, 302].includes(r.room)) r.clean = false;
    }
    const dContended = solver.planAssignments({
      rooms: roomsContended,
      bookings: [
        makeBooking({
          bookingId: 'HOST-C',
          guest: 'Host C',
          roomType: 'single',
          arrivedAtMin: 600,
          constraints: makeConstraints({ adjacentToGuest: 'Look Partner' }),
        }),
        makeBooking({
          bookingId: 'X-SOLE',
          guest: 'Constrained X',
          roomType: 'single',
          arrivedAtMin: 599,
          constraints: makeConstraints({ requiredFloor: 2, forbiddenRooms: [201] }),
        }),
        makeBooking({
          bookingId: 'LOOK-P',
          guest: 'Look Partner',
          roomType: 'single',
          status: 'upcoming',
          arrivalTimeMin: 690,
        }),
      ],
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [],
      preAssignLeadMinutes: 15,
    });
    expect(dContended.find((d) => d.bookingId === 'X-SOLE')?.room).toBe(202);
    expect(dContended.find((d) => d.bookingId === 'HOST-C')?.room).toBe(301);

    // Part 4: sameFloorAsGuest lookahead checks partner eligibility on the floor
    const roomsSameFloor = makeHotelRooms();
    for (const r of roomsSameFloor) {
      if (![201, 301, 305].includes(r.room)) r.clean = false;
    }
    const dSameFloor = solver.planAssignments({
      rooms: roomsSameFloor,
      bookings: [
        makeBooking({
          bookingId: 'SF-HOST',
          guest: 'Same Floor Host',
          roomType: 'single',
          arrivedAtMin: 600,
          constraints: makeConstraints({ sameFloorAsGuest: 'Fam SameFloor' }),
        }),
        makeBooking({
          bookingId: 'FAM-SF',
          guest: 'Fam SameFloor',
          roomType: 'family',
          children: 1,
          status: 'upcoming',
          arrivalTimeMin: 690,
        }),
      ],
      hotelTimeMin: 600,
      blockedFloors: [],
      heldRooms: [],
      preAssignLeadMinutes: 15,
    });
    expect(dSameFloor).toHaveLength(1);
    expect(dSameFloor[0]?.room).toBe(301);
  });
});

// ---------------------------------------------------------------------------
// ResourceScheduler Tests
// ---------------------------------------------------------------------------

describe('ResourceScheduler', () => {
  const scheduler = new ResourceScheduler();

  it('strictly excludes clean, occupied, cleanerInside, active, repairActive, repairUrgent, and blocked rooms', () => {
    const rooms = makeHotelRooms({
      101: { clean: true },
      102: { clean: false, occupiedBy: 'Guest' },
      103: { clean: false, cleanerInside: true },
      104: { clean: false }, // in activeCleanRooms
      105: { clean: false, blockedByNotice: true }, // even if in priorityCleanRooms!
      201: { clean: false }, // floor 2 blocked
      202: { clean: false, repairActive: true },
      203: { clean: false, repairPending: true, repairUrgent: true },
      301: { clean: false, dirtySinceMin: 500 }, // eligible
      302: { clean: false, dirtySinceMin: 540, repairPending: true }, // eligible (non-urgent repairPending)
    });

    const queue = scheduler.planCleaningQueue({
      rooms,
      bookings: [],
      hotelTimeMin: 600,
      activeCleanRooms: new Set([104]),
      effectiveMaxCleaners: 2,
      blockedFloors: [2],
      priorityCleanRooms: [105, 201],
    });

    expect(queue.map((t) => t.room)).toEqual([301, 302]);
  });

  it('prioritizes notice rooms first, then deficit waiting/Floor 1/family bookings, then earliest 4h SLA', () => {
    const rooms = makeHotelRooms();
    for (const r of rooms) {
      // Occupy all other rooms so 101 (step_free) and 205 (family) are genuine clean deficits.
      r.occupiedBy = `Occ-${r.room}`;
    }
    const setDirtyVacant = (roomNum: number, dirtySinceMin: number): void => {
      const r = rooms.find((x) => x.room === roomNum)!;
      r.occupiedBy = null;
      r.clean = false;
      r.dirtySinceMin = dirtySinceMin;
    };

    setDirtyVacant(101, 590); // newest dirty, but needed by step_free arrived!
    setDirtyVacant(205, 580); // needed by upcoming family!
    setDirtyVacant(301, 420); // oldest SLA (no booking needed)
    setDirtyVacant(302, 480); // newer SLA
    setDirtyVacant(404, 595); // explicit notice priority!

    const bookings: BookingRecord[] = [
      makeBooking({
        bookingId: 'B-SF',
        guest: 'Wheelchair',
        roomType: 'single',
        stepFree: true,
        status: 'arrived',
        arrivedAtMin: 590,
      }),
      makeBooking({
        bookingId: 'B-FAM',
        guest: 'Family Soon',
        roomType: 'family',
        children: 2,
        status: 'upcoming',
        arrivalTimeMin: 630,
      }),
    ];

    const queue = scheduler.planCleaningQueue({
      rooms,
      bookings,
      hotelTimeMin: 600,
      activeCleanRooms: new Set(),
      effectiveMaxCleaners: 2,
      blockedFloors: [],
      priorityCleanRooms: [404],
    });

    expect(queue.map((t) => t.room)).toEqual([404, 101, 205, 301, 302]);
    expect(queue[1]?.neededByBookingId).toBe('B-SF');
    expect(queue[2]?.neededByBookingId).toBe('B-FAM');
    expect(queue[3]?.slaDeadlineMin).toBe(420 + CLEAN_SLA_MIN);
    expect(queue[4]?.slaDeadlineMin).toBe(480 + CLEAN_SLA_MIN);
  });

  it('caps cleaning dispatches by effectiveMaxCleaners minus activeCleanRooms.size', () => {
    const rooms = makeHotelRooms({
      301: { clean: false, dirtySinceMin: 400 },
      302: { clean: false, dirtySinceMin: 410 },
      303: { clean: false, dirtySinceMin: 420 },
      104: { clean: false, cleanerInside: true },
    });

    // Normal capacity 2, 0 active -> dispatches 2
    const d2 = scheduler.pickCleanDispatches({
      rooms,
      bookings: [],
      hotelTimeMin: 600,
      activeCleanRooms: new Set(),
      effectiveMaxCleaners: 2,
      blockedFloors: [],
    });
    expect(d2.map((t) => t.room)).toEqual([301, 302]);

    // Capacity 2, 1 active -> dispatches 1
    const d1 = scheduler.pickCleanDispatches({
      rooms,
      bookings: [],
      hotelTimeMin: 600,
      activeCleanRooms: new Set([104]),
      effectiveMaxCleaners: 2,
      blockedFloors: [],
    });
    expect(d1.map((t) => t.room)).toEqual([301]);

    // Notice override reduces capacity to 1 while 1 already active -> dispatches 0
    const d0 = scheduler.pickCleanDispatches({
      rooms,
      bookings: [],
      hotelTimeMin: 600,
      activeCleanRooms: new Set([104]),
      effectiveMaxCleaners: 1,
      blockedFloors: [],
    });
    expect(d0).toHaveLength(0);
  });

  it('orders repairs by urgent safety, occupied 2h SLA, vacant 2h SLA, deduplicates, and respects capacity cap', () => {
    const rooms = makeHotelRooms({
      101: { repairPending: true, repairUrgent: false, repairReportedAtMin: 510, occupiedBy: 'Guest A', repairReason: 'AC warm' },
      102: { repairPending: true, repairUrgent: false, repairReportedAtMin: 480, occupiedBy: null, repairReason: 'Dripping tap' },
      103: { repairPending: true, repairUrgent: false, repairReportedAtMin: 500, occupiedBy: 'Guest B', repairReason: 'Lamp broken' },
      104: { repairPending: true, repairUrgent: true, repairReportedAtMin: 590, occupiedBy: null, repairReason: 'Smoke smell' },
      105: { repairPending: true, repairActive: true, repairUrgent: true, repairReportedAtMin: 400 },
    });

    const pendingRepairs: RepairTask[] = [
      // Duplicate of room 101 with earlier deadline -> should deduplicate and keep min deadline!
      {
        room: 101,
        priority: 1,
        slaDeadlineMin: 490 + REPAIR_SLA_MIN,
        urgent: false,
        reason: 'AC reported earlier via message',
        occupied: false, // stale flag; live room is occupied!
      },
      // Separate pending task not yet flagged on RoomState
      {
        room: 201,
        priority: 1,
        slaDeadlineMin: 470 + REPAIR_SLA_MIN,
        urgent: false,
        reason: 'Window latch',
        occupied: false,
      },
      // Active repair room must be filtered out
      {
        room: 105,
        priority: 10_000,
        slaDeadlineMin: 400 + REPAIR_SLA_MIN,
        urgent: true,
        reason: 'Already being repaired',
        occupied: false,
      },
    ];

    const queue = scheduler.planRepairQueue({
      rooms,
      pendingRepairs,
      activeRepairRoom: 105,
      effectiveMaxRepairs: 1,
      hotelTimeMin: 600,
    });

    // Order: 104 (urgent) -> 101 (occupied, SLA 610) -> 103 (occupied, SLA 620) -> 201 (vacant, SLA 590) -> 102 (vacant, SLA 600)
    expect(queue.map((t) => t.room)).toEqual([104, 101, 103, 201, 102]);
    expect(queue[1]?.occupied).toBe(true);
    expect(queue[1]?.slaDeadlineMin).toBe(490 + REPAIR_SLA_MIN);

    // Respects activeRepairRoom !== null
    expect(
      scheduler.pickRepairDispatch({
        rooms,
        pendingRepairs,
        activeRepairRoom: 105,
        effectiveMaxRepairs: 1,
        hotelTimeMin: 600,
      }),
    ).toBeNull();

    // Respects effectiveMaxRepairs <= 0
    expect(
      scheduler.pickRepairDispatch({
        rooms,
        pendingRepairs,
        activeRepairRoom: null,
        effectiveMaxRepairs: 0,
        hotelTimeMin: 600,
      }),
    ).toBeNull();

    // Dispatches top urgent task when slot is open
    const picked = scheduler.pickRepairDispatch({
      rooms,
      pendingRepairs,
      activeRepairRoom: null,
      effectiveMaxRepairs: 1,
      hotelTimeMin: 600,
    });
    expect(picked?.room).toBe(104);
    expect(picked?.urgent).toBe(true);
  });

  // -------------------------------------------------------------------------
  // R-01 MAJOR 13: Shared eligibility rules prevent incompatible clean rooms from masking deficits
  // -------------------------------------------------------------------------

  it('does not mask dirty compatible rooms behind clean incompatible rooms (requiredFloor, forbiddenFloors, requiredMinTier, heldRooms, live reservations)', () => {
    // Part 1: Clean Floor 4 single (401) must NOT mask dirty Floor 2 single (201) when arrived guest (wait 3m < 10m) requires Floor 2
    const roomsFloor = makeHotelRooms();
    for (const r of roomsFloor) {
      r.occupiedBy = `Occ-${r.room}`;
    }
    const setRoom = (roomNum: number, overrides: Partial<RoomState>): void => {
      const idx = roomsFloor.findIndex((r) => r.room === roomNum);
      roomsFloor[idx] = { ...roomsFloor[idx]!, occupiedBy: null, ...overrides };
    };
    setRoom(401, { clean: true }); // clean but INCOMPATIBLE with requiredFloor: 2
    setRoom(201, { clean: false, dirtySinceMin: 590 }); // dirty & compatible
    setRoom(301, { clean: false, dirtySinceMin: 400 }); // older SLA-only dirty room

    const queueFloor = scheduler.planCleaningQueue({
      rooms: roomsFloor,
      bookings: [
        makeBooking({
          bookingId: 'B-FL2',
          guest: 'Floor 2 Guest',
          roomType: 'single',
          status: 'arrived',
          arrivedAtMin: 597, // wait 3m < 10m secondary relaxation
          constraints: makeConstraints({ requiredFloor: 2 }),
        }),
      ],
      hotelTimeMin: 600,
      activeCleanRooms: new Set(),
      effectiveMaxCleaners: 2,
      blockedFloors: [],
    });
    expect(queueFloor.map((t) => t.room)).toEqual([201, 301]);
    expect(queueFloor[0]?.neededByBookingId).toBe('B-FL2');

    // Part 2: Clean Floor 4 single (401) must NOT mask dirty Floor 2 double (203) when upcoming guest requires requiredMinTier: 'double'
    const roomsTier = makeHotelRooms();
    for (const r of roomsTier) {
      r.occupiedBy = `Occ-${r.room}`;
    }
    const setTierRoom = (roomNum: number, overrides: Partial<RoomState>): void => {
      const idx = roomsTier.findIndex((r) => r.room === roomNum);
      roomsTier[idx] = { ...roomsTier[idx]!, occupiedBy: null, ...overrides };
    };
    setTierRoom(401, { clean: true }); // clean single (incompatible with requiredMinTier: 'double' & forbiddenFloors: [4])
    setTierRoom(203, { clean: false, dirtySinceMin: 595 }); // dirty double on Floor 2
    setTierRoom(302, { clean: false, dirtySinceMin: 420 }); // older SLA-only single

    const queueTier = scheduler.planCleaningQueue({
      rooms: roomsTier,
      bookings: [
        makeBooking({
          bookingId: 'B-MT',
          guest: 'MinTier Upcoming',
          roomType: 'single',
          status: 'upcoming',
          arrivalTimeMin: 630,
          constraints: makeConstraints({ requiredMinTier: 'double', forbiddenFloors: [4] }),
        }),
      ],
      hotelTimeMin: 600,
      activeCleanRooms: new Set(),
      effectiveMaxCleaners: 2,
      blockedFloors: [],
    });
    expect(queueTier.map((t) => t.room)).toEqual([203, 302]);
    expect(queueTier[0]?.neededByBookingId).toBe('B-MT');

    // Part 3: Clean held room (201) does NOT mask dirty non-held room (202) at wait < 18m,
    // but satisfies demand at wait >= 18m; live booking reservation excludes stale-unoccupied room (303).
    const roomsHeld = makeHotelRooms();
    for (const r of roomsHeld) {
      r.occupiedBy = `Occ-${r.room}`;
    }
    const setHeldRoom = (roomNum: number, overrides: Partial<RoomState>): void => {
      const idx = roomsHeld.findIndex((r) => r.room === roomNum);
      roomsHeld[idx] = { ...roomsHeld[idx]!, occupiedBy: null, ...overrides };
    };
    setHeldRoom(201, { clean: true }); // held
    setHeldRoom(202, { clean: false, dirtySinceMin: 595 }); // non-held dirty
    setHeldRoom(301, { clean: false, dirtySinceMin: 400 }); // older SLA-only dirty
    setHeldRoom(303, { clean: false, dirtySinceMin: 350, assignedBookingId: null }); // reserved via live bookings[] only!
    setHeldRoom(105, { clean: false, dirtySinceMin: 300, blockedByNotice: true }); // blocked even in priorityCleanRooms

    const baseBookings: BookingRecord[] = [
      makeBooking({
        bookingId: 'B-LIVE-RES',
        guest: 'Live Reserved',
        roomType: 'double',
        status: 'staying',
        room: 303,
      }),
      makeBooking({
        bookingId: 'B-WAIT-15',
        guest: 'Waiter 15',
        roomType: 'single',
        status: 'arrived',
        arrivedAtMin: 585, // 15m < 18m held fallback
        constraints: makeConstraints({ forbiddenRooms: [301] }), // 301 stays SLA-only so 202 is tested directly
      }),
    ];
    const queueHeldEarly = scheduler.planCleaningQueue({
      rooms: roomsHeld,
      bookings: baseBookings,
      hotelTimeMin: 600,
      activeCleanRooms: new Set(),
      effectiveMaxCleaners: 2,
      blockedFloors: [],
      heldRooms: [201],
      priorityCleanRooms: [105],
    });
    expect(queueHeldEarly.map((t) => t.room)).toEqual([202, 301]);
    expect(queueHeldEarly[0]?.neededByBookingId).toBe('B-WAIT-15');

    const queueHeldLate = scheduler.planCleaningQueue({
      rooms: roomsHeld,
      bookings: [
        baseBookings[0]!,
        { ...baseBookings[1]!, arrivedAtMin: 582 }, // 18m >= 18m held fallback
      ],
      hotelTimeMin: 600,
      activeCleanRooms: new Set(),
      effectiveMaxCleaners: 2,
      blockedFloors: [],
      heldRooms: [201],
      priorityCleanRooms: [105],
    });
    expect(queueHeldLate.map((t) => t.room)).toEqual([301, 202]);
    expect(queueHeldLate[1]?.neededByBookingId).toBeNull();
  });

  // -------------------------------------------------------------------------
  // R-02 M13: Companion-pair-aware cleaning demand deficit computation
  // -------------------------------------------------------------------------

  it('prioritizes dirty room for sameFloorAsGuest pair when clean rooms sit on different floors (M13)', () => {
    const makeRooms = (): RoomState[] => {
      const rooms = makeHotelRooms();
      for (const r of rooms) {
        r.occupiedBy = `Occ-${r.room}`;
      }
      const openRoom = (roomNum: number, overrides: Partial<RoomState>): void => {
        const idx = rooms.findIndex((r) => r.room === roomNum);
        rooms[idx] = { ...rooms[idx]!, occupiedBy: null, ...overrides };
      };
      openRoom(201, { clean: true }); // clean Floor 2
      openRoom(301, { clean: true }); // clean Floor 3 (cannot share floor with 201!)
      openRoom(202, { clean: false, dirtySinceMin: 590 }); // newer dirty room that completes Floor 2 pair
      openRoom(401, { clean: false, dirtySinceMin: 400 }); // older SLA-only dirty room
      return rooms;
    };

    // Case 1: Arrived pair (wait < 10m)
    const arrivedBookings: BookingRecord[] = [
      makeBooking({
        bookingId: 'A',
        guest: 'Guest A',
        roomType: 'single',
        status: 'arrived',
        arrivedAtMin: 598,
        constraints: makeConstraints({ sameFloorAsGuest: '  guest b ' }),
      }),
      makeBooking({
        bookingId: 'B',
        guest: 'Guest B',
        roomType: 'single',
        status: 'arrived',
        arrivedAtMin: 598,
      }),
    ];
    const arrivedRooms = makeRooms();
    const roomsSnap = structuredClone(arrivedRooms);
    const bookingsSnap = structuredClone(arrivedBookings);
    const arrivedQueue = scheduler.planCleaningQueue({
      rooms: arrivedRooms,
      bookings: arrivedBookings,
      hotelTimeMin: 600,
      activeCleanRooms: new Set(),
      effectiveMaxCleaners: 2,
      blockedFloors: [],
    });
    expect(arrivedQueue.map((t) => t.room)).toEqual([202, 401]);
    expect(['A', 'B']).toContain(arrivedQueue[0]?.neededByBookingId);
    expect(arrivedQueue[1]?.neededByBookingId).toBeNull();
    expect(arrivedQueue[0]!.priority).toBeGreaterThan(arrivedQueue[1]!.priority);
    expect(arrivedRooms).toEqual(roomsSnap);
    expect(arrivedBookings).toEqual(bookingsSnap);

    // Case 2: Upcoming soon-arriving pair (within 60m lookahead)
    const upcomingQueue = scheduler.planCleaningQueue({
      rooms: makeRooms(),
      bookings: [
        makeBooking({
          bookingId: 'A-UP',
          guest: 'Guest A',
          roomType: 'single',
          status: 'upcoming',
          arrivalTimeMin: 640,
          constraints: makeConstraints({ sameFloorAsGuest: 'Guest B' }),
        }),
        makeBooking({
          bookingId: 'B-UP',
          guest: 'Guest B',
          roomType: 'single',
          status: 'upcoming',
          arrivalTimeMin: 645,
        }),
      ],
      hotelTimeMin: 600,
      activeCleanRooms: new Set(),
      effectiveMaxCleaners: 2,
      blockedFloors: [],
    });
    expect(upcomingQueue.map((t) => t.room)).toEqual([202, 401]);
    expect(['A-UP', 'B-UP']).toContain(upcomingQueue[0]?.neededByBookingId);
    expect(upcomingQueue[1]?.neededByBookingId).toBeNull();
    expect(upcomingQueue[0]!.priority).toBeGreaterThan(upcomingQueue[1]!.priority);

    // Case 3: Arrived pair past secondary relaxation threshold (wait >= 10m) lets clean 201+301 cover both
    const relaxedQueue = scheduler.planCleaningQueue({
      rooms: makeRooms(),
      bookings: [
        { ...arrivedBookings[0]!, arrivedAtMin: 590 }, // wait 10m
        { ...arrivedBookings[1]!, arrivedAtMin: 590 },
      ],
      hotelTimeMin: 600,
      activeCleanRooms: new Set(),
      effectiveMaxCleaners: 2,
      blockedFloors: [],
    });
    expect(relaxedQueue.map((t) => t.room)).toEqual([401, 202]);
    expect(relaxedQueue[0]?.neededByBookingId).toBeNull();
    expect(relaxedQueue[1]?.neededByBookingId).toBeNull();
  });

  it('prioritizes dirty middle room for adjacentToGuest pair when clean rooms are same-floor non-adjacent (M13)', () => {
    const rooms = makeHotelRooms();
    for (const r of rooms) {
      r.occupiedBy = `Occ-${r.room}`;
    }
    const openRoom = (roomNum: number, overrides: Partial<RoomState>): void => {
      const idx = rooms.findIndex((r) => r.room === roomNum);
      rooms[idx] = { ...rooms[idx]!, occupiedBy: null, ...overrides };
    };
    openRoom(201, { clean: true }); // Floor 2 single
    openRoom(203, { clean: true }); // Floor 2 double (same floor, NOT adjacent to 201!)
    openRoom(202, { clean: false, dirtySinceMin: 590 }); // dirty middle room adjacent to both 201 and 203
    openRoom(401, { clean: false, dirtySinceMin: 400 }); // older SLA-only dirty room

    const queue = scheduler.planCleaningQueue({
      rooms,
      bookings: [
        makeBooking({
          bookingId: 'ADJ-A',
          guest: 'Guest A',
          roomType: 'single',
          status: 'upcoming',
          arrivalTimeMin: 635,
          constraints: makeConstraints({ adjacentToGuest: 'Guest B' }),
        }),
        makeBooking({
          bookingId: 'ADJ-B',
          guest: 'Guest B',
          roomType: 'single',
          status: 'upcoming',
          arrivalTimeMin: 640,
        }),
      ],
      hotelTimeMin: 600,
      activeCleanRooms: new Set(),
      effectiveMaxCleaners: 2,
      blockedFloors: [],
    });

    expect(queue.map((t) => t.room)).toEqual([202, 401]);
    expect(['ADJ-A', 'ADJ-B']).toContain(queue[0]?.neededByBookingId);
    expect(queue[1]?.neededByBookingId).toBeNull();
    expect(queue[0]!.priority).toBeGreaterThan(queue[1]!.priority);
  });

  it('enforces joint tier, stepFree, staying/assigned companion, and shared-room constraints in cleaning demand (M13)', () => {
    const makeAllOccupied = (): RoomState[] => {
      const rooms = makeHotelRooms();
      for (const r of rooms) {
        r.occupiedBy = `Occ-${r.room}`;
      }
      return rooms;
    };
    const open = (rooms: RoomState[], roomNum: number, overrides: Partial<RoomState>): void => {
      const idx = rooms.findIndex((r) => r.room === roomNum);
      rooms[idx] = { ...rooms[idx]!, occupiedBy: null, ...overrides };
    };

    // Case 1: Mixed tier sameFloor pair — A (double) + B (single).
    // Clean 201 (single), 202 (single), 303 (double) cannot jointly satisfy the pair; dirty 203 (double) completes Floor 2!
    const tierRooms = makeAllOccupied();
    open(tierRooms, 201, { clean: true });
    open(tierRooms, 202, { clean: true });
    open(tierRooms, 303, { clean: true });
    open(tierRooms, 203, { clean: false, dirtySinceMin: 590 });
    open(tierRooms, 401, { clean: false, dirtySinceMin: 400 });
    const tierQueue = scheduler.planCleaningQueue({
      rooms: tierRooms,
      bookings: [
        makeBooking({
          bookingId: 'T-A',
          guest: 'Double Companion',
          roomType: 'double',
          status: 'arrived',
          arrivedAtMin: 598,
          constraints: makeConstraints({ sameFloorAsGuest: 'Single Companion' }),
        }),
        makeBooking({
          bookingId: 'T-B',
          guest: 'Single Companion',
          roomType: 'single',
          status: 'arrived',
          arrivedAtMin: 598,
        }),
      ],
      hotelTimeMin: 600,
      activeCleanRooms: new Set(),
      effectiveMaxCleaners: 2,
      blockedFloors: [],
    });
    expect(tierQueue.map((t) => t.room)).toEqual([203, 401]);
    expect(tierQueue[0]?.neededByBookingId).toBe('T-A');
    expect(tierQueue[1]?.neededByBookingId).toBeNull();

    // Case 2: stepFree + sameFloor pair — clean 101 (single) & 203 (double) cannot share floor; dirty 103 (double) completes Floor 1!
    const sfRooms = makeAllOccupied();
    open(sfRooms, 101, { clean: true });
    open(sfRooms, 203, { clean: true });
    open(sfRooms, 103, { clean: false, dirtySinceMin: 595 });
    open(sfRooms, 401, { clean: false, dirtySinceMin: 400 });
    const sfQueue = scheduler.planCleaningQueue({
      rooms: sfRooms,
      bookings: [
        makeBooking({
          bookingId: 'SF-A',
          guest: 'StepFree A',
          roomType: 'single',
          stepFree: true,
          status: 'arrived',
          arrivedAtMin: 598,
          constraints: makeConstraints({ sameFloorAsGuest: 'Double B' }),
        }),
        makeBooking({
          bookingId: 'SF-B',
          guest: 'Double B',
          roomType: 'double',
          status: 'arrived',
          arrivedAtMin: 598,
        }),
      ],
      hotelTimeMin: 600,
      activeCleanRooms: new Set(),
      effectiveMaxCleaners: 2,
      blockedFloors: [],
    });
    expect(sfQueue.map((t) => t.room)).toEqual([103, 401]);
    expect(sfQueue[0]?.neededByBookingId).toBe('SF-B');
    expect(sfQueue[1]?.neededByBookingId).toBeNull();

    // Case 3: Linked to already-staying companion (adjacentToGuest) — clean 204 (same floor, NOT adjacent) must NOT mask dirty 203!
    const stayingRooms = makeAllOccupied();
    stayingRooms.find((r) => r.room === 202)!.assignedBookingId = 'STAY-S';
    open(stayingRooms, 204, { clean: true });
    open(stayingRooms, 203, { clean: false, dirtySinceMin: 595 });
    open(stayingRooms, 401, { clean: false, dirtySinceMin: 400 });
    const stayingQueue = scheduler.planCleaningQueue({
      rooms: stayingRooms,
      bookings: [
        makeBooking({
          bookingId: 'STAY-S',
          guest: 'Staying S',
          roomType: 'single',
          status: 'staying',
          room: 202,
        }),
        makeBooking({
          bookingId: 'NEW-ADJ',
          guest: 'Joining Guest',
          roomType: 'single',
          status: 'arrived',
          arrivedAtMin: 597,
          constraints: makeConstraints({ adjacentToGuest: 'staying s' }),
        }),
      ],
      hotelTimeMin: 600,
      activeCleanRooms: new Set(),
      effectiveMaxCleaners: 2,
      blockedFloors: [],
    });
    expect(stayingQueue.map((t) => t.room)).toEqual([203, 401]);
    expect(stayingQueue[0]?.neededByBookingId).toBe('NEW-ADJ');
    expect(stayingQueue[1]?.neededByBookingId).toBeNull();

    // Case 4: Linked to pre-assigned upcoming booking (sameFloorAsGuest) — clean 301 must NOT mask dirty 201!
    const preAssignedRooms = makeAllOccupied();
    open(preAssignedRooms, 301, { clean: true });
    open(preAssignedRooms, 201, { clean: false, dirtySinceMin: 595 });
    open(preAssignedRooms, 401, { clean: false, dirtySinceMin: 400 });
    const preAssignedQueue = scheduler.planCleaningQueue({
      rooms: preAssignedRooms,
      bookings: [
        makeBooking({
          bookingId: 'PRE-S',
          guest: 'Preassigned S',
          roomType: 'single',
          status: 'upcoming',
          room: 202,
          arrivalTimeMin: 700,
        }),
        makeBooking({
          bookingId: 'NEW-SF',
          guest: 'Same Floor Joiner',
          roomType: 'single',
          status: 'upcoming',
          arrivalTimeMin: 630,
          constraints: makeConstraints({ sameFloorAsGuest: 'Preassigned S' }),
        }),
      ],
      hotelTimeMin: 600,
      activeCleanRooms: new Set(),
      effectiveMaxCleaners: 2,
      blockedFloors: [],
    });
    expect(preAssignedQueue.map((t) => t.room)).toEqual([201, 401]);
    expect(preAssignedQueue[0]?.neededByBookingId).toBe('NEW-SF');
    expect(preAssignedQueue[1]?.neededByBookingId).toBeNull();

    // Case 5: Unrelated higher-wait booking C sharing clean rooms with pair (A, B).
    // Clean {201, 202, 301} jointly satisfy C->301 and (A,B)->{201,202}, so dirty 401 stays SLA-only!
    const zeroDeficitRooms = makeAllOccupied();
    open(zeroDeficitRooms, 201, { clean: true });
    open(zeroDeficitRooms, 202, { clean: true });
    open(zeroDeficitRooms, 301, { clean: true });
    open(zeroDeficitRooms, 401, { clean: false, dirtySinceMin: 400 });
    const zeroDeficitQueue = scheduler.planCleaningQueue({
      rooms: zeroDeficitRooms,
      bookings: [
        makeBooking({
          bookingId: 'C-SOLO',
          guest: 'Solo Earlier',
          roomType: 'single',
          status: 'arrived',
          arrivedAtMin: 595,
        }),
        makeBooking({
          bookingId: 'P-A',
          guest: 'Pair A',
          roomType: 'single',
          status: 'arrived',
          arrivedAtMin: 598,
          constraints: makeConstraints({ sameFloorAsGuest: 'Pair B' }),
        }),
        makeBooking({
          bookingId: 'P-B',
          guest: 'Pair B',
          roomType: 'single',
          status: 'arrived',
          arrivedAtMin: 598,
        }),
      ],
      hotelTimeMin: 600,
      activeCleanRooms: new Set(),
      effectiveMaxCleaners: 2,
      blockedFloors: [],
    });
    expect(zeroDeficitQueue.map((t) => t.room)).toEqual([401]);
    expect(zeroDeficitQueue[0]?.neededByBookingId).toBeNull();

    // Case 6: No clean room has a dirty neighbor — pair requires BOTH dirty 201 and dirty 202 ahead of older SLA-only 401!
    const twoDirtyRooms = makeAllOccupied();
    open(twoDirtyRooms, 301, { clean: true });
    open(twoDirtyRooms, 201, { clean: false, dirtySinceMin: 590 });
    open(twoDirtyRooms, 202, { clean: false, dirtySinceMin: 592 });
    open(twoDirtyRooms, 401, { clean: false, dirtySinceMin: 400 });
    const twoDirtyQueue = scheduler.planCleaningQueue({
      rooms: twoDirtyRooms,
      bookings: [
        makeBooking({
          bookingId: 'D-A',
          guest: 'Dirty Pair A',
          roomType: 'single',
          status: 'upcoming',
          arrivalTimeMin: 630,
          constraints: makeConstraints({ adjacentToGuest: 'Dirty Pair B' }),
        }),
        makeBooking({
          bookingId: 'D-B',
          guest: 'Dirty Pair B',
          roomType: 'single',
          status: 'upcoming',
          arrivalTimeMin: 635,
        }),
      ],
      hotelTimeMin: 600,
      activeCleanRooms: new Set(),
      effectiveMaxCleaners: 2,
      blockedFloors: [],
    });
    expect(twoDirtyQueue.map((t) => t.room)).toEqual([201, 202, 401]);
    expect(twoDirtyQueue[0]?.neededByBookingId).not.toBeNull();
    expect(twoDirtyQueue[1]?.neededByBookingId).not.toBeNull();
    expect(twoDirtyQueue[2]?.neededByBookingId).toBeNull();

    // Case 7: Notice-priority room 202 is excluded from supply so evacuees aren't masked; 203 still gets demand priority ahead of 401!
    const noticeRooms = makeAllOccupied();
    open(noticeRooms, 201, { clean: true });
    open(noticeRooms, 301, { clean: true });
    open(noticeRooms, 202, { clean: false, dirtySinceMin: 595 }); // notice-priority (may be reserved for evacuee)
    open(noticeRooms, 203, { clean: false, dirtySinceMin: 590 }); // non-notice dirty double on Floor 2
    open(noticeRooms, 401, { clean: false, dirtySinceMin: 400 }); // older SLA-only
    const noticeQueue = scheduler.planCleaningQueue({
      rooms: noticeRooms,
      bookings: [
        makeBooking({
          bookingId: 'N-A',
          guest: 'Notice Pair A',
          roomType: 'single',
          status: 'arrived',
          arrivedAtMin: 598,
          constraints: makeConstraints({ sameFloorAsGuest: 'Notice Pair B' }),
        }),
        makeBooking({
          bookingId: 'N-B',
          guest: 'Notice Pair B',
          roomType: 'single',
          status: 'arrived',
          arrivedAtMin: 598,
        }),
      ],
      hotelTimeMin: 600,
      activeCleanRooms: new Set(),
      effectiveMaxCleaners: 2,
      blockedFloors: [],
      priorityCleanRooms: [202],
    });
    expect(noticeQueue.map((t) => t.room)).toEqual([202, 203, 401]);
    expect(noticeQueue[1]?.neededByBookingId).not.toBeNull();
    expect(noticeQueue[2]?.neededByBookingId).toBeNull();
  });
});
