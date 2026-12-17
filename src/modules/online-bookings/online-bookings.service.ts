import { BadRequestException, ConflictException, FileTypeValidator, ForbiddenException, HttpException, HttpStatus, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, type BookingExceptionType } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RequestUser } from "../../common/auth/request-user";
import { BOOKING_INTERVAL_MINUTES, bookingServiceForTime, closedBookingService, isSpecialServiceArrival, isWithinSpecialService, MINUTES_PER_DAY, shiftServiceDate, specialServiceDurationAt, specialServiceEndMinutes, specialServiceTimeMinutes, timeToMinutes } from "../../common/utils/service-clock";
import { AuditService } from "../audit/audit.service";
import { PrismaService } from "../prisma/prisma.service";
import type { PreferredFeature } from "../reservations/preferred-features";
import { ReservationsService } from "../reservations/reservations.service";
import { mothersDayNotice, publicBookingTimeAllowed } from "./mothers-day";

type Schedule = { isEnabled: boolean; startTime: string; endTime: string; lastArrivalTime?: string | null; intervalMin: number; service?: "lunch" | "dinner"; durationMinutes?: number; turnoverMinutes?: number; label?: string; specialServiceId?: string };
type DateSchedule = { schedules: Schedule[]; closedService?: Schedule["service"] };
type SpecialServiceInput = { id?: string; label: string; startTime: string; endTime: string; lastArrivalTime?: string | null };
type BookingExceptionInput = {
  branchId: string;
  serviceDate: string;
  type: BookingExceptionType;
  windows?: Array<{ service: "lunch" | "dinner"; startTime: string; endTime: string; intervalMin: number }>;
  publicSpecialServicesOnly?: boolean | null;
};
const requests = new Map<string, number[]>();
const ARGENTINA_TIMEZONE = "America/Argentina/Buenos_Aires";
export const PUBLIC_BOOKING_LOGO_MAX_BYTES = 2 * 1024 * 1024;
export type UploadedBookingLogo = { mimetype: string; buffer: Buffer; size: number };
const BOOKING_LOGO_FOLDER = "restaurants/booking-logos";
const bookingLogoExtensions = new Map([["image/jpeg", "jpg"], ["image/png", "png"], ["image/webp", "webp"]]);
const bookingLogoFileName = /^[0-9a-f-]{36}\.(jpg|png|webp)$/;
const bookingLogoPrefix = (restaurantId: string) => `/uploads/${BOOKING_LOGO_FOLDER}/${restaurantId}/`;

function serviceDate(date: string) { return new Date(`${date}T00:00:00.000Z`); }
function arrivalDate(date: string, arrivesNextDay: boolean) {
  return arrivesNextDay ? shiftServiceDate(serviceDate(date), 1).toISOString().slice(0, 10) : date;
}
function weekday(date: string, timezone: string) {
  const day = new Intl.DateTimeFormat("en-US", { timeZone: timezone, weekday: "short" }).format(new Date(`${date}T12:00:00Z`));
  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(day);
}
function minutesToTime(value: number) { return `${String(Math.floor(value / 60)).padStart(2, "0")}:${String(value % 60).padStart(2, "0")}`; }

function publicSpecialServicesOnly(exception: { publicSpecialServicesOnly?: boolean | null; windows?: unknown }) {
  // Older exceptions restrict the portal to special services when their window list is empty.
  return exception.publicSpecialServicesOnly ?? (!Array.isArray(exception.windows) || !exception.windows.length);
}

function exceptionAuditState(exception: { type: BookingExceptionType; windows: Prisma.JsonValue; publicSpecialServicesOnly?: boolean | null }) {
  return {
    type: exception.type,
    windows: exception.windows || [],
    ...(exception.type === "custom_hours" ? { publicSpecialServicesOnly: publicSpecialServicesOnly(exception) } : {})
  };
}

// Weekly/custom windows describe arrival times, offered every 15 minutes and
// including the configured end time. A special arrival window instead ends
// bookings at a shared closing time and has its own last arrival.
export function bookingStartTimes(schedule: Schedule, fallbackDurationMinutes: number): string[] {
  const durationMinutes = schedule.durationMinutes || fallbackDurationMinutes;
  const turnoverMinutes = schedule.turnoverMinutes || 0;
  const fixedSpecialService = schedule.specialServiceId && !schedule.lastArrivalTime;
  const latestStart = fixedSpecialService
    ? Math.min(MINUTES_PER_DAY - 1, specialServiceEndMinutes(schedule.startTime, schedule.endTime) - durationMinutes - turnoverMinutes)
    : schedule.lastArrivalTime ? specialServiceTimeMinutes(schedule, schedule.lastArrivalTime) : timeToMinutes(schedule.endTime);
  const intervalMin = fixedSpecialService ? schedule.intervalMin : BOOKING_INTERVAL_MINUTES;
  const times: string[] = [];
  for (let minute = timeToMinutes(schedule.startTime); intervalMin > 0 && minute <= latestStart; minute += intervalMin) {
    times.push(minutesToTime(minute % MINUTES_PER_DAY));
  }
  return times;
}

function bookingSlots({ schedules, closedService }: DateSchedule, fallbackDurationMinutes: number) {
  const specialServices = schedules.filter((schedule) => schedule.specialServiceId);
  const openSchedules = closedService
    ? schedules.filter((schedule) => (schedule.service ?? bookingServiceForTime(schedule.startTime)) !== closedService)
    : schedules;
  return openSchedules.flatMap((schedule) => bookingStartTimes(schedule, fallbackDurationMinutes)
    .filter((time) => !closedService || schedule.specialServiceId || bookingServiceForTime(time) !== closedService)
    .filter((time) => schedule.specialServiceId || !specialServices.some((item) => isWithinSpecialService(item, time)))
    .map((time) => ({
      time,
      durationMinutes: specialServiceDurationAt(schedule, time) || fallbackDurationMinutes,
      turnoverMinutes: schedule.turnoverMinutes || 0,
      departureTime: schedule.specialServiceId ? schedule.endTime : undefined,
      hasArrivalWindow: Boolean(schedule.lastArrivalTime),
      arrivesNextDay: Boolean(schedule.specialServiceId && time < schedule.startTime),
      cutoffTime: schedule.specialServiceId && time < schedule.startTime ? schedule.startTime : time
    })))
    .sort((a, b) => Number(a.arrivesNextDay) - Number(b.arrivesNextDay) || a.time.localeCompare(b.time));
}

@Injectable()
export class OnlineBookingsService {
  constructor(private readonly prisma: PrismaService, private readonly reservations: ReservationsService, private readonly audit: AuditService) {}

  private assertOwner(user: RequestUser) {
    if (user.scope !== "restaurant" || !user.restaurantId || user.role !== "restaurant_owner") throw new ForbiddenException("Only the restaurant owner can manage online bookings");
    return user.restaurantId;
  }
  private restaurantScope(user: RequestUser) {
    if (user.scope !== "restaurant" || !user.restaurantId) throw new ForbiddenException("Restaurant context required");
    return user.restaurantId;
  }
  async uploadLogo(user: RequestUser, file?: UploadedBookingLogo) {
    const restaurantId = this.assertOwner(user);
    if (!file?.buffer.length || file.buffer.length > PUBLIC_BOOKING_LOGO_MAX_BYTES) {
      throw new BadRequestException("Elegí una imagen de hasta 2 MB.");
    }
    const extension = bookingLogoExtensions.get(file.mimetype);
    if (!extension || !(await new FileTypeValidator({ fileType: file.mimetype }).isValid(file))) {
      throw new BadRequestException("El archivo tiene que ser una imagen PNG, JPG o WebP.");
    }
    const targetDirectory = join(process.cwd(), "uploads", BOOKING_LOGO_FOLDER, restaurantId);
    await mkdir(targetDirectory, { recursive: true });
    const fileName = `${randomUUID()}.${extension}`;
    await writeFile(join(targetDirectory, fileName), file.buffer, { flag: "wx" });
    return { path: `${bookingLogoPrefix(restaurantId)}${fileName}` };
  }
  async listSpecialServices(user: RequestUser, input: { branchId: string; serviceDate?: string }) {
    const restaurantId = this.restaurantScope(user);
    return this.prisma.specialService.findMany({ where: { restaurantId, branchId: input.branchId, ...(input.serviceDate ? { serviceDate: serviceDate(input.serviceDate) } : {}) }, orderBy: [{ serviceDate: "asc" }, { position: "asc" }] });
  }
  async saveSpecialServices(user: RequestUser, input: { branchId: string; serviceDate: string; services: SpecialServiceInput[] }) {
    const restaurantId = this.assertOwner(user);
    const date = serviceDate(input.serviceDate);
    const branch = await this.prisma.branch.findFirst({ where: { id: input.branchId, restaurantId }, select: { id: true } });
    if (!branch) throw new ForbiddenException("Invalid branch");
    const labels = new Set(input.services.map((item) => item.label.trim().toLocaleLowerCase()));
    if (labels.size !== input.services.length || input.services.some((item) => !item.label.trim() || item.endTime === item.startTime)) throw new BadRequestException("Cada servicio necesita un nombre distinto y horarios de entrada y salida diferentes.");
    const ordered = [...input.services].sort((a, b) => timeToMinutes(a.startTime) - timeToMinutes(b.startTime));
    for (let index = 1; index < ordered.length; index++) {
      const previous = ordered[index - 1];
      if (timeToMinutes(ordered[index].startTime) < specialServiceEndMinutes(previous.startTime, previous.endTime)) {
        throw new BadRequestException("Los servicios especiales no pueden superponerse.");
      }
    }
    const existing = await this.prisma.specialService.findMany({
      where: { restaurantId, branchId: input.branchId, serviceDate: date },
      include: { reservations: { select: { serviceTime: true } } }
    });
    const existingById = new Map(existing.map((item) => [item.id, item]));
    const ids = input.services.flatMap((item) => item.id ? [item.id] : []);
    const incomingIds = new Set(ids);
    if (incomingIds.size !== ids.length || ids.some((id) => !existingById.has(id))) {
      throw new BadRequestException("Los servicios a editar deben pertenecer a la sede y fecha seleccionadas.");
    }
    const services = input.services.map((item) => ({
      ...item,
      lastArrivalTime: item.lastArrivalTime === undefined && item.id
        ? existingById.get(item.id)?.lastArrivalTime ?? null
        : item.lastArrivalTime ?? null
    }));
    if (services.some((item) => item.lastArrivalTime && !isSpecialServiceArrival(item, item.lastArrivalTime))) {
      throw new BadRequestException("La última llegada debe quedar antes del cierre y seguir los intervalos de 15 minutos desde la primera llegada.");
    }
    for (const current of existing) {
      if (!current.reservations.length) continue;
      const next = services.find((item) => item.id === current.id);
      if (!next || current.startTime !== next.startTime || current.endTime !== next.endTime) {
        throw new ConflictException("No se puede modificar o eliminar una franja con reservas asociadas.");
      }
      if ((current.lastArrivalTime ?? null) !== next.lastArrivalTime &&
          current.reservations.some((reservation) => !isSpecialServiceArrival(next, reservation.serviceTime))) {
        throw new ConflictException("La franja de llegadas debe incluir todos los horarios que ya tienen reservas.");
      }
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.specialService.deleteMany({ where: { restaurantId, branchId: input.branchId, serviceDate: date, id: { notIn: [...incomingIds] } } });
      for (const [position, item] of services.entries()) {
        const serviceMinutes = specialServiceEndMinutes(item.startTime, item.endTime) - timeToMinutes(item.startTime);
        const data = {
          label: item.label.trim(), startTime: item.startTime, endTime: item.endTime, lastArrivalTime: item.lastArrivalTime,
          intervalMin: item.lastArrivalTime ? BOOKING_INTERVAL_MINUTES : serviceMinutes,
          durationMinutes: serviceMinutes, turnoverMinutes: 0, position
        };
        if (item.id) await tx.specialService.update({ where: { id: item.id }, data });
        else await tx.specialService.create({ data: { restaurantId, branchId: input.branchId, serviceDate: date, ...data } });
      }
    });
    await this.audit.log({ action: "special_services.updated", targetType: "branch", targetId: input.branchId, restaurantId, restaurantUserId: user.sub, metadata: { serviceDate: input.serviceDate, count: input.services.length } });
    return this.listSpecialServices(user, input);
  }
  private limit(key: string) {
    const now = Date.now(); const active = (requests.get(key) || []).filter((at) => at > now - 60_000);
    if (active.length >= 30) throw new HttpException("Too many requests. Please try again shortly.", HttpStatus.TOO_MANY_REQUESTS);
    active.push(now); requests.set(key, active);
  }
  private async restaurantBySlug(slug: string) {
    const restaurant = await this.prisma.restaurant.findUnique({ where: { slug }, include: { customization: true, onlineBooking: true, branches: { orderBy: { createdAt: "asc" } } } });
    if (!restaurant || !restaurant.isActive) throw new NotFoundException("Restaurant not found");
    if (!restaurant.onlineBooking?.isEnabled) throw new ConflictException("Online bookings are currently unavailable");
    return restaurant;
  }
  private async schedulesFor(restaurantId: string, branchId: string, date: string, timezone: string): Promise<DateSchedule> {
    const specialServices = await this.prisma.specialService.findMany({ where: { restaurantId, branchId, serviceDate: serviceDate(date) }, orderBy: { position: "asc" } });
    const exception = await this.prisma.bookingException.findFirst({ where: { restaurantId, branchId, serviceDate: serviceDate(date) } });
    const closedService = closedBookingService(exception?.type);
    const custom = exception?.type === "custom_hours" ? exception : null;
    if (exception && !custom && !closedService) return { schedules: [] };
    const customWindows = Array.isArray(custom?.windows) ? custom.windows : [];
    let regular: Schedule[];
    if (custom && publicSpecialServicesOnly(custom)) {
      regular = [];
    } else if (customWindows.length) {
      regular = customWindows.filter((item): item is { startTime: string; endTime: string; intervalMin?: number; service?: "lunch" | "dinner" } => Boolean(item && typeof item === "object" && "startTime" in item && "endTime" in item)).map((item) => ({ isEnabled: true, startTime: item.startTime, endTime: item.endTime, intervalMin: item.intervalMin || 15, service: item.service }));
    } else {
      const windows = await this.prisma.bookingWindow.findMany({ where: { restaurantId, branchId, weekday: weekday(date, timezone) }, orderBy: [{ service: "asc" }, { startTime: "asc" }] });
      if (windows.length) regular = windows.filter((window) => window.isEnabled);
      else {
        const legacy = exception ? null : await this.prisma.onlineBookingException.findFirst({ where: { restaurantId, branchId, serviceDate: serviceDate(date) } });
        if (legacy) regular = legacy.isClosed || !legacy.startTime || !legacy.endTime || !legacy.intervalMin ? [] : [{ isEnabled: true, startTime: legacy.startTime, endTime: legacy.endTime, intervalMin: legacy.intervalMin }];
        else {
          const legacySchedule = await this.prisma.onlineBookingSchedule.findFirst({ where: { restaurantId, branchId, weekday: weekday(date, timezone), isEnabled: true } });
          regular = legacySchedule ? [legacySchedule] : [];
        }
      }
    }
    if (!specialServices.length) return { schedules: regular, closedService };
    const specialTurns = new Set(specialServices.map((item) => bookingServiceForTime(item.startTime)));
    const schedules = [
      ...specialServices.map((item) => ({ isEnabled: true, startTime: item.startTime, endTime: item.endTime, lastArrivalTime: item.lastArrivalTime, intervalMin: item.intervalMin, durationMinutes: item.durationMinutes, turnoverMinutes: item.turnoverMinutes, label: item.label, specialServiceId: item.id })),
      ...regular.filter((item) => !specialTurns.has(item.service ?? bookingServiceForTime(item.startTime)))
    ].sort((a, b) => timeToMinutes(a.startTime) - timeToMinutes(b.startTime));
    return { schedules, closedService };
  }
  private async resolveBranch(restaurantId: string, publicSlug: string) {
    const branch = await this.prisma.branch.findFirst({ where: { restaurantId, publicSlug } });
    if (!branch) throw new NotFoundException("Branch not found");
    return branch;
  }
  private validateWindow(date: string, settings: { minAdvanceMinutes: number; maxAdvanceDays: number; maximumAdvanceValue?: number; maximumAdvanceUnit?: "days" | "weeks" | "months" }, timezone: string) {
    const now = new Date();
    const max = new Date(now);
    const amount = settings.maximumAdvanceValue || settings.maxAdvanceDays;
    if (settings.maximumAdvanceUnit === "months") max.setMonth(max.getMonth() + amount); else max.setDate(max.getDate() + amount * (settings.maximumAdvanceUnit === "weeks" ? 7 : 1));
    const selected = new Date(`${date}T12:00:00Z`);
    if (selected > max || Number.isNaN(selected.getTime())) throw new BadRequestException("Selected date is outside the booking window");
    const localToday = new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(now);
    const yesterday = shiftServiceDate(serviceDate(localToday), -1).toISOString().slice(0, 10);
    if (date < yesterday) throw new BadRequestException("Selected date is no longer available");
    return localToday;
  }
  private async minimumAdvance(restaurantId: string, date: string, time: string, timezone: string, fallback: number) {
    const service = timeToMinutes(time) < 17 * 60 ? "lunch" : "dinner";
    const rule = await this.prisma.bookingCutoffRule.findFirst({ where: { restaurantId, service, weekdays: { has: weekday(date, timezone) } } });
    if (!rule) return fallback;
    const localToday = new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(new Date());
    return rule.sameDayOnly && date !== localToday ? fallback : rule.minimumAdvanceMinutes;
  }
  private async slotMeetsAdvance(restaurantId: string, date: string, slot: { time: string; cutoffTime: string; arrivesNextDay: boolean }, fallback: number) {
    const timezone = ARGENTINA_TIMEZONE;
    const minAdvanceMinutes = await this.minimumAdvance(restaurantId, date, slot.cutoffTime, timezone, fallback);
    const now = new Date();
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
    const get = (type: string) => parts.find((part) => part.type === type)?.value || "00";
    const today = `${get("year")}-${get("month")}-${get("day")}`;
    const day = arrivalDate(date, slot.arrivesNextDay);
    if (day < today) return false;
    if (!slot.arrivesNextDay && day > today) return true;
    const minutesFromToday = (serviceDate(day).getTime() - serviceDate(today).getTime()) / 60_000;
    return minutesFromToday + timeToMinutes(slot.time) >= timeToMinutes(`${get("hour")}:${get("minute")}`) + minAdvanceMinutes;
  }

  async getOwnerConfig(user: RequestUser) {
    const restaurantId = this.assertOwner(user);
    const [restaurant, settings, bookingWindows, legacySchedules, exceptions, legacyExceptions] = await Promise.all([
      this.prisma.restaurant.findUniqueOrThrow({ where: { id: restaurantId }, select: { name: true, slug: true, profileImageUrl: true, branches: { select: { id: true, name: true, publicSlug: true, timezone: true, onlineBookingDurationMinutes: true }, orderBy: { createdAt: "asc" } } } }),
      this.prisma.onlineBookingSettings.findUnique({ where: { restaurantId } }),
      this.prisma.bookingWindow.findMany({ where: { restaurantId }, orderBy: [{ branchId: "asc" }, { weekday: "asc" }, { service: "asc" }] }),
      this.prisma.onlineBookingSchedule.findMany({ where: { restaurantId }, orderBy: [{ branchId: "asc" }, { weekday: "asc" }] }),
      this.prisma.bookingException.findMany({ where: { restaurantId }, orderBy: { serviceDate: "asc" } }),
      this.prisma.onlineBookingException.findMany({ where: { restaurantId }, orderBy: { serviceDate: "asc" } })
    ]);
    const windows = bookingWindows.length ? bookingWindows : legacySchedules.map((schedule) => ({ ...schedule, service: timeToMinutes(schedule.startTime) < 17 * 60 ? "lunch" as const : "dinner" as const }));
    const normalizedExceptions = exceptions.length ? exceptions : legacyExceptions.map((item) => ({ branchId: item.branchId, serviceDate: item.serviceDate, type: item.isClosed ? "closed" as const : "custom_hours" as const, windows: item.isClosed || !item.startTime || !item.endTime ? [] : [{ service: item.startTime < "17:00" ? "lunch" as const : "dinner" as const, startTime: item.startTime, endTime: item.endTime, intervalMin: item.intervalMin || 15 }] }));
    return { restaurant, settings: settings || { isEnabled: false, coverImageUrl: null, whatsappPhone: null, accentColor: "#FF5A00", publicTheme: "classic", publicLogoPath: null, publicLogoSize: "medium", publicLogoBackground: "transparent", publicLogoContrast: "original", publicDisplayName: null, showPublicName: true, minAdvanceMinutes: 60, maxAdvanceDays: 60, minPartySize: 1, maxPartySize: 15, largePartyThreshold: null, agencyPartyThreshold: null, remindersEnabled: false, reminderPartySizeFrom: null, reminderHoursBefore: null }, bookingWindows: windows, exceptions: normalizedExceptions.map((item) => ({ ...item, serviceDate: item.serviceDate.toISOString().slice(0, 10) })) };
  }

  async saveOwnerConfig(user: RequestUser, input: { isEnabled: boolean; coverImageUrl?: string | null; whatsappPhone?: string | null; accentColor: string; publicTheme?: "classic" | "campo" | "bistro" | "nocturno"; publicLogoPath?: string | null; publicLogoSize?: "small" | "medium" | "large"; publicLogoBackground?: "transparent" | "light" | "dark"; publicLogoContrast?: "original" | "inverted"; publicDisplayName?: string | null; showPublicName?: boolean; minAdvanceMinutes: number; maxAdvanceDays: number; minPartySize: number; maxPartySize: number; largePartyThreshold?: number | null; agencyPartyThreshold?: number | null; remindersEnabled?: boolean; reminderPartySizeFrom?: number | null; reminderHoursBefore?: number | null; branchDurations?: Array<{ branchId: string; durationMinutes: number }>; bookingWindows: Array<{ branchId: string; weekday: number; service: "lunch" | "dinner"; isEnabled: boolean; startTime: string; endTime: string; intervalMin: number }>; exceptions: BookingExceptionInput[] }) {
    const restaurantId = this.assertOwner(user);
    if (input.publicLogoPath) {
      const prefix = bookingLogoPrefix(restaurantId);
      if (!input.publicLogoPath.startsWith(prefix) || !bookingLogoFileName.test(input.publicLogoPath.slice(prefix.length))) {
        throw new BadRequestException("El logo debe pertenecer a este restaurante.");
      }
    }
    const branchIds = new Set((await this.prisma.branch.findMany({ where: { restaurantId }, select: { id: true } })).map((item) => item.id));
    if ([...input.bookingWindows, ...input.exceptions, ...(input.branchDurations || [])].some((item) => !branchIds.has(item.branchId))) throw new ForbiddenException("Invalid branch");
    if (input.bookingWindows.some((item) => timeToMinutes(item.endTime) <= timeToMinutes(item.startTime))) throw new BadRequestException("End time must be after start time");
    if (input.exceptions.some((item) => item.type === "custom_hours" && item.windows?.some((window) => timeToMinutes(window.endTime) <= timeToMinutes(window.startTime)))) throw new BadRequestException("Invalid date exception");
    if (new Set(input.exceptions.map((item) => `${item.branchId}:${item.serviceDate}`)).size !== input.exceptions.length) throw new BadRequestException("Only one exception is allowed per branch and date");
    const currentSettings = await this.prisma.onlineBookingSettings.findUnique({ where: { restaurantId }, select: { whatsappPhone: true } });
    const bookingWhatsappPhone = input.whatsappPhone === undefined ? currentSettings?.whatsappPhone : input.whatsappPhone;
    if (input.exceptions.some((item) => item.type === "whatsapp_only") && !bookingWhatsappPhone?.replace(/\D/g, "")) throw new BadRequestException("Configurá el WhatsApp de reservas antes de activar Solo WhatsApp.");
    await this.prisma.$transaction(async (tx) => {
      const datesRequiringServices = input.exceptions.filter((item) => item.type === "custom_hours" && (publicSpecialServicesOnly(item) || !item.windows?.length));
      if (datesRequiringServices.length) {
        const services = await tx.specialService.findMany({
          where: { restaurantId, OR: datesRequiringServices.map((item) => ({ branchId: item.branchId, serviceDate: serviceDate(item.serviceDate) })) },
          select: { branchId: true, serviceDate: true }
        });
        const configured = new Set(services.map((item) => `${item.branchId}:${item.serviceDate.toISOString().slice(0, 10)}`));
        if (datesRequiringServices.some((item) => !configured.has(`${item.branchId}:${item.serviceDate}`))) {
          throw new BadRequestException("Agregá al menos un servicio especial para cada sede y fecha con Horario especial.");
        }
      }
      const oldExceptions = await tx.bookingException.findMany({ where: { restaurantId }, select: { branchId: true, serviceDate: true, type: true, windows: true, publicSpecialServicesOnly: true } });
      const nextExceptions = input.exceptions.map((item) => ({
        restaurantId,
        branchId: item.branchId,
        serviceDate: serviceDate(item.serviceDate),
        type: item.type,
        windows: item.type === "custom_hours" ? item.windows || [] : [],
        publicSpecialServicesOnly: item.type === "custom_hours" ? item.publicSpecialServicesOnly ?? null : null
      }));
      const previous = new Map(oldExceptions.map((item) => [`${item.branchId}:${item.serviceDate.toISOString().slice(0, 10)}`, exceptionAuditState(item)]));
      const next = new Map(nextExceptions.map((item) => [`${item.branchId}:${item.serviceDate.toISOString().slice(0, 10)}`, exceptionAuditState(item)]));
      const changes = [...new Set([...previous.keys(), ...next.keys()])].flatMap((key) => {
        const before = previous.get(key) || null;
        const after = next.get(key) || null;
        return JSON.stringify(before) === JSON.stringify(after) ? [] : [{ branchId: key.split(":")[0], serviceDate: key.split(":")[1], before, after }];
      });
      const branding = {
        ...(input.publicLogoPath === undefined ? {} : { publicLogoPath: input.publicLogoPath || null }),
        ...(input.publicLogoSize === undefined ? {} : { publicLogoSize: input.publicLogoSize }),
        ...(input.publicLogoBackground === undefined ? {} : { publicLogoBackground: input.publicLogoBackground }),
        ...(input.publicLogoContrast === undefined ? {} : { publicLogoContrast: input.publicLogoContrast }),
        ...(input.publicDisplayName === undefined ? {} : { publicDisplayName: input.publicDisplayName?.trim() || null }),
        ...(input.showPublicName === undefined ? {} : { showPublicName: input.showPublicName }),
      };
      const settingsData = { ...branding, isEnabled: input.isEnabled, coverImageUrl: input.coverImageUrl || null, ...(input.whatsappPhone === undefined ? {} : { whatsappPhone: input.whatsappPhone || null }), accentColor: input.accentColor, publicTheme: input.publicTheme || "classic", minAdvanceMinutes: input.minAdvanceMinutes, maxAdvanceDays: input.maxAdvanceDays, minPartySize: input.minPartySize, maxPartySize: input.maxPartySize, largePartyThreshold: input.largePartyThreshold || null, agencyPartyThreshold: input.agencyPartyThreshold || null, remindersEnabled: input.remindersEnabled || false, reminderPartySizeFrom: input.remindersEnabled ? input.reminderPartySizeFrom || null : null, reminderHoursBefore: input.remindersEnabled ? input.reminderHoursBefore || null : null };
      await tx.onlineBookingSettings.upsert({ where: { restaurantId }, create: { restaurantId, ...settingsData }, update: settingsData });
      await tx.restaurantCustomization.upsert({ where: { restaurantId }, create: { restaurantId }, update: { configVersion: { increment: 1 } } });
      await Promise.all((input.branchDurations || []).map((item) => tx.branch.update({ where: { id: item.branchId }, data: { onlineBookingDurationMinutes: item.durationMinutes } })));
      await tx.onlineBookingSchedule.deleteMany({ where: { restaurantId } });
      await tx.bookingWindow.deleteMany({ where: { restaurantId } });
      if (input.bookingWindows.length) await tx.bookingWindow.createMany({ data: input.bookingWindows.map((item) => ({ ...item, restaurantId })) });
      await tx.bookingException.deleteMany({ where: { restaurantId } });
      if (nextExceptions.length) await tx.bookingException.createMany({ data: nextExceptions });
      await tx.auditLog.create({ data: { action: "online_booking.updated", targetType: "restaurant", targetId: restaurantId, restaurantId, restaurantUserId: user.sub, metadata: { exceptionChanges: changes } as Prisma.InputJsonValue } });
    });
    return this.getOwnerConfig(user);
  }

  async getPublicProfile(slug: string) {
    const restaurant = await this.restaurantBySlug(slug);
    const tables = await this.prisma.table.findMany({ where: { restaurantId: restaurant.id, isActive: true, isReservable: true }, select: { metadata: true } });
    const supportedFeatures = (["nearWindow", "nearColumn", "nearWall", "nearCorridor", "hasWindowView"] as PreferredFeature[]).filter((feature) => tables.some((table) => {
      const metadata = table.metadata as { derivedFeatures?: Record<string, boolean>; manualFeatures?: { hasTvView?: boolean } } | null;
      return feature === "hasWindowView" ? metadata?.manualFeatures?.hasTvView === true : metadata?.derivedFeatures?.[feature] === true;
    }));
    const settings = restaurant.onlineBooking;
    const customization = restaurant.customization;
    const specialLunchNotice = mothersDayNotice(restaurant);
    const portalBranding = settings?.publicTheme === "nocturno" ? {
      logoPath: settings.publicLogoPath || null,
      displayName: settings.showPublicName === false ? null : settings.publicDisplayName || restaurant.name,
      logoAppearance: {
        size: settings.publicLogoSize ?? "medium",
        background: settings.publicLogoBackground ?? "transparent",
        contrast: settings.publicLogoContrast ?? "original",
      },
    } : undefined;
    return { specialLunchNotice, portalBranding, name: restaurant.name, slug: restaurant.slug, logoUrl: restaurant.profileImageUrl, coverImageUrl: settings?.coverImageUrl || null, whatsappPhone: customization?.humanSupportWhatsapp || settings?.whatsappPhone || null, bookingWhatsappPhone: settings?.whatsappPhone || null, accentColor: settings?.accentColor || "#FF5A00", publicTheme: settings?.publicTheme || "classic", minPartySize: settings?.minPartySize || 1, maxPartySize: settings?.maxPartySize || 15, largePartyThreshold: settings?.largePartyThreshold || null, commentsEnabled: settings?.commentsEnabled ?? true, publicInfo: { address: settings?.showAddress ? customization?.address || null : null, phone: settings?.showPhone ? customization?.phone || null : null, menuUrl: settings?.showMenu ? customization?.menuUrl || null : null, instagramUrl: settings?.showInstagram ? customization?.instagramUrl || null : null, mapsUrl: settings?.showGoogleMaps ? customization?.mapsUrl || null : null }, supportedFeatures, branches: restaurant.branches.filter((branch) => branch.isEnabled && branch.publicBookingEnabled).map((branch) => ({ slug: branch.publicSlug, name: branch.publicName || branch.name })) };
  }

  async availability(slug: string, input: { branch: string; date: string; partySize: number; preferredFeatures: PreferredFeature[] }, ip: string, skipLimit = false) {
    if (!skipLimit) this.limit(`${ip}:${slug}:availability`);
    const restaurant = await this.restaurantBySlug(slug); const settings = restaurant.onlineBooking!;
    const branch = await this.resolveBranch(restaurant.id, input.branch);
    if (!branch.isEnabled || !branch.publicBookingEnabled) throw new NotFoundException("Branch not found");
    if (input.partySize < settings.minPartySize || input.partySize > settings.maxPartySize) throw new BadRequestException("Party size is outside the allowed range");
    this.validateWindow(input.date, settings, ARGENTINA_TIMEZONE);
    const schedules = await this.schedulesFor(restaurant.id, branch.id, input.date, ARGENTINA_TIMEZONE);
    const slots: Array<{ time: string; available: boolean; departureTime?: string; arrivesNextDay?: boolean; hasArrivalWindow?: boolean }> = [];
    for (const slot of bookingSlots(schedules, branch.onlineBookingDurationMinutes)) {
      const { time, durationMinutes, turnoverMinutes, departureTime, arrivesNextDay, hasArrivalWindow } = slot;
      if (!publicBookingTimeAllowed(restaurant, input.date, time)) continue;
      if (!await this.slotMeetsAdvance(restaurant.id, input.date, slot, settings.minAdvanceMinutes)) continue;
      const available = await this.reservations.findAvailableRoomForRestaurant({ restaurantId: restaurant.id, branchId: branch.id, partySize: input.partySize, serviceDate: input.date, serviceTime: time, preferredFeatures: input.preferredFeatures, durationMinutes, turnoverMinutes });
      if (available) slots.push({
        time, available: true,
        ...(departureTime ? { departureTime } : {}),
        ...(arrivesNextDay ? { arrivesNextDay } : {}),
        ...(hasArrivalWindow ? { hasArrivalWindow } : {})
      });
    }
    return { date: input.date, partySize: input.partySize, slots };
  }

  async validateSlot(slug: string, input: { branch: string; date: string; partySize: number; time: string; preferredFeatures: PreferredFeature[] }, ip: string) {
    const result = await this.availability(slug, input, ip);
    if (!result.slots.some((slot) => slot.time === input.time)) throw new ConflictException({ code: "SLOT_UNAVAILABLE", message: "This time is no longer available" });
    return { available: true };
  }

  async calendar(slug: string, input: { branch: string; month: string; partySize: number; preferredFeatures: PreferredFeature[] }, ip: string) {
    this.limit(`${ip}:${slug}:calendar`);
    const [year, month] = input.month.split("-").map(Number); const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const dates = Array.from({ length: last }, (_, index) => `${input.month}-${String(index + 1).padStart(2, "0")}`);
    const restaurant = await this.restaurantBySlug(slug); const settings = restaurant.onlineBooking!;
    const branch = await this.resolveBranch(restaurant.id, input.branch);
    if (input.partySize < settings.minPartySize || input.partySize > settings.maxPartySize) throw new BadRequestException("Party size is outside the allowed range");
    const availableDates: string[] = [];
    const whatsappOnlyDates: string[] = [];
    const contactDates: string[] = [];
    const notice = mothersDayNotice(restaurant);
    const whatsappOnlyExceptions = await this.prisma.bookingException.findMany({ where: { restaurantId: restaurant.id, branchId: branch.id, type: "whatsapp_only", serviceDate: { gte: serviceDate(`${input.month}-01`), lte: serviceDate(dates[dates.length - 1]) } }, select: { serviceDate: true } });
    const whatsappOnlySet = new Set(whatsappOnlyExceptions.map((item) => item.serviceDate.toISOString().slice(0, 10)));
    for (const date of dates) {
      try {
        const today = this.validateWindow(date, settings, ARGENTINA_TIMEZONE);
        if (branch.isEnabled && branch.publicBookingEnabled && whatsappOnlySet.has(date)) {
          if (date >= today) whatsappOnlyDates.push(date);
          continue;
        }
        if (date >= today && date === notice?.date && branch.isEnabled && branch.publicBookingEnabled) contactDates.push(date);
        const schedules = await this.schedulesFor(restaurant.id, branch.id, date, ARGENTINA_TIMEZONE);
        const bookable = await this.branchHasBookableSlot({ restaurant, restaurantId: restaurant.id, branchId: branch.id, fallbackDurationMinutes: branch.onlineBookingDurationMinutes, date, partySize: input.partySize, schedules, settings });
        if (bookable) availableDates.push(date);
      } catch { /* Closed and out-of-window dates remain unavailable. */ }
    }
    return { month: input.month, availableDates, contactDates, whatsappOnlyDates };
  }

  // A date is only offered when at least one slot can actually seat the party,
  // using the same single-table/combination resolution as the availability endpoint.
  private async branchHasBookableSlot(input: { restaurant: { slug?: string; name?: string }; restaurantId: string; branchId: string; fallbackDurationMinutes: number; date: string; partySize: number; schedules: DateSchedule; settings: { minAdvanceMinutes: number } }) {
    for (const slot of bookingSlots(input.schedules, input.fallbackDurationMinutes)) {
      const { time, durationMinutes, turnoverMinutes } = slot;
      if (!publicBookingTimeAllowed(input.restaurant, input.date, time)) continue;
      if (!await this.slotMeetsAdvance(input.restaurantId, input.date, slot, input.settings.minAdvanceMinutes)) continue;
      const available = await this.reservations.findAvailableRoomForRestaurant({ restaurantId: input.restaurantId, branchId: input.branchId, partySize: input.partySize, serviceDate: input.date, serviceTime: time, durationMinutes, turnoverMinutes });
      if (available) return true;
    }
    return false;
  }

  async createPublicReservation(slug: string, input: { branch: string; date: string; partySize: number; time: string; fullName: string; phone: string; notes?: string; preferredFeatures: PreferredFeature[]; website?: string }, ip: string) {
    this.limit(`${ip}:${slug}:create`);
    if (input.website) throw new BadRequestException("Unable to submit reservation");
    const restaurant = await this.restaurantBySlug(slug); const settings = restaurant.onlineBooking!;
    const branch = await this.resolveBranch(restaurant.id, input.branch);
    if (input.partySize < settings.minPartySize || input.partySize > settings.maxPartySize) throw new BadRequestException("Party size is outside the allowed range");
    this.validateWindow(input.date, settings, ARGENTINA_TIMEZONE);
    const schedules = await this.schedulesFor(restaurant.id, branch.id, input.date, ARGENTINA_TIMEZONE);
    const slot = bookingSlots(schedules, branch.onlineBookingDurationMinutes).find(({ time }) => time === input.time);
    if (!slot || !publicBookingTimeAllowed(restaurant, input.date, input.time)) throw new ConflictException({ code: "SLOT_UNAVAILABLE", message: "This time is no longer available" });
    if (!await this.slotMeetsAdvance(restaurant.id, input.date, slot, settings.minAdvanceMinutes)) throw new ConflictException({ code: "SLOT_UNAVAILABLE", message: "This time is no longer available" });
    const { durationMinutes, turnoverMinutes } = slot;
    const available = await this.reservations.findAvailableRoomForRestaurant({ restaurantId: restaurant.id, branchId: branch.id, partySize: input.partySize, serviceDate: input.date, serviceTime: input.time, preferredFeatures: input.preferredFeatures, durationMinutes, turnoverMinutes });
    if (!available) throw new ConflictException({ code: "SLOT_UNAVAILABLE", message: "This time is no longer available" });
    try {
      const reservation = await this.reservations.createReservationForRestaurant(restaurant.id, { branchId: branch.id, roomId: available.roomId, fullName: input.fullName, phone: input.phone, partySize: input.partySize, serviceDate: input.date, serviceTime: input.time, preferredFeatures: input.preferredFeatures, notes: input.notes, durationMinutes, turnoverMinutes }, { source: "public_web" });
      return { status: reservation.status, deposit: reservation.deposit ? { requiredAmount: reservation.deposit.requiredAmount, dueAt: reservation.deposit.dueAt, instructions: reservation.deposit.ruleSnapshot } : null, code: reservation.code, date: arrivalDate(input.date, slot.arrivesNextDay), time: reservation.serviceTime, partySize: reservation.partySize, branch: branch.name, restaurant: restaurant.name };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw new ConflictException({ code: "SLOT_UNAVAILABLE", message: "This time is no longer available" });
      throw error;
    }
  }
}
