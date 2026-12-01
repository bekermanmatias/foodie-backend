const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { readFile, rmdir, unlink } = require("node:fs/promises");
const { dirname, join } = require("node:path");
const { OnlineBookingsController, PublicOnlineBookingsController } = require("../dist/modules/online-bookings/online-bookings.controller.js");
const { OnlineBookingsService } = require("../dist/modules/online-bookings/online-bookings.service.js");

function owner(restaurantId) {
  return { sub: "owner", scope: "restaurant", role: "restaurant_owner", restaurantId };
}

const settings = {
  isEnabled: true, accentColor: "#FF5A00", publicTheme: "nocturno", minAdvanceMinutes: 0,
  maxAdvanceDays: 60, minPartySize: 1, maxPartySize: 15, bookingWindows: [], exceptions: [],
};

function bookingControllers() {
  const configs = new Map();
  const empty = async () => [];
  const noop = async () => {};
  const restaurant = id => ({ id, slug: id, name: "Nombre del restaurante", isActive: true, branches: [] });
  const prisma = {
    restaurant: {
      findUniqueOrThrow: async ({ where }) => restaurant(where.id),
      findUnique: async ({ where }) => ({ ...restaurant(where.slug), onlineBooking: configs.get(where.slug) }),
    },
    branch: { findMany: empty },
    table: { findMany: empty },
    onlineBookingSettings: {
      findUnique: async ({ where }) => configs.get(where.restaurantId),
      upsert: async ({ where, create, update }) => {
        const id = where.restaurantId;
        configs.set(id, configs.has(id) ? { ...configs.get(id), ...update } : create);
      },
    },
    bookingWindow: { findMany: empty, deleteMany: noop },
    onlineBookingSchedule: { findMany: empty, deleteMany: noop },
    bookingException: { findMany: empty, deleteMany: noop },
    onlineBookingException: { findMany: empty },
    restaurantCustomization: { upsert: noop },
    auditLog: { create: noop },
    $transaction: fn => fn(prisma),
  };
  const service = new OnlineBookingsService(prisma, {}, {});
  return { admin: new OnlineBookingsController(service), public: new PublicOnlineBookingsController(service) };
}

test("portal branding belongs to the restaurant and omitted settings are preserved", async () => {
  const { admin, public: portal } = bookingControllers();
  const first = owner("first");
  const second = owner("second");
  const path = `/uploads/restaurants/booking-logos/first/${randomUUID()}.png`;
  const defaultAppearance = { size: "medium", background: "transparent", contrast: "original" };
  const logoAppearance = { size: "large", background: "light", contrast: "inverted" };
  assert.equal((await admin.get(first)).settings.showPublicName, true);
  await admin.save(second, settings);
  await assert.rejects(admin.save(second, { ...settings, publicLogoPath: path }), { status: 400 });
  assert.throws(() => admin.save(first, { ...settings, publicLogoContrast: "custom" }));

  const saved = await admin.save(first, {
    ...settings,
    publicLogoPath: path,
    publicLogoSize: logoAppearance.size,
    publicLogoBackground: logoAppearance.background,
    publicLogoContrast: logoAppearance.contrast,
    publicDisplayName: "  Salón del Campo  ",
    showPublicName: true,
  });
  assert.equal(saved.settings.publicDisplayName, "Salón del Campo");
  assert.deepEqual((await portal.profile("first")).portalBranding, { logoPath: path, displayName: "Salón del Campo", logoAppearance });
  assert.deepEqual((await portal.profile("second")).portalBranding, { logoPath: null, displayName: "Nombre del restaurante", logoAppearance: defaultAppearance });

  await admin.save(first, { ...settings, showPublicName: false });
  assert.deepEqual((await portal.profile("first")).portalBranding, { logoPath: path, displayName: null, logoAppearance });
  await admin.save(first, settings);
  assert.equal((await admin.get(first)).settings.publicDisplayName, "Salón del Campo");
  assert.deepEqual((await portal.profile("first")).portalBranding, { logoPath: path, displayName: null, logoAppearance });

  await admin.save(first, { ...settings, publicTheme: "classic" });
  assert.equal((await portal.profile("first")).portalBranding, undefined);
  await admin.save(first, { ...settings, publicLogoPath: null, publicDisplayName: "", showPublicName: true });
  assert.deepEqual((await portal.profile("first")).portalBranding, { logoPath: null, displayName: "Nombre del restaurante", logoAppearance });
});

test("only the owner can upload an image and the image contents must match its type", async () => {
  const { admin } = bookingControllers();
  const user = owner(randomUUID());
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j4ZkAAAAASUVORK5CYII=", "base64");
  const file = { buffer: image, size: image.length, mimetype: "image/png" };
  await assert.rejects(admin.uploadLogo({ ...user, role: "host" }, file), { status: 403 });
  await assert.rejects(admin.uploadLogo(user, { ...file, mimetype: "image/jpeg" }), { status: 400 });
  await assert.rejects(admin.uploadLogo(user, { ...file, buffer: Buffer.alloc(2 * 1024 * 1024 + 1) }), { status: 400 });

  const { path } = await admin.uploadLogo(user, file);
  const absolute = join(process.cwd(), path.slice(1));
  try {
    assert(path.startsWith(`/uploads/restaurants/booking-logos/${user.restaurantId}/`));
    assert(path.endsWith(".png"));
    assert.deepEqual(await readFile(absolute), image);
  } finally {
    await unlink(absolute);
    await rmdir(dirname(absolute));
  }
});
