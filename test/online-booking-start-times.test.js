const { test } = require("node:test");
const assert = require("node:assert/strict");
const { OnlineBookingsController } = require("../dist/modules/online-bookings/online-bookings.controller.js");
const { bookingStartTimes, OnlineBookingsService } = require("../dist/modules/online-bookings/online-bookings.service.js");
const { ReservationsService } = require("../dist/modules/reservations/reservations.service.js");

test("partial closures keep the other turn bookable, including next-day arrivals", async () => {
  const date = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
  const serviceDate = new Date(date);
  const settings = { isEnabled: true, minPartySize: 1, maxPartySize: 10, maxAdvanceDays: 30, minAdvanceMinutes: 0 };
  const branch = { id: "branch", publicSlug: "branch", isEnabled: true, publicBookingEnabled: true, onlineBookingDurationMinutes: 180 };
  const lunch = { isEnabled: true, service: "lunch", startTime: "12:00", endTime: "12:15" };
  const dinner = { id: "dinner", startTime: "20:00", lastArrivalTime: "00:00", endTime: "01:00", turnoverMinutes: 0 };
  let exception;
  let specials = [dinner];
  const exceptionForDate = ({ where }) => where.serviceDate.getTime() === serviceDate.getTime() ? exception : null;
  const prisma = {
    restaurant: { findUnique: async () => ({ id: "restaurant", isActive: true, onlineBooking: settings }) },
    branch: { findFirst: async () => branch },
    bookingException: {
      findMany: async () => [],
      findFirst: async (query) => exceptionForDate(query),
      findUnique: async ({ where }) => exceptionForDate({ where: where.branchId_serviceDate })
    },
    bookingWindow: { findMany: async () => [lunch] },
    specialService: { findMany: async () => specials },
    bookingCutoffRule: { findFirst: async () => null }
  };
  const reservations = new ReservationsService(prisma, {}, {});
  reservations.findAvailableRoomForRestaurant = async () => ({ roomId: "room" });
  reservations.createReservationForRestaurant = async (restaurantId, input) => {
    const special = await reservations.resolveSpecialService(restaurantId, branch.id, serviceDate, input.serviceTime);
    await reservations.validateBookingException(restaurantId, branch.id, serviceDate, input.serviceTime, special?.startTime);
    return { code: "TEST123", serviceTime: input.serviceTime };
  };
  const booking = new OnlineBookingsService(prisma, reservations, {});
  const query = { branch: branch.publicSlug, date, partySize: 2, preferredFeatures: [] };
  const input = { ...query, fullName: "Test Guest", phone: "1234567" };
  const calendarQuery = { ...query, month: date.slice(0, 7) };

  exception = { type: "closed_dinner", windows: [] };
  const lunchSlots = await booking.availability("restaurant", query, "test");
  assert.deepEqual(lunchSlots.slots.map(({ time }) => time), ["12:00", "12:15"]);
  assert.ok((await booking.calendar("restaurant", calendarQuery, "test")).availableDates.includes(date));
  await assert.rejects(booking.createPublicReservation("restaurant", { ...input, time: "00:00" }, "test"), { status: 409 });
  await assert.rejects(reservations.validateBookingException("restaurant", branch.id, serviceDate, "00:00", dinner.startTime), { status: 409 });
  await reservations.validateBookingException("restaurant", branch.id, serviceDate, "12:00");

  exception = { type: "closed_lunch", windows: [] };
  const dinnerSlots = await booking.availability("restaurant", query, "test");
  assert.ok(dinnerSlots.slots.every(({ time }) => time >= "20:00" || time === "00:00"));
  assert.ok(dinnerSlots.slots.some(({ time, arrivesNextDay }) => time === "00:00" && arrivesNextDay));
  assert.equal((await booking.createPublicReservation("restaurant", { ...input, time: "00:00" }, "test")).time, "00:00");
  await assert.rejects(reservations.validateBookingException("restaurant", branch.id, serviceDate, "12:00"), { status: 409 });

  specials = [];
  assert.ok(!(await booking.calendar("restaurant", calendarQuery, "test")).availableDates.includes(date));
});

test("weekly lunch and dinner offer slots every 15 minutes, including the configured end", () => {
  const lunch = bookingStartTimes({ isEnabled: true, startTime: "12:00", endTime: "14:30", intervalMin: 10 }, 180);
  const dinner = bookingStartTimes({ isEnabled: true, startTime: "20:00", endTime: "21:30", intervalMin: 10 }, 180);
  assert.equal(lunch[0], "12:00");
  assert.equal(lunch.at(-1), "14:30");
  assert.equal(lunch.length, 11);
  assert.ok(lunch.every((time, index) => index === 0 || Number(time.slice(0, 2)) * 60 + Number(time.slice(3)) - (Number(lunch[index - 1].slice(0, 2)) * 60 + Number(lunch[index - 1].slice(3))) === 15));
  assert.equal(dinner[0], "20:00");
  assert.equal(dinner.at(-1), "21:30");
  assert.equal(dinner.length, 7);
});

test("special services keep their full reserved duration within each turn", () => {
  const first = bookingStartTimes({ isEnabled: true, startTime: "12:00", endTime: "14:00", intervalMin: 120, durationMinutes: 120, specialServiceId: "first" }, 180);
  const second = bookingStartTimes({ isEnabled: true, startTime: "14:30", endTime: "16:00", intervalMin: 90, durationMinutes: 90, specialServiceId: "second" }, 180);
  const tooShort = bookingStartTimes({ isEnabled: true, startTime: "12:00", endTime: "13:30", intervalMin: 90, durationMinutes: 120, specialServiceId: "short" }, 180);
  assert.deepEqual(first, ["12:00"]);
  assert.deepEqual(second, ["14:30"]);
  assert.deepEqual(tooShort, []);
});

test("a single special service supports fixed, flexible and next-day public arrivals", async (context) => {
  const month = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 2, 1)).toISOString().slice(0, 7);
  const date = `${month}-25`;
  const user = { sub: "owner", scope: "restaurant", role: "restaurant_owner", restaurantId: "restaurant" };
  const branch = { id: "branch", publicSlug: "puerto-madero", isEnabled: true, publicBookingEnabled: true, onlineBookingDurationMinutes: 180 };
  const settings = { isEnabled: true, accentColor: "#FF5A00", minPartySize: 1, maxPartySize: 10, maxAdvanceDays: 180, minAdvanceMinutes: 0 };
  const restaurant = { id: user.restaurantId, isActive: true, onlineBooking: settings };
  const config = { ...settings, bookingWindows: [], exceptions: [{ branchId: branch.id, serviceDate: date, type: "custom_hours", windows: [] }] };
  const lunchWindow = { service: "lunch", startTime: "12:00", endTime: "12:15", intervalMin: 15 };
  const serviceDate = new Date(`${date}T00:00:00.000Z`);
  const special = { label: "Navidad", startTime: "19:00", endTime: "00:30" };
  let saved;
  let exception;
  const prisma = {
    restaurant: { findUnique: async () => restaurant },
    branch: { findFirst: async () => branch, findMany: async () => [branch] },
    specialService: {
      findMany: async () => saved ? [saved] : [],
      deleteMany: async () => {},
      create: async ({ data }) => { saved = { id: "navidad", ...data, reservations: [] }; },
      update: async ({ where, data }) => {
        assert.equal(where.id, saved.id);
        Object.assign(saved, data);
      }
    },
    onlineBookingSettings: { findUnique: async () => settings, upsert: async () => {} },
    restaurantCustomization: { upsert: async () => {} },
    onlineBookingSchedule: { deleteMany: async () => {} },
    bookingWindow: { deleteMany: async () => {}, findMany: async () => [{ isEnabled: true, ...lunchWindow }] },
    bookingException: {
      findMany: async () => [],
      deleteMany: async () => {},
      createMany: async ({ data }) => { [exception] = data; },
      findFirst: async () => exception,
      findUnique: async () => exception
    },
    bookingCutoffRule: { findFirst: async () => null },
    auditLog: { create: async () => {} },
    $transaction: async (fn) => fn(prisma)
  };
  const reservations = new ReservationsService(prisma, {}, {});
  let created;
  reservations.findAvailableRoomForRestaurant = async (input) => {
    const service = await reservations.resolveSpecialService(user.restaurantId, branch.id, serviceDate, input.serviceTime);
    assert.equal(input.durationMinutes, service?.durationMinutes ?? branch.onlineBookingDurationMinutes);
    return { roomId: "room" };
  };
  reservations.createReservationForRestaurant = async (_restaurantId, input) => {
    created = input;
    return { code: "ABC123", serviceTime: input.serviceTime, partySize: input.partySize };
  };
  const service = new OnlineBookingsService(prisma, reservations, { log: async () => {} });
  service.getOwnerConfig = async () => config;
  const owner = new OnlineBookingsController(service);

  await assert.rejects(owner.save(user, config), { status: 400 });
  const rows = await owner.saveSpecialServices(user, { branchId: branch.id, serviceDate: date, services: [special] });
  assert.deepEqual(rows.map(({ durationMinutes, intervalMin }) => [durationMinutes, intervalMin]), [[330, 330]]);
  await owner.save(user, config);
  await reservations.validateBookingException(user.restaurantId, branch.id, serviceDate, "12:00");
  const query = { branch: branch.publicSlug, date, partySize: 2, preferredFeatures: [] };
  const availability = await service.availability("slug", query, "overnight");
  assert.deepEqual(availability.slots, [{ time: "19:00", available: true, departureTime: "00:30" }]);
  const input = { ...query, fullName: "Test Guest", phone: "1234567" };
  for (const time of ["12:00", "19:15", "00:30"]) {
    await assert.rejects(service.createPublicReservation("slug", { ...input, time }, "overnight"), { status: 409 });
  }
  await service.createPublicReservation("slug", { ...input, time: "19:00" }, "overnight");
  assert.equal(created.durationMinutes, 330);

  const saveChoice = (publicSpecialServicesOnly, windows) => owner.save(user, {
    ...config,
    exceptions: [{ ...config.exceptions[0], windows, publicSpecialServicesOnly }]
  });
  await saveChoice(true, [lunchWindow]);
  assert.equal(exception.publicSpecialServicesOnly, true);
  assert.deepEqual(exception.windows, [lunchWindow]);
  assert.deepEqual((await service.availability("slug", query, "checked")).slots.map(({ time }) => time), ["19:00"]);
  await assert.rejects(service.createPublicReservation("slug", { ...input, time: "12:00" }, "checked"), { status: 409 });

  await saveChoice(false, exception.windows);
  assert.equal(exception.publicSpecialServicesOnly, false);
  assert.deepEqual(exception.windows, [lunchWindow]);
  const expectedStarts = ["12:00", "12:15", "19:00"];
  assert.deepEqual((await service.availability("slug", query, "unchecked")).slots.map(({ time }) => time), expectedStarts);

  await saveChoice(false, []);
  assert.deepEqual((await service.availability("slug", query, "use-weekly")).slots.map(({ time }) => time), expectedStarts);

  const updateService = (changes) => owner.saveSpecialServices(user, {
    branchId: branch.id, serviceDate: date, services: [{ ...special, id: saved.id, ...changes }]
  });
  await assert.rejects(updateService({ lastArrivalTime: "18:45" }), { status: 400 });
  await assert.rejects(updateService({ lastArrivalTime: "19:10" }), { status: 400 });
  await assert.rejects(updateService({ endTime: "20:00", lastArrivalTime: "20:00" }), { status: 400 });
  await updateService({ endTime: "00:00", lastArrivalTime: "19:45" });
  await saveChoice(true, []);
  const flexible = await service.availability("slug", query, "arrival-window");
  assert.deepEqual(flexible.slots.map(({ time }) => time), ["19:00", "19:15", "19:30", "19:45"]);
  assert.ok(flexible.slots.every((slot) => slot.departureTime === "00:00" && slot.hasArrivalWindow));
  assert.ok((await service.calendar("slug", { ...query, month }, "arrival-window")).availableDates.includes(date));
  assert.deepEqual(await service.validateSlot("slug", { ...query, time: "19:45" }, "arrival-window"), { available: true });
  for (const time of ["19:40", "20:00", "00:00"]) {
    await assert.rejects(service.createPublicReservation("slug", { ...input, time }, "arrival-window"), { status: 409 });
  }
  await service.createPublicReservation("slug", { ...input, time: "19:45" }, "arrival-window");
  assert.equal(created.durationMinutes, 255);

  saved.reservations = [{ serviceTime: "19:45" }];
  await assert.rejects(updateService({ endTime: "00:00", lastArrivalTime: "19:30" }), { status: 409 });
  await assert.rejects(updateService({ endTime: "00:00", lastArrivalTime: null }), { status: 409 });
  await updateService({ endTime: "00:00", lastArrivalTime: "20:00" });

  saved.reservations = [];
  await assert.rejects(updateService({ endTime: "00:30", lastArrivalTime: "00:30" }), { status: 400 });
  await updateService({ endTime: "00:30", lastArrivalTime: "00:00" });
  const overnight = await service.availability("slug", query, "midnight-arrival");
  assert.deepEqual(overnight.slots.slice(-3), [
    { time: "23:30", available: true, departureTime: "00:30", hasArrivalWindow: true },
    { time: "23:45", available: true, departureTime: "00:30", hasArrivalWindow: true },
    { time: "00:00", available: true, departureTime: "00:30", arrivesNextDay: true, hasArrivalWindow: true }
  ]);
  assert.equal((await reservations.resolveSpecialService(user.restaurantId, branch.id, serviceDate, "00:00")).arrivesNextDay, true);
  await assert.rejects(service.createPublicReservation("slug", { ...input, time: "00:15" }, "midnight-arrival"), { status: 409 });
  const confirmation = await service.createPublicReservation("slug", { ...input, time: "00:00" }, "midnight-arrival");
  assert.equal(confirmation.date, `${month}-26`);
  assert.equal(created.serviceDate, date);
  assert.equal(created.durationMinutes, 30);

  context.mock.timers.enable({ apis: ["Date"], now: new Date(`${date}T23:50:00-03:00`) });
  settings.minAdvanceMinutes = 15;
  assert.deepEqual((await service.availability("slug", query, "midnight-cutoff")).slots, []);
  settings.minAdvanceMinutes = 0;
  assert.deepEqual((await service.availability("slug", query, "midnight-cutoff")).slots.map(({ time }) => time), ["00:00"]);
});

test("a table reserved until 00:30 is unavailable on both sides of midnight", async () => {
  const night = new Date("2026-12-25");
  const morning = new Date("2026-12-26");
  const table = { id: "table", seats: 2 };
  const booking = (serviceDate, serviceTime, durationMinutes, arrivesNextDay = false) => ({
    serviceDate, serviceTime, durationMinutes, arrivesNextDay, turnoverMinutes: 0, tables: [{ tableId: table.id }]
  });
  let reservations = [booking(night, "19:00", 330)];
  const prisma = {
    table: { findMany: async () => [table] },
    reservation: {
      findMany: async ({ where }) => reservations.filter(({ serviceDate }) => serviceDate >= where.serviceDate.gte && serviceDate <= where.serviceDate.lte)
    },
    serviceState: { findMany: async () => [] },
    reservationRoomAssignment: { findMany: async () => [] }
  };
  const service = new ReservationsService(prisma, {}, {});
  const availability = (serviceDate, serviceTime, durationMinutes, arrivesNextDay = false) => service.listAvailableTables(prisma, {
    restaurantId: "restaurant", roomId: "room", partySize: 2, serviceDate, serviceTime, durationMinutes, arrivesNextDay
  });

  assert.deepEqual(await availability(morning, "00:15", 180), []);
  assert.deepEqual(await availability(morning, "00:30", 180), [table]);
  reservations = [booking(morning, "00:15", 180)];
  assert.deepEqual(await availability(night, "19:00", 330), []);
  assert.deepEqual(await availability(night, "00:00", 30, true), []);
  reservations = [booking(night, "00:00", 30, true)];
  assert.deepEqual(await availability(night, "00:00", 180), [table]);
  assert.deepEqual(await availability(morning, "00:15", 180), []);
  assert.deepEqual(await availability(morning, "00:30", 180), [table]);
});

test("calendar, availability and creation agree on weekly and special-service starts", async () => {
  const futureMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 2, 1));
  const month = futureMonth.toISOString().slice(0, 7);
  const specialDate = `${month}-18`;
  const regularDate = `${month}-19`;
  const branch = { id: "branch", publicSlug: "puerto-madero", isEnabled: true, publicBookingEnabled: true, onlineBookingDurationMinutes: 180, name: "Puerto Madero" };
  const restaurant = { id: "restaurant", name: "Estilo Campo", isActive: true, onlineBooking: { isEnabled: true, minPartySize: 1, maxPartySize: 15, maxAdvanceDays: 180, minAdvanceMinutes: 0 }, branches: [branch] };
  const prisma = {
    restaurant: { findUnique: async () => restaurant },
    branch: { findFirst: async () => branch },
    specialService: { findMany: async ({ where }) => where.serviceDate.toISOString().slice(0, 10) === specialDate ? [
      { id: "first", startTime: "12:00", endTime: "14:00", intervalMin: 120, durationMinutes: 120, turnoverMinutes: 0, label: "Primer turno" },
      { id: "second", startTime: "14:30", endTime: "16:00", intervalMin: 90, durationMinutes: 90, turnoverMinutes: 0, label: "Segundo turno" }
    ] : [] },
    bookingException: { findFirst: async () => null, findMany: async () => [] },
    bookingWindow: { findMany: async () => [
      { isEnabled: true, service: "lunch", startTime: "12:00", endTime: "14:30", intervalMin: 10 },
      { isEnabled: true, service: "dinner", startTime: "20:00", endTime: "21:30", intervalMin: 10 }
    ] },
    bookingCutoffRule: { findFirst: async () => null }
  };
  const assignment = { roomId: "room" };
  const reservations = { findAvailableRoomForRestaurant: async () => assignment, createReservationForRestaurant: async () => ({ code: "ABC123", serviceTime: "14:20", partySize: 2 }) };
  const service = new OnlineBookingsService(prisma, reservations, {});
  const calendar = await service.calendar("estilo-campo", { branch: branch.publicSlug, month, partySize: 2 }, "test-calendar");
  assert.ok(calendar.availableDates.includes(specialDate));
  assert.ok(calendar.availableDates.includes(regularDate));
  const regular = await service.availability("estilo-campo", { branch: branch.publicSlug, date: regularDate, partySize: 2, preferredFeatures: [] }, "test-regular");
  assert.equal(regular.slots.length, 18);
  assert.ok(regular.slots.some((slot) => slot.time === "14:30"));
  const special = await service.availability("estilo-campo", { branch: branch.publicSlug, date: specialDate, partySize: 2, preferredFeatures: [] }, "test-special");
  assert.deepEqual(special.slots.map((slot) => slot.time), ["12:00", "14:30", "20:00", "20:15", "20:30", "20:45", "21:00", "21:15", "21:30"]);
  assert.deepEqual(special.slots.slice(0, 2), [
    { time: "12:00", available: true, departureTime: "14:00" },
    { time: "14:30", available: true, departureTime: "16:00" }
  ]);
  assert.equal(special.slots.find((slot) => slot.time === "20:00").departureTime, undefined);
  const dinner = await service.createPublicReservation("estilo-campo", { branch: branch.publicSlug, date: specialDate, partySize: 2, time: "20:00", fullName: "Test Guest", phone: "1234567", preferredFeatures: [] }, "test-special-dinner");
  assert.equal(dinner.code, "ABC123");
  await assert.rejects(service.createPublicReservation("estilo-campo", { branch: branch.publicSlug, date: specialDate, partySize: 2, time: "13:00", fullName: "Test Guest", phone: "1234567", preferredFeatures: [] }, "test-invalid-lunch"), { status: 409 });
  const created = await service.createPublicReservation("estilo-campo", { branch: branch.publicSlug, date: regularDate, partySize: 2, time: "14:30", fullName: "Test Guest", phone: "1234567", preferredFeatures: [] }, "test-create");
  assert.equal(created.code, "ABC123");
});

test("special shifts keep closed dates and disabled or custom dinner windows respected", async () => {
  const date = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 2, 18)).toISOString().slice(0, 10);
  const branch = { id: "branch", publicSlug: "branch", isEnabled: true, publicBookingEnabled: true, onlineBookingDurationMinutes: 120 };
  const restaurant = { id: "restaurant", isActive: true, onlineBooking: { isEnabled: true, minPartySize: 1, maxPartySize: 10, maxAdvanceDays: 180, minAdvanceMinutes: 0 } };
  let exception = null;
  let dinnerEnabled = false;
  const prisma = {
    restaurant: { findUnique: async () => restaurant }, branch: { findFirst: async () => branch },
    specialService: { findMany: async () => [{ id: "lunch", startTime: "12:00", endTime: "14:00", durationMinutes: 120, turnoverMinutes: 0, intervalMin: 120 }] },
    bookingException: { findFirst: async () => exception },
    bookingWindow: { findMany: async () => [{ isEnabled: dinnerEnabled, service: "dinner", startTime: "20:00", endTime: "20:30", intervalMin: 15 }] },
    bookingCutoffRule: { findFirst: async () => null }
  };
  const service = new OnlineBookingsService(prisma, { findAvailableRoomForRestaurant: async () => ({ roomId: "room" }) }, {});
  const query = { branch: "branch", date, partySize: 2, preferredFeatures: [] };
  assert.deepEqual((await service.availability("slug", query, "disabled-dinner")).slots.map((slot) => slot.time), ["12:00"]);
  dinnerEnabled = true;
  assert.deepEqual((await service.availability("slug", query, "regular-dinner")).slots.map((slot) => slot.time), ["12:00", "20:00", "20:15", "20:30"]);
  exception = { type: "custom_hours", windows: [{ service: "dinner", startTime: "21:00", endTime: "21:30" }] };
  assert.deepEqual((await service.availability("slug", query, "custom-dinner")).slots.map((slot) => slot.time), ["12:00", "21:00", "21:15", "21:30"]);
  exception = { type: "closed" };
  assert.deepEqual((await service.availability("slug", query, "closed-date")).slots, []);
});

test("reservation validation allows regular dinner alongside special lunch but rejects extra lunch starts", async () => {
  const date = new Date("2026-10-18T00:00:00.000Z");
  const prisma = { specialService: { findMany: async () => [{ id: "first", startTime: "12:00", endTime: "14:00", durationMinutes: 120, turnoverMinutes: 0 }] } };
  const reservations = new ReservationsService(prisma, {}, {});
  assert.equal((await reservations.resolveSpecialService("restaurant", "branch", date, "12:00")).id, "first");
  await assert.rejects(reservations.resolveSpecialService("restaurant", "branch", date, "13:00"), { status: 409 });
  assert.equal(await reservations.resolveSpecialService("restaurant", "branch", date, "20:00"), null);
});

test("custom dinner windows accept their last advertised arrival time", async () => {
  const prisma = { bookingException: { findUnique: async () => ({ type: "custom_hours", windows: [{ service: "dinner", startTime: "21:00", endTime: "21:30" }] }) } };
  const reservations = new ReservationsService(prisma, {}, {});
  const date = new Date("2026-10-18T00:00:00.000Z");
  await reservations.validateBookingException("restaurant", "branch", date, "21:30");
  await assert.rejects(reservations.validateBookingException("restaurant", "branch", date, "21:45"), { status: 409 });
});

test("WhatsApp-only date is shown for contact but cannot create a public reservation", async () => {
  const month = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 2, 1)).toISOString().slice(0, 7);
  const date = `${month}-15`;
  const branch = { id: "branch", publicSlug: "branch", name: "Branch", isEnabled: true, publicBookingEnabled: true, onlineBookingDurationMinutes: 120 };
  const restaurant = { id: "restaurant", slug: "restaurant", name: "Restaurant", isActive: true, onlineBooking: { isEnabled: true, minPartySize: 1, maxPartySize: 10, maxAdvanceDays: 180, minAdvanceMinutes: 0 } };
  let created = false;
  const prisma = {
    restaurant: { findUnique: async () => restaurant }, branch: { findFirst: async () => branch },
    bookingException: { findMany: async () => [{ serviceDate: new Date(`${date}T00:00:00Z`) }], findFirst: async ({ where }) => where.serviceDate.toISOString().slice(0, 10) === date ? { type: "whatsapp_only" } : null },
    specialService: { findMany: async () => [] },
    bookingWindow: { findMany: async () => [{ isEnabled: true, service: "dinner", startTime: "20:00", endTime: "21:00", intervalMin: 15 }] },
    bookingCutoffRule: { findFirst: async () => null }
  };
  const service = new OnlineBookingsService(prisma, { findAvailableRoomForRestaurant: async () => ({ roomId: "room" }), createReservationForRestaurant: async () => { created = true; } }, {});
  const calendar = await service.calendar("restaurant", { branch: "branch", month, partySize: 2 }, "calendar-whatsapp");
  assert.deepEqual(calendar.whatsappOnlyDates, [date]);
  assert.ok(!calendar.availableDates.includes(date));
  assert.deepEqual((await service.availability("restaurant", { branch: "branch", date, partySize: 2, preferredFeatures: [] }, "availability-whatsapp")).slots, []);
  await assert.rejects(service.createPublicReservation("restaurant", { branch: "branch", date, partySize: 2, time: "20:00", fullName: "Test Guest", phone: "1234567", preferredFeatures: [] }, "create-whatsapp"), { status: 409 });
  assert.equal(created, false);

  const reservations = new ReservationsService({ bookingException: { findUnique: async () => ({ type: "whatsapp_only" }) } }, {}, {});
  await reservations.validateBookingException("restaurant", "branch", new Date(`${date}T00:00:00Z`), "20:00");
});
