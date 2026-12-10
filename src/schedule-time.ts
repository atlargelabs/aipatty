import { int, lit, obj, oneOf, opt, str, union, type Static } from "@earendil-works/pi-schema";
import { HttpError } from "./http.ts";
import { scheduleHorizonMs, type Schedule } from "./web/shared.ts";

// Node 26 supplies Temporal; the project's TS lib does not yet declare it. Keep only the calendar
// operations used here typed, rather than adding a polyfill or an ambient global.
type Zoned = { epochMilliseconds: number; offset: string; toPlainDate(): Day; toPlainDateTime(): Wall };
type Wall = {
  equals(other: Wall): boolean;
  toZonedDateTime(zone: string, options: { disambiguation: "earlier" }): Zoned;
  toString(options: { smallestUnit: "millisecond" }): string;
};
type Day = { dayOfWeek: number; add(duration: { days: number }): Day; toString(): string };
const temporal = (globalThis as typeof globalThis & { Temporal: {
  Instant: { fromEpochMilliseconds(at: number): { toZonedDateTimeISO(zone: string): Zoned } };
  PlainDate: { from(date: string): Day };
  PlainDateTime: { from(time: string): Wall };
} }).Temporal;

const minuteMs = 60_000;
const weekdays = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;
const zoneInput = str({ maxLength: 100, description: "IANA time zone with an Area/Location name, e.g. America/New_York, or UTC" });
export const scheduleTimeSchema = union([
  obj({ kind: lit("absolute"), at: str({ description: "Exact ISO date/time with Z or explicit UTC offset, e.g. 2027-01-05T09:00:00-05:00" }), zone: opt(zoneInput) }),
  obj({ kind: lit("relative"), minutes: int({ minimum: 1, maximum: scheduleHorizonMs / minuteMs,
    description: "Whole minutes from the server clock when proposed; confirmation never resets this clock" }), zone: opt(zoneInput) }),
  obj({ kind: lit("recurring"), pattern: oneOf(["daily", "weekdays", "weekly"]), weekday: opt(oneOf(weekdays, { description: "Required only for weekly" })),
    time: str({ description: "Local wall clock HH:mm, 24-hour time" }), zone: zoneInput,
    startDate: opt(str({ description: "Optional first eligible local date YYYY-MM-DD" })) }),
]);
export type ScheduleTime = Static<typeof scheduleTimeSchema>;
type Recurrence = NonNullable<Schedule["recurrence"]>;
export type ResolvedTime = { dueAt: number; displayTime: string; firstRun: string; recurrence?: Recurrence };

function zoneName(value: unknown): string {
  // Intl validates the name and normalizes case, using the same zone database as Temporal.
  if (typeof value === "string" && (value.toUpperCase() === "UTC" || /^[A-Za-z][\w+-]*(?:\/[\w+-]+)+$/.test(value))) {
    try { return new Intl.DateTimeFormat("en", { timeZone: value }).resolvedOptions().timeZone!; }
    catch { /* unknown zone */ }
  }
  throw new HttpError(400, "Use a valid IANA time zone like America/New_York, or UTC");
}

/** Strict calendar date and wall time, then an explicit offset. Never let Date normalize a nonexistent date. */
function absolute(value: string) {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (match) {
    const [, minutes, seconds = "00", fraction = "", offset] = match;
    const wall = `${minutes}:${seconds}.${fraction.padEnd(3, "0")}`;
    const date = new Date(`${wall}Z`);
    // RFC 3339 -00:00 means "unknown offset", not UTC.
    if (Number.isFinite(+date) && date.toISOString() === `${wall}Z` && (offset === "Z"
      || (offset !== "-00:00" && /^[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00)$/.test(offset)))) {
      return { at: Date.parse(wall + offset), wall, offset: offset === "Z" ? "+00:00" : offset };
    }
  }
  throw new HttpError(400, "Use a real date and time with Z (UTC) or an explicit offset like -05:00");
}

function inZone(at: number, zone: string) {
  return temporal.Instant.fromEpochMilliseconds(at).toZonedDateTimeISO(zone);
}

function display(wall: string, offset: string, zone?: string) {
  return `${wall.replace("T", " ").replace(/\.000$/, "")} ${offset === "+00:00" ? "UTC" : `UTC${offset}`}${zone && zone !== "UTC" ? ` (${zone})` : ""}`;
}

export function displayInstant(at: number, zone: string) {
  const local = inZone(at, zone);
  return display(local.toPlainDateTime().toString({ smallestUnit: "millisecond" }), local.offset, zone);
}

export function displayPattern(rule: Recurrence) {
  const cadence = rule.pattern === "daily" ? "Daily" : rule.pattern === "weekdays" ? "Weekdays (Mon–Fri)" : `Every ${weekdays[rule.weekday! - 1]}`;
  return `${cadence} at ${rule.time} (${rule.zone})${rule.startDate ? `, starting ${rule.startDate}` : ""}`;
}

/** Find the first local slot strictly after the given instant. Never iterate through a downtime backlog. */
export function nextOccurrence(rule: Recurrence, after: number): number {
  let date = inZone(after, rule.zone).toPlainDate();
  if (rule.startDate && date.toString() < rule.startDate) date = temporal.PlainDate.from(rule.startDate);
  // A weekly cadence may need an extra week if its day or clock time did not exist in this zone.
  for (let day = 0; day < 21; day++, date = date.add({ days: 1 })) {
    if (rule.pattern === "weekdays" && date.dayOfWeek > 5 || rule.pattern === "weekly" && date.dayOfWeek !== rule.weekday) continue;
    const local = temporal.PlainDateTime.from(`${date}T${rule.time}`);
    const candidate = local.toZonedDateTime(rule.zone, { disambiguation: "earlier" });
    // A gap shifts the local clock with either disambiguation. A repeat keeps it: take only the earlier slot.
    if (candidate.epochMilliseconds > after && local.equals(candidate.toPlainDateTime())) return candidate.epochMilliseconds;
  }
  throw new Error("No matching recurring slot found within three weeks of the start date");
}

export function resolveScheduleTime(time: ScheduleTime, now: number): ResolvedTime {
  let dueAt: number;
  let firstRun: string;
  let recurrence: Recurrence | undefined;
  if (time.kind === "recurring") {
    const zone = zoneName(time.zone);
    const { pattern, startDate } = time;
    const weekday = time.weekday && weekdays.indexOf(time.weekday) + 1;
    if ((pattern === "weekly" ? !weekday : weekday !== undefined) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time.time)) {
      throw new HttpError(400, "Use HH:mm, and name exactly one weekday for a weekly schedule only");
    }
    if (startDate !== undefined) {
      try {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || temporal.PlainDate.from(startDate).toString() !== startDate) throw new Error();
      } catch { throw new HttpError(400, "Use a real local start date (YYYY-MM-DD)"); }
    }
    recurrence = { pattern, zone, time: time.time, ...(weekday === undefined ? {} : { weekday }), ...(startDate === undefined ? {} : { startDate }) };
    dueAt = nextOccurrence(recurrence, now);
    firstRun = displayInstant(dueAt, zone);
  } else if (time.kind === "relative") {
    if (!Number.isSafeInteger(time.minutes) || time.minutes < 1 || time.minutes > scheduleHorizonMs / minuteMs) {
      throw new HttpError(400, "Use whole positive minutes within 366 days");
    }
    dueAt = now + time.minutes * minuteMs;
    firstRun = displayInstant(dueAt, time.zone === undefined ? "UTC" : zoneName(time.zone));
  } else {
    const parsed = absolute(time.at);
    dueAt = parsed.at;
    const zone = time.zone === undefined ? undefined : zoneName(time.zone);
    if (zone && inZone(dueAt, zone).offset !== parsed.offset) throw new HttpError(400, "The offset and named time zone disagree at that local time. Clarify the intended instant.");
    firstRun = display(parsed.wall, parsed.offset, zone);
  }
  if (dueAt <= now || dueAt > now + scheduleHorizonMs) throw new HttpError(400, "Choose a first run in the future within 366 days");
  return { dueAt, firstRun, displayTime: recurrence ? displayPattern(recurrence) : firstRun, ...(recurrence ? { recurrence } : {}) };
}
