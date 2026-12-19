import { int, lit, obj, oneOf, opt, str, union, type Static } from "@earendil-works/pi-schema";
import { HttpError } from "./http.ts";
import { localTime, resolveDeadline, scheduleEditTimeSchema, scheduleTimeSchema, zoneName } from "./schedule-time.ts";
import { scheduleMaxCount, scheduledPromptBytes, type Schedule, type ScheduleMessages } from "./web/shared.ts";

const messages = obj({ kind: oneOf(["after", "every"], { description: "'after' once, 'every' recurring" }),
  count: int({ minimum: 1, maximum: scheduleMaxCount, description: "Number of new committed messages in this branch" }),
  zone: opt(str({ maxLength: 100, description: "IANA zone for a deadline. Omit for the server's zone on creation." })) });
const end = obj({ deadline: opt(str({ maxLength: 16, description: "Local deadline YYYY-MM-DDTHH:mm in the schedule's IANA zone" })),
  deliveries: opt(int({ minimum: 1, maximum: scheduleMaxCount, description: "Stop after this many actual deliveries in total" })) });

export const createSchema = obj({
  content: str({ minLength: 1, maxLength: scheduledPromptBytes, description: "The exact text prompt to send later" }),
  time: opt(scheduleTimeSchema), messages: opt(messages), end: opt(end),
});
export type ScheduleArgs = Static<typeof createSchema>;

export const editSchema = obj({ revision: str({ maxLength: 64 }), content: opt(str({ maxLength: scheduledPromptBytes })),
  time: opt(scheduleEditTimeSchema), messages: opt(messages), end: opt(union([end, lit(null)])) });
export type SchedulePatch = Static<typeof editSchema>;
export type End = { deadline?: { at: number; zone: string }; deliveries?: number };

export function messageTrigger({ kind, count, zone }: NonNullable<ScheduleArgs["messages"]>, defaultZone?: string) {
  if (!Number.isSafeInteger(count) || count < 1) throw new HttpError(400, "Choose a positive whole message count");
  return { messages: { kind, count } satisfies ScheduleMessages, zone: zone === undefined && defaultZone ? defaultZone : zoneName(zone) };
}

export function isSeries(definition: { messages?: ScheduleMessages; recurrence?: Schedule["recurrence"] }) {
  return definition.messages?.kind === "every" || definition.recurrence !== undefined;
}

/** Omitted keeps the old end, null explicitly clears it, an object replaces the conditions. */
export function resolveEnd(value: SchedulePatch["end"], old: End | undefined, zone: string, recurring: boolean, now: number): End | undefined {
  if (value === null) return undefined;
  const result = value === undefined ? old : (() => {
    const { deadline, deliveries } = value;
    if (deadline === undefined && deliveries === undefined) throw new HttpError(400, "Supply a deadline, a delivery limit, or both");
    if (deliveries !== undefined && (!Number.isSafeInteger(deliveries) || deliveries < 1)) {
      throw new HttpError(400, "Choose a positive whole delivery limit");
    }
    const prior = old?.deadline;
    return { ...(deliveries === undefined ? {} : { deliveries }), ...(deadline === undefined ? {} : {
      deadline: prior && deadline === localTime(prior.at, prior.zone) ? prior : resolveDeadline(deadline, zone, now),
    }) };
  })();
  if (result && !recurring) throw new HttpError(400, "End conditions are for recurring schedules only");
  return result;
}
