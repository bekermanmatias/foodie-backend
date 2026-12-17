const { test } = require("node:test");
const assert = require("node:assert/strict");
const { IntegrationsService } = require("../dist/modules/integrations/integrations.service.js");

test("the bot context keeps the local day's partial closure after midnight UTC", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-18T00:30:00.000Z") });
  const serviceDate = new Date("2026-12-17");
  const bookingExceptions = [
    { serviceDate: new Date("2026-12-16"), type: "closed", windows: [] },
    { serviceDate, type: "closed_dinner", windows: [] }
  ];
  const branch = {
    id: "branch",
    timezone: "America/Argentina/Buenos_Aires",
    bookingExceptions,
    bookingWindows: [],
    openingHours: [],
    rooms: []
  };
  const prisma = {
    restaurant: {
      findUniqueOrThrow: async ({ include }) => {
        const { gte } = include.branches.include.bookingExceptions.where.serviceDate;
        assert.ok(gte <= serviceDate);
        return { branches: [branch], assistantUpdates: [], bookingCutoffs: [], specials: [], faqs: [], giftCardProducts: [] };
      }
    },
    integrationToken: { update: async () => {} }
  };
  const integrations = new IntegrationsService(prisma, {}, {}, {}, {});
  integrations.resolveToken = async () => ({ id: "token", restaurantId: "restaurant" });
  integrations.consumeRateLimit = async () => {};

  const assistant = await integrations.getAssistantContext("key");
  assert.deepEqual(assistant.context.branches[0].exceptions, [{ date: "2026-12-17", type: "closed_dinner", windows: [] }]);
  assert.match(assistant.systemMessage, /closed_lunch cierra las reservas de mediodía y closed_dinner las de noche/);

  const profile = await integrations.getExternalRestaurantProfile("key");
  assert.deepEqual(profile.branches[0].exceptions, [{ serviceDate: "2026-12-17", type: "closed_dinner", windows: [] }]);
});
