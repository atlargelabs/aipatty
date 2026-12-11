import { int, lit, obj, oneOf, opt, str, union, type Static } from "@earendil-works/pi-schema";
import { HttpError } from "./http.ts";
import { scheduleHorizonMs, scheduleWeekdays, type Schedule, type ScheduleEditTime } from "./web/shared.ts";

// Node 26 supplies Temporal; the project's TS lib does not yet declare it. Keep only the calendar
// operations used here typed, rather than adding a polyfill or an ambient global.
type Zoned = { epochMilliseconds: number; offset: string; toPlainDate(): Day; toPlainDateTime(): Wall };
type Wall = {
  equals(other: Wall): boolean;
  toZonedDateTime(zone: string, options: { disambiguation: "earlier" | "later" }): Zoned;
  toString(options: { smallestUnit: "millisecond" }): string;
};
type Day = { dayOfWeek: number; add(duration: { days: number }): Day; toString(): string };
const temporal = (globalThis as typeof globalThis & { Temporal: {
  Instant: { fromEpochMilliseconds(at: number): { toZonedDateTimeISO(zone: string): Zoned } };
  PlainDate: { from(date: string): Day };
  PlainDateTime: { from(time: string): Wall };
} }).Temporal;

const minuteMs = 60_000;
const zoneInput = str({ maxLength: 100, description: "IANA time zone with an Area/Location name, e.g. America/New_York, or UTC" });
const recurringTimeSchema = obj({ kind: lit("recurring"), pattern: oneOf(["daily", "weekdays", "weekly"]),
  weekday: opt(oneOf(scheduleWeekdays, { description: "Required only for weekly" })),
  time: str({ maxLength: 5, description: "Local wall clock HH:mm, 24-hour time" }), zone: zoneInput,
  startDate: opt(str({ maxLength: 10, description: "Optional first eligible local date YYYY-MM-DD" })) });
export const scheduleTimeSchema = union([
  obj({ kind: lit("absolute"), at: str({ description: "Exact ISO date/time with Z or explicit UTC offset, e.g. 2027-01-05T09:00:00-05:00" }), zone: opt(zoneInput) }),
  obj({ kind: lit("relative"), minutes: int({ minimum: 1, maximum: scheduleHorizonMs / minuteMs,
    description: "Whole minutes from the server clock when proposed; confirmation never resets this clock" }), zone: opt(zoneInput) }),
  recurringTimeSchema,
]);
export const scheduleEditTimeSchema = union([
  obj({ kind: lit("local"), local: str({ maxLength: 23 }), zone: zoneInput, offset: opt(str({ maxLength: 6 })) }),
  recurringTimeSchema,
]);
export type ScheduleTime = Static<typeof scheduleTimeSchema>;
type Recurrence = NonNullable<Schedule["recurrence"]>;
export type ResolvedTime = { dueAt: number; displayTime: string; firstRun: string; recurrence?: Recurrence; zone?: string };

function zoneName(value: unknown): string {
  // Intl validates the name and normalizes case, using the same zone database as Temporal.
  if (typeof value === "string" && (value.toUpperCase() === "UTC" || /^[A-Za-z][\w+-]*(?:\/[\w+-]+)+$/.test(value))) {
    try { return new Intl.DateTimeFormat("en", { timeZone: value }).resolvedOptions().timeZone!; }
    catch { /* unknown zone */ }
  }
  throw new HttpError(400, "Use a valid IANA time zone like America/New_York, or UTC");
}

function validOffset(offset: string): boolean {
  // RFC 3339 -00:00 means "unknown offset", not UTC.
  return offset === "Z" || (offset !== "-00:00" && /^[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00)$/.test(offset));
}

/** Strict calendar date and wall time, then an explicit offset. Never let Date normalize a nonexistent date. */
function absolute(value: string) {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (match) {
    const [, minutes, seconds = "00", fraction = "", offset] = match;
    const wall = `${minutes}:${seconds}.${fraction.padEnd(3, "0")}`;
    const date = new Date(`${wall}Z`);
    if (Number.isFinite(+date) && date.toISOString() === `${wall}Z` && validOffset(offset)) {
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

export function localValues(at: number, zone: string) {
  const local = inZone(at, zone);
  return { local: local.toPlainDateTime().toString({ smallestUnit: "millisecond" }), zone, offset: local.offset };
}

export function displayInstant(at: number, zone: string) {
  const value = localValues(at, zone);
  return display(value.local, value.offset, zone);
}

export function displayPattern(rule: Recurrence) {
  const cadence = rule.pattern === "daily" ? "Daily" : rule.pattern === "weekdays" ? "Weekdays (Mon–Fri)" : `Every ${scheduleWeekdays[rule.weekday! - 1]}`;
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

function recurringRule(time: Extract<ScheduleTime, { kind: "recurring" }>): Recurrence {
  const zone = zoneName(time.zone);
  const { pattern, startDate } = time;
  const weekday = time.weekday && scheduleWeekdays.indexOf(time.weekday) + 1;
  if ((pattern === "weekly" ? !weekday : weekday !== undefined) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time.time)) {
    throw new HttpError(400, "Use HH:mm, and name exactly one weekday for a weekly schedule only");
  }
  if (startDate !== undefined) {
    try {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || temporal.PlainDate.from(startDate).toString() !== startDate) throw new Error();
    } catch { throw new HttpError(400, "Use a real local start date (YYYY-MM-DD)"); }
  }
  return { pattern, zone, time: time.time, ...(weekday === undefined ? {} : { weekday }), ...(startDate === undefined ? {} : { startDate }) };
}

function validateFuture(dueAt: number, now: number) {
  if (dueAt <= now || dueAt > now + scheduleHorizonMs) throw new HttpError(400, "Choose a first run in the future within 366 days");
}

function seriesTime(recurrence: Recurrence, now: number, after = now): ResolvedTime {
  const dueAt = nextOccurrence(recurrence, after);
  validateFuture(dueAt, now);
  return { dueAt, recurrence, displayTime: displayPattern(recurrence), firstRun: displayInstant(dueAt, recurrence.zone) };
}

export function resolveScheduleTime(time: ScheduleTime, now: number): ResolvedTime {
  if (time.kind === "recurring") return seriesTime(recurringRule(time), now);
  let dueAt: number;
  let firstRun: string;
  const zone = time.zone === undefined ? undefined : zoneName(time.zone);
  if (time.kind === "relative") {
    if (!Number.isSafeInteger(time.minutes) || time.minutes < 1 || time.minutes > scheduleHorizonMs / minuteMs) {
      throw new HttpError(400, "Use whole positive minutes within 366 days");
    }
    dueAt = now + time.minutes * minuteMs;
    firstRun = displayInstant(dueAt, zone ?? "UTC");
  } else {
    const parsed = absolute(time.at);
    dueAt = parsed.at;
    if (zone && inZone(dueAt, zone).offset !== parsed.offset) throw new HttpError(400, "The offset and named time zone disagree at that local time. Clarify the intended instant.");
    firstRun = display(parsed.wall, parsed.offset, zone);
  }
  validateFuture(dueAt, now);
  return { dueAt, firstRun, displayTime: firstRun, ...(zone === undefined ? {} : { zone }) };
}

/** Undefined means the time was not changed, even if this pending slot is now overdue. */
export function resolveEditedTime(time: ScheduleEditTime, current: Pick<Schedule, "dueAt" | "recurrence"> & { zone?: string }, now: number, lastAdmittedDueAt?: number): ResolvedTime | undefined {
  if (time.kind === "recurring") {
    const rule = recurringRule(time);
    const old = current.recurrence;
    if (old && old.pattern === rule.pattern && old.zone === rule.zone && old.time === rule.time
      && old.weekday === rule.weekday && old.startDate === rule.startDate) return;
    return seriesTime(rule, now, Math.max(now, lastAdmittedDueAt ?? now));
  }
  const zone = zoneName(time.zone);
  const offset = time.offset ?? "Z";
  if (!validOffset(offset)) throw new HttpError(400, "Enter Z (UTC) or an explicit offset like -05:00");
  const parsed = absolute(time.local + offset);
  if (!current.recurrence && zone === (current.zone ?? "UTC")) {
    const old = localValues(current.dueAt, zone);
    if (parsed.wall === old.local && (time.offset === undefined || parsed.offset === old.offset)) return;
  }
  let dueAt = parsed.at;
  const wall = temporal.PlainDateTime.from(parsed.wall);
  if (time.offset === undefined) {
    const earlier = wall.toZonedDateTime(zone, { disambiguation: "earlier" });
    const later = wall.toZonedDateTime(zone, { disambiguation: "later" });
    if (!wall.equals(earlier.toPlainDateTime())) throw new HttpError(400, "That local time does not exist in this zone. Choose another time or use UTC.");
    if (earlier.epochMilliseconds !== later.epochMilliseconds) throw new HttpError(400, "That local time occurs twice. Enter an explicit UTC offset for the intended occurrence, or use UTC.");
    dueAt = earlier.epochMilliseconds;
  } else if (inZone(dueAt, zone).offset !== parsed.offset) {
    throw new HttpError(400, "The offset and time zone disagree at that local time. Enter a matching offset or use UTC.");
  }
  validateFuture(dueAt, now);
  if (lastAdmittedDueAt !== undefined && dueAt <= lastAdmittedDueAt) throw new HttpError(400, "Choose a time after the last admitted occurrence");
  const firstRun = displayInstant(dueAt, zone);
  return { dueAt, zone, firstRun, displayTime: firstRun };
}
