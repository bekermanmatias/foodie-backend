export const MINUTES_PER_DAY = 24 * 60;

export function timeToMinutes(value: string) {
  const [hours, minutes] = value.split(":").map(Number);
  return hours * 60 + minutes;
}

export function specialServiceEndMinutes(startTime: string, endTime: string) {
  const end = timeToMinutes(endTime);
  return end < timeToMinutes(startTime) ? end + MINUTES_PER_DAY : end;
}
