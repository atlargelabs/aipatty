import { int, lit, obj, oneOf, opt, str, union, type Static } from "@earendil-works/pi-schema";
import { HttpError } from "./http.ts";
import { scheduleHorizonMs, scheduleWeekdays, type Schedule } from "./web/shared.ts";

// Node supplies Temporal; the project's TS lib does not yet declare it. Keep only the calendar
// operations used here typed, rather than adding a polyfill or an ambient global.
type Zoned = { epochMilliseconds: number; offset: string; toPlainDate(): Day; toPlainDateTime(): Wall };
// The default disambiguation: a time in a spring-forward gap moves an hour later, a repeated hour uses its first pass.
type Wall = { toZonedDateTime(zone: string): Zoned; toString(options: { smallestUnit: "minute" }): string };
type Day = { dayOfWeek: number; add(duration: { days: number }): Day; toString(): string };
const temporal = (globalThis as typeof globalThis & { Temporal: {
  Instant: { fromEpochMilliseconds(at: number): { toZonedDateTimeISO(zone: string): Zoned } };
  PlainDate: { from(date: string): Day };
  PlainDateTime: { from(time: string): Wall };
} }).Temporal;

const minuteMs = 60_000;
/** Times given without a zone are in the server's own. */
export const serverZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;

const zone = opt(str({ maxLength: 100, description: "IANA time zone such as America/New_York, or UTC. Omit for the server's zone." }));
const localSchema = obj({ kind: lit("local"), local: str({ maxLength: 16, description: "Local date and time, YYYY-MM-DDTHH:mm" }), zone });
const recurringSchema = obj({ kind: lit("recurring"), pattern: oneOf(["daily", "weekdays", "weekly"]),
  weekday: opt(oneOf(scheduleWeekdays, { description: "Required only for weekly" })),
  time: str({ maxLength: 5, description: "Local wall clock HH:mm, 24-hour time" }), zone,
  startDate: opt(str({ maxLength: 10, description: "Optional first eligible local date YYYY-MM-DD" })) });
export const scheduleEditTimeSchema = union([localSchema, recurringSchema]);
export const scheduleTimeSchema = union([
  obj({ kind: lit("relative"), minutes: int({ minimum: 1, maximum: scheduleHorizonMs / minuteMs,
    description: "Whole minutes from now, rounded up to the next full minute" }), zone }),
  localSchema, recurringSchema,
]);
export type ScheduleTime = Static<typeof scheduleTimeSchema>;
export type ScheduleEditTime = Static<typeof scheduleEditTimeSchema>;
type Recurrence = NonNullable<Schedule["recurrence"]>;
export type ResolvedTime = { dueAt: number; zone: string; recurrence?: Recurrence };

export function zoneName(value: string | undefined): string {
  if (value === undefined) return serverZone;
  // Intl validates the name and normalizes case, using the same zone database as Temporal.
  if (value.toUpperCase() === "UTC" || /^[A-Za-z][\w+-]*(?:\/[\w+-]+)+$/.test(value)) {
    try { return new Intl.DateTimeFormat("en", { timeZone: value }).resolvedOptions().timeZone; }
    catch { /* unknown zone */ }
  }
  throw new HttpError(400, "Use a valid IANA time zone like America/New_York, or UTC");
}

function inZone(at: number, zone: string) {
  return temporal.Instant.fromEpochMilliseconds(at).toZonedDateTimeISO(zone);
}

/** The local date and time of an instant, to the minute: `YYYY-MM-DDTHH:mm`. */
export function localTime(at: number, zone: string): string {
  return inZone(at, zone).toPlainDateTime().toString({ smallestUnit: "minute" });
}

export function displayInstant(at: number, zone: string): string {
  const offset = inZone(at, zone).offset;
  const utc = offset === "+00:00" ? "UTC" : `UTC${offset}`;
  return `${localTime(at, zone).replace("T", " ")} ${utc}${zone === "UTC" ? "" : ` (${zone})`}`;
}

export function displayPattern(rule: Recurrence): string {
  const cadence = rule.pattern === "daily" ? "Daily" : rule.pattern === "weekdays" ? "Weekdays (Mon–Fri)"
    : `Every ${scheduleWeekdays[rule.weekday! - 1]}`;
  return `${cadence} at ${rule.time} (${rule.zone})${rule.startDate ? `, starting ${rule.startDate}` : ""}`;
}

/** The first local slot strictly after the given instant. Never iterates through a downtime backlog. */
export function nextOccurrence(rule: Recurrence, after: number): number {
  let date = inZone(after, rule.zone).toPlainDate();
  if (rule.startDate && date.toString() < rule.startDate) date = temporal.PlainDate.from(rule.startDate);
  // Today's slot may have passed, and a weekly slot is at most seven days on.
  for (let day = 0; day < 9; day++, date = date.add({ days: 1 })) {
    if (rule.pattern === "weekdays" && date.dayOfWeek > 5 || rule.pattern === "weekly" && date.dayOfWeek !== rule.weekday) continue;
    const at = temporal.PlainDateTime.from(`${date}T${rule.time}`).toZonedDateTime(rule.zone).epochMilliseconds;
    if (at > after) return at;
  }
  throw new Error("No recurring slot found within nine days");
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
      if (temporal.PlainDate.from(startDate).toString() !== startDate) throw new Error();
    } catch { throw new HttpError(400, "Use a real local start date (YYYY-MM-DD)"); }
  }
  return { pattern, zone, time: time.time, ...(weekday === undefined ? {} : { weekday }), ...(startDate === undefined ? {} : { startDate }) };
}

function future(dueAt: number, now: number): number {
  if (dueAt <= now || dueAt > now + scheduleHorizonMs) throw new HttpError(400, "Choose a first run in the future within 366 days");
  return dueAt;
}

function series(recurrence: Recurrence, now: number): ResolvedTime {
  return { dueAt: future(nextOccurrence(recurrence, now), now), zone: recurrence.zone, recurrence };
}

function resolveWallTime(value: string, zone: string) {
  try {
    if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) throw new Error();
    return temporal.PlainDateTime.from(value).toZonedDateTime(zone).epochMilliseconds;
  } catch {
    throw new HttpError(400, "Use a real local date and time, YYYY-MM-DDTHH:mm");
  }
}

function local(time: Extract<ScheduleTime, { kind: "local" }>, now: number): ResolvedTime {
  const zone = zoneName(time.zone);
  return { dueAt: future(resolveWallTime(time.local, zone), now), zone };
}

export function resolveDeadline(value: string, zone: string, now: number) {
  const at = resolveWallTime(value, zone);
  if (at <= now) throw new HttpError(400, "Choose a deadline in the future");
  return { at, zone };
}

export function resolveScheduleTime(time: ScheduleTime, now: number): ResolvedTime {
  if (time.kind === "recurring") return series(recurringRule(time), now);
  if (time.kind === "local") return local(time, now);
  return { dueAt: future(Math.ceil((now + time.minutes * minuteMs) / minuteMs) * minuteMs, now), zone: zoneName(time.zone) };
}

/** Undefined means the time was not changed, so a pending slot keeps its instant even if it is overdue. */
export function resolveEditedTime(time: ScheduleEditTime, current: Pick<Schedule, "dueAt" | "zone" | "recurrence">,
  now: number): ResolvedTime | undefined {
  if (time.kind === "recurring") {
    const rule = recurringRule(time);
    const old = current.recurrence;
    if (old && old.pattern === rule.pattern && old.zone === rule.zone && old.time === rule.time
      && old.weekday === rule.weekday && old.startDate === rule.startDate) return;
    return series(rule, now);
  }
  if (current.dueAt !== undefined && !current.recurrence
    && zoneName(time.zone) === current.zone && time.local === localTime(current.dueAt, current.zone)) return;
  return local(time, now);
}
