export const MINUTES_PER_DAY = 24 * 60;
export const BOOKING_INTERVAL_MINUTES = 15;

type ServiceWindow = { startTime: string; endTime: string; lastArrivalTime?: string | null };

export function timeToMinutes(value: string) {
  const [hours, minutes] = value.split(":").map(Number);
  return hours * 60 + minutes;
}

export function specialServiceEndMinutes(startTime: string, endTime: string) {
  const end = timeToMinutes(endTime);
  return end < timeToMinutes(startTime) ? end + MINUTES_PER_DAY : end;
}

export function isWithinSpecialService(service: ServiceWindow, time: string) {
  return time >= service.startTime && timeToMinutes(time) < specialServiceEndMinutes(service.startTime, service.endTime);
}

export function isSpecialServiceArrival(service: ServiceWindow, time: string) {
  if (!service.lastArrivalTime) return time === service.startTime;
  return isWithinSpecialService(service, time) && time <= service.lastArrivalTime &&
    (timeToMinutes(time) - timeToMinutes(service.startTime)) % BOOKING_INTERVAL_MINUTES === 0;
}

export function specialServiceDurationAt(service: ServiceWindow & { durationMinutes?: number }, time: string) {
  return service.lastArrivalTime
    ? specialServiceEndMinutes(service.startTime, service.endTime) - timeToMinutes(time)
    : service.durationMinutes;
}
