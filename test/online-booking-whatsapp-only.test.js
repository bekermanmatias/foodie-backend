const { test } = require("node:test");
const assert = require("node:assert/strict");
const { OnlineBookingsService } = require("../dist/modules/online-bookings/online-bookings.service.js");

const user = { sub: "owner", scope: "restaurant", role: "restaurant_owner", restaurantId: "restaurant" };
const exception = { branchId: "branch", serviceDate: "2026-12-31", type: "whatsapp_only", windows: [] };
const config = { isEnabled: true, accentColor: "#FF5A00", minAdvanceMinutes: 0, maxAdvanceDays: 90, minPartySize: 1, maxPartySize: 10, bookingWindows: [], exceptions: [exception] };

test("WhatsApp-only dates require a configured reservation number", async () => {
  const prisma = {
    branch: { findMany: async () => [{ id: "branch" }] },
    onlineBookingSettings: { findUnique: async () => ({ whatsappPhone: null }) }
  };
  const service = new OnlineBookingsService(prisma, {}, {});
  await assert.rejects(service.saveOwnerConfig(user, config), { status: 400 });
});

test("saving a WhatsApp-only date audits the actual exception change", async () => {
  const entries = [];
  const tx = {
    onlineBookingSettings: { upsert: async () => {} },
    restaurantCustomization: { upsert: async () => {} },
    onlineBookingSchedule: { deleteMany: async () => {} },
    bookingWindow: { deleteMany: async () => {} },
    bookingException: { findMany: async () => [], deleteMany: async () => {}, createMany: async ({ data }) => entries.push(data) },
    auditLog: { create: async ({ data }) => logs.push(data) }
  };
  const prisma = {
    branch: { findMany: async () => [{ id: "branch" }] },
    onlineBookingSettings: { findUnique: async () => ({ whatsappPhone: "+5491100000000" }) },
    $transaction: async (fn) => fn(tx)
  };
  const logs = [];
  const service = new OnlineBookingsService(prisma, {}, {});
  service.getOwnerConfig = async () => ({ ok: true });
  assert.deepEqual(await service.saveOwnerConfig(user, config), { ok: true });
  assert.equal(entries[0][0].type, "whatsapp_only");
  assert.deepEqual(logs[0].metadata.exceptionChanges, [{ branchId: "branch", serviceDate: "2026-12-31", before: null, after: { type: "whatsapp_only", windows: [] } }]);
});
