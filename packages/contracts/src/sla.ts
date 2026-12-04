import { z } from "zod";
import { SLA_TARGET_MAX_MINUTES, TicketPrioritySchema } from "./tickets";

/**
 * SLA calendar and policy contracts. The calendar is checked in depth (time
 * formats, overlaps, real dates, time zone) by `calendarIssues` in
 * `@helpharbor/sla-engine`; these schemas only fix the shape and sizes.
 */

export const SLA_WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export const SlaWeekdaySchema = z.enum(SLA_WEEKDAYS);
export type SlaWeekday = z.infer<typeof SlaWeekdaySchema>;

export const SLA_WINDOWS_PER_DAY_MAX = 6;
export const SLA_HOLIDAYS_MAX = 500;

/** `HH:MM` local wall-clock times; `end` may be `24:00`. */
export const BusinessWindowSchema = z.strictObject({
  start: z.string().max(5),
  end: z.string().max(5),
});
export type BusinessWindow = z.infer<typeof BusinessWindowSchema>;

const dayWindows = z.array(BusinessWindowSchema).max(SLA_WINDOWS_PER_DAY_MAX).default([]);

export const SlaWeeklyHoursSchema = z.strictObject({
  mon: dayWindows,
  tue: dayWindows,
  wed: dayWindows,
  thu: dayWindows,
  fri: dayWindows,
  sat: dayWindows,
  sun: dayWindows,
});
export type SlaWeeklyHours = z.infer<typeof SlaWeeklyHoursSchema>;

/** Body of `PUT /api/v1/sla/calendar`; needs `If-Match` with the calendar's `ETag` (`"sla-calendar.0"` before the first save). */
export const SlaCalendarInputSchema = z.strictObject({
  timeZone: z.string().trim().min(1).max(64),
  weekly: SlaWeeklyHoursSchema,
  holidays: z.array(z.string().max(10)).max(SLA_HOLIDAYS_MAX).default([]),
});
export type SlaCalendarInput = z.infer<typeof SlaCalendarInputSchema>;
export type SlaCalendarInputBody = z.input<typeof SlaCalendarInputSchema>;

/** One saved calendar version. Versions are append-only; tickets keep the version they started with. */
export const SlaCalendarSchema = z.object({
  version: z.number().int().positive(),
  timeZone: z.string().min(1),
  weekly: SlaWeeklyHoursSchema,
  /** Sorted ascending. */
  holidays: z.array(z.string()),
  createdAt: z.iso.datetime(),
});
export type SlaCalendar = z.infer<typeof SlaCalendarSchema>;

/** Response of `GET`/`PUT /api/v1/sla/calendar`; `calendar` is null until an admin saves one. */
export const SlaCalendarResponseSchema = z.object({
  calendar: SlaCalendarSchema.nullable(),
});
export type SlaCalendarResponse = z.infer<typeof SlaCalendarResponseSchema>;

const targetMinutes = z.number().int().min(1).max(SLA_TARGET_MAX_MINUTES);

/** Body of `PUT /api/v1/sla/policies/{priority}`; needs `If-Match` (`"sla-policy.<priority>.0"` before the first save). */
export const SlaPolicyInputSchema = z
  .strictObject({
    firstResponseMins: targetMinutes,
    resolutionMins: targetMinutes,
  })
  .refine((p) => p.resolutionMins >= p.firstResponseMins, {
    message: "resolution target must not be shorter than the first-response target",
    path: ["resolutionMins"],
  });
export type SlaPolicyInput = z.infer<typeof SlaPolicyInputSchema>;

/** One saved policy version for one priority. */
export const SlaPolicySchema = z.object({
  priority: TicketPrioritySchema,
  version: z.number().int().positive(),
  firstResponseMins: targetMinutes,
  resolutionMins: targetMinutes,
  createdAt: z.iso.datetime(),
});
export type SlaPolicy = z.infer<typeof SlaPolicySchema>;

/** Response of `GET /api/v1/sla/policies`: the current version per priority, or null where none is set. */
export const SlaPolicyListResponseSchema = z.object({
  policies: z.array(
    z.object({
      priority: TicketPrioritySchema,
      current: SlaPolicySchema.nullable(),
    }),
  ),
});
export type SlaPolicyListResponse = z.infer<typeof SlaPolicyListResponseSchema>;


export function slaCalendarEtag(version: number): string {
  return `"sla-calendar.${version}"`;
}

export function slaPolicyEtag(priority: z.infer<typeof TicketPrioritySchema>, version: number): string {
  return `"sla-policy.${priority}.${version}"`;
}
