const IST_OFFSET_MINUTES = 330;

function istParts(now: Date): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
} {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
  };
}

export function isWithinCallingHours(now: Date): boolean {
  const { hour } = istParts(now);
  return hour >= 9 && hour < 21;
}

export function nextAllowedCallTime(now: Date): Date {
  const current = istParts(now);
  if (current.hour >= 9 && current.hour < 21) return new Date(now);
  let day = Date.UTC(current.year, current.month - 1, current.day);
  if (current.hour >= 21) day += 86_400_000;
  return new Date(day + (9 * 60 - IST_OFFSET_MINUTES) * 60_000);
}

export function callingHourDescription(): string {
  return '09:00 inclusive to 21:00 exclusive Asia/Kolkata';
}
