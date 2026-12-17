export const MINUTES_PER_DAY = 24 * 60;
export const BOOKING_INTERVAL_MINUTES = 15;

type ServiceWindow = { startTime: string; endTime: string; lastArrivalTime?: string | null };

export function timeToMinutes(value: string) {
  const [hours, minutes] = value.split(":").map(Number);
  return hours * 60 + minutes;
}

export function bookingServiceForTime(time: string) {
  return timeToMinutes(time) < 17 * 60 ? "lunch" : "dinner";
}

export function closedBookingService(exceptionType?: string) {
  if (exceptionType === "closed_lunch") return "lunch";
  if (exceptionType === "closed_dinner") return "dinner";
  return undefined;
}

export function specialServiceEndMinutes(startTime: string, endTime: string) {
  const end = timeToMinutes(endTime);
  return end < timeToMinutes(startTime) ? end + MINUTES_PER_DAY : end;
}

export function specialServiceTimeMinutes(service: ServiceWindow, time: string) {
  return timeToMinutes(time) + (service.endTime < service.startTime && time < service.startTime ? MINUTES_PER_DAY : 0);
}

export function reservationStartMinutes(time: string, arrivesNextDay?: boolean) {
  return timeToMinutes(time) + (arrivesNextDay ? MINUTES_PER_DAY : 0);
}

export function shiftServiceDate(date: Date, days: number) {
  return new Date(date.getTime() + days * MINUTES_PER_DAY * 60_000);
}

export function isWithinSpecialService(service: ServiceWindow, time: string) {
  const start = timeToMinutes(service.startTime);
  const includesNextDay = service.lastArrivalTime && service.lastArrivalTime < service.startTime;
  const minute = includesNextDay ? specialServiceTimeMinutes(service, time) : timeToMinutes(time);
  return minute >= start && minute < specialServiceEndMinutes(service.startTime, service.endTime);
}

export function isSpecialServiceArrival(service: ServiceWindow, time: string) {
  if (!service.lastArrivalTime) return time === service.startTime;
  const start = timeToMinutes(service.startTime);
  const minute = specialServiceTimeMinutes(service, time);
  return minute >= start && minute < specialServiceEndMinutes(service.startTime, service.endTime) &&
    minute <= specialServiceTimeMinutes(service, service.lastArrivalTime) &&
    (minute - start) % BOOKING_INTERVAL_MINUTES === 0;
}

export function specialServiceDurationAt(service: ServiceWindow & { durationMinutes?: number }, time: string) {
  return service.lastArrivalTime
    ? specialServiceEndMinutes(service.startTime, service.endTime) - specialServiceTimeMinutes(service, time)
    : service.durationMinutes;
}
