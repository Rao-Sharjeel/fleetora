import { Fragment, useMemo } from "react";
import {
  addDays,
  eachDayOfInterval,
  endOfMonth,
  endOfWeek,
  format,
  getISOWeek,
  isSameDay,
  isSameMonth,
  parseISO,
  startOfMonth,
  startOfWeek,
} from "date-fns";
import { ArrowUpRight, Ban, Check, Clock, Repeat, TriangleAlert } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import type { CalendarEntry } from "@/types";

/** Monday-first, matching how the backend numbers weekdays (Monday=0) and how
 * a working week actually reads on a fleet roster. */
const WEEK_STARTS_ON = 1;
const WEEKDAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const WEEKEND_COLUMNS = new Set([5, 6]);
const MAX_CHIPS_PER_DAY = 3;
/** Segments in a day's load stripe. Past six the stripe stops being countable
 * and becomes a texture, which is all it needs to be at that point. */
const MAX_STRIPE_SEGMENTS = 6;

/** One tone per kind of entry, named once so the chips in the grid and the
 * swatches in the legend can never drift apart.
 *
 * A chip is a flat tinted pill with a colour bar down its left edge rather
 * than a fully outlined box: a month of outlined boxes reads as a mesh, and
 * the eye then has to work to find the day numbers under it. */
export interface CalendarTone {
  label: string;
  /** The chip body. */
  chip: string;
  /** The bar at the chip's left edge, and the legend's dot. */
  accent: string;
  /** Carried alongside the colour, never instead of it: colour alone is not a
   * readable signal for roughly one man in twelve, and these states (will run
   * / won't run / already out) are the whole point of the screen. */
  icon: LucideIcon;
}

export const CALENDAR_TONES = {
  recurring: {
    label: "Recurring",
    chip: "bg-primary/8 text-primary",
    accent: "bg-primary/60",
    icon: Repeat,
  },
  blocked: {
    label: "Won't run",
    chip: "bg-muted text-muted-foreground line-through decoration-muted-foreground/50",
    accent: "bg-muted-foreground/40",
    icon: Ban,
  },
  planned: {
    label: "Planned",
    chip: "bg-warning/10 text-warning",
    accent: "bg-warning",
    icon: Clock,
  },
  open: {
    label: "Out now",
    chip: "bg-secondary/12 text-secondary",
    accent: "bg-secondary",
    icon: ArrowUpRight,
  },
  completed: {
    label: "Completed",
    chip: "bg-success/10 text-success",
    accent: "bg-success",
    icon: Check,
  },
  cancelled: {
    label: "Cancelled",
    chip: "bg-muted text-muted-foreground line-through decoration-muted-foreground/50",
    accent: "bg-muted-foreground/40",
    icon: Ban,
  },
  expired: {
    label: "Expired",
    chip: "bg-destructive/10 text-destructive",
    accent: "bg-destructive",
    icon: TriangleAlert,
  },
} satisfies Record<string, CalendarTone>;

/** Which tone a day's entry wears. A recurring occurrence with no trip row yet
 * is deliberately quieter than a real plan — it is a standing intention, not
 * yet something the gate has been told about. */
export function toneFor(entry: CalendarEntry): CalendarTone {
  if (entry.source === "schedule") {
    // An occurrence whose vehicle or driver is committed elsewhere will not
    // become a trip. Showing it like any other would promise a departure that
    // can never happen.
    return entry.blockedBy ? CALENDAR_TONES.blocked : CALENDAR_TONES.recurring;
  }
  const status = entry.trip?.effectiveStatus;
  if (status && status in CALENDAR_TONES) return CALENDAR_TONES[status as keyof typeof CALENDAR_TONES];
  return CALENDAR_TONES.planned;
}

function entryTime(entry: CalendarEntry): string {
  if (!entry.departsAt) return "";
  return format(parseISO(entry.departsAt), "HH:mm");
}

function entryVehicle(entry: CalendarEntry): string {
  const vehicle =
    entry.source === "trip" ? entry.trip?.vehicleRegistrationNumber : entry.vehicleRegistrationNumber;
  return vehicle ?? "";
}

export interface MonthGridProps {
  /** Any date inside the month to show. */
  month: Date;
  entries: CalendarEntry[];
  selected?: Date | null;
  onSelectDay: (day: Date) => void;
  /** Rendered as a week strip instead of a month — the dashboard card's shape. */
  weekOnly?: boolean;
}

/** The calendar grid itself. Hand-rolled on CSS grid and date-fns rather than
 * pulling in a calendar library: what this needs is a month of cells with
 * chips in them, and a dependency would bring its own opinions about
 * selection, ranges and styling that we'd then have to override.
 *
 * The cells share hairline rules — one `gap-px` over a border-coloured
 * backing — so the month reads as a single surface instead of forty-two
 * floating tiles. */
export function MonthGrid({ month, entries, selected, onSelectDay, weekOnly = false }: MonthGridProps) {
  const days = useMemo(() => {
    if (weekOnly) {
      const start = startOfWeek(month, { weekStartsOn: WEEK_STARTS_ON });
      return eachDayOfInterval({ start, end: addDays(start, 6) });
    }
    // Padded out to whole weeks, so every row has seven cells and the grid
    // never reflows as the month changes length.
    return eachDayOfInterval({
      start: startOfWeek(startOfMonth(month), { weekStartsOn: WEEK_STARTS_ON }),
      end: endOfWeek(endOfMonth(month), { weekStartsOn: WEEK_STARTS_ON }),
    });
  }, [month, weekOnly]);

  /** Bucketed once per render rather than filtered per cell — a month of a few
   * daily schedules is several hundred entries. */
  const byDay = useMemo(() => {
    const map = new Map<string, CalendarEntry[]>();
    for (const entry of entries) {
      const key = entry.date;
      const bucket = map.get(key);
      if (bucket) bucket.push(entry);
      else map.set(key, [entry]);
    }
    return map;
  }, [entries]);

  /** Chunked into weeks so each row can carry its ISO week number — fleet
   * rosters are discussed in week numbers, and the gutter costs 36px. */
  const weeks = useMemo(() => {
    const chunks: Date[][] = [];
    for (let index = 0; index < days.length; index += 7) chunks.push(days.slice(index, index + 7));
    return chunks;
  }, [days]);

  const today = new Date();
  const showWeekNumbers = !weekOnly;
  const columns = showWeekNumbers
    ? "grid-cols-[2.25rem_repeat(7,minmax(0,1fr))]"
    : "grid-cols-7";

  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card">
      <div className={cn("grid border-b border-border bg-muted/40", columns)}>
        {showWeekNumbers && (
          <div
            className="border-r border-border/60 px-1 py-2 text-center text-[0.625rem] font-semibold uppercase tracking-wide text-muted-foreground/50"
            title="ISO week"
          >
            Wk
          </div>
        )}
        {WEEKDAY_LABELS.map((label, column) => (
          <div
            key={label}
            className={cn(
              "px-2 py-2 text-[0.6875rem] font-semibold uppercase tracking-[0.08em]",
              WEEKEND_COLUMNS.has(column) ? "text-muted-foreground/55" : "text-muted-foreground",
            )}
          >
            <span className="sm:hidden">{label.slice(0, 1)}</span>
            <span className="hidden sm:inline">{label}</span>
          </div>
        ))}
      </div>

      <div className={cn("grid gap-px bg-border/60", columns)}>
        {weeks.map((week) => (
          <Fragment key={week[0].toISOString()}>
            {showWeekNumbers && (
              <div className="flex items-start justify-center bg-muted/25 pt-2.5">
                <span className="font-tabular text-[0.625rem] font-medium text-muted-foreground/60">
                  {getISOWeek(week[0])}
                </span>
              </div>
            )}

            {week.map((day, column) => {
              const key = format(day, "yyyy-MM-dd");
              const dayEntries = byDay.get(key) ?? [];
              const outsideMonth = !weekOnly && !isSameMonth(day, month);
              const isToday = isSameDay(day, today);
              const isSelected = selected ? isSameDay(day, selected) : false;
              const isWeekend = WEEKEND_COLUMNS.has(column);

              return (
                <button
                  type="button"
                  key={key}
                  onClick={() => onSelectDay(day)}
                  aria-label={`${format(day, "EEEE d MMMM")} — ${
                    dayEntries.length === 0
                      ? "nothing scheduled"
                      : `${dayEntries.length} trip${dayEntries.length === 1 ? "" : "s"}`
                  }`}
                  aria-pressed={isSelected}
                  aria-current={isToday ? "date" : undefined}
                  className={cn(
                    "group/day relative flex flex-col gap-1.5 px-1.5 pb-1.5 pt-2.5 text-left outline-none transition-colors",
                    weekOnly ? "min-h-26" : "min-h-24 sm:min-h-28 lg:min-h-32",
                    // The month's own shape comes from the dates, not from
                    // patches of background: a trailing day sits on the same
                    // surface and simply fades, so the grid stays calm and
                    // weekends remain the only tint.
                    isWeekend ? "bg-muted/30" : "bg-card",
                    isToday && "bg-primary/[0.04]",
                    "hover:bg-primary/[0.07] focus-visible:bg-primary/[0.07]",
                    isSelected && "bg-primary/10 hover:bg-primary/10",
                  )}
                >
                  {/* The day's load, as one segmented rule along the top edge.
                      Read down a column or across a week it turns the month
                      into a texture you can scan — busy weeks look busy —
                      without adding a number to every cell. */}
                  {dayEntries.length > 0 && (
                    <span
                      className="pointer-events-none absolute inset-x-0 top-0 flex h-[3px] gap-px"
                      aria-hidden="true"
                    >
                      {dayEntries.slice(0, MAX_STRIPE_SEGMENTS).map((entry, index) => (
                        <span
                          key={index}
                          className={cn(
                            "h-full flex-1",
                            toneFor(entry).accent,
                            outsideMonth && "opacity-40",
                          )}
                        />
                      ))}
                    </span>
                  )}

                  {/* An inset ring rather than a border, so a shared hairline
                      never thickens and shifts every cell beside it. */}
                  {isSelected && (
                    <span className="pointer-events-none absolute inset-0 z-10 ring-2 ring-inset ring-primary/70" />
                  )}

                  <div className="flex items-center justify-between gap-1">
                    <span
                      className={cn(
                        "font-tabular flex h-6 min-w-6 items-center justify-center rounded-full px-1 text-xs font-semibold tabular-nums",
                        isToday && "bg-primary text-primary-foreground shadow-sm",
                        !isToday && outsideMonth && "text-muted-foreground/40",
                        !isToday && !outsideMonth && "text-foreground",
                      )}
                    >
                      {format(day, "d")}
                    </span>
                    {weekOnly && (
                      <span className="text-[0.625rem] font-medium uppercase tracking-wide text-muted-foreground">
                        {format(day, "EEE")}
                      </span>
                    )}
                  </div>

                  <div className="flex flex-col gap-1">
                    {dayEntries.slice(0, MAX_CHIPS_PER_DAY).map((entry, chipIndex) => {
                      const tone = toneFor(entry);
                      return (
                        <span
                          key={`${entry.source}-${entry.scheduleId ?? entry.trip?.id ?? chipIndex}`}
                          title={[
                            entry.source === "trip" ? entry.trip?.tripNumber : entry.scheduleName,
                            entry.source === "trip" ? entry.trip?.destination : entry.destination,
                            entry.source === "trip" ? entry.trip?.driverName : entry.driverName,
                            entry.blockedBy
                              ? `Will not run — the ${entry.blockedBy} is booked elsewhere`
                              : "",
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                          className={cn(
                            "flex min-h-6 items-center gap-1 overflow-hidden rounded-md py-0.5 pr-1.5 pl-0 text-[0.6875rem] leading-tight transition-opacity",
                            tone.chip,
                            outsideMonth && "opacity-45",
                          )}
                        >
                          <span className={cn("h-4 w-[3px] shrink-0 rounded-full", tone.accent)} />
                          <tone.icon className="h-3 w-3 shrink-0 opacity-70" aria-hidden="true" />
                          <span className="font-tabular shrink-0 opacity-80">{entryTime(entry)}</span>
                          <span className="truncate font-medium">{entryVehicle(entry)}</span>
                        </span>
                      );
                    })}
                    {dayEntries.length > MAX_CHIPS_PER_DAY && (
                      <span
                        className={cn(
                          "w-fit rounded-full bg-muted px-1.5 py-0.5 text-[0.625rem] font-semibold text-muted-foreground",
                          outsideMonth && "opacity-45",
                        )}
                      >
                        +{dayEntries.length - MAX_CHIPS_PER_DAY} more
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </Fragment>
        ))}
      </div>
    </div>
  );
}
