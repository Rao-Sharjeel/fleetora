import { useMemo } from "react";
import {
  addDays,
  eachDayOfInterval,
  endOfMonth,
  endOfWeek,
  format,
  isSameDay,
  isSameMonth,
  parseISO,
  startOfMonth,
  startOfWeek,
} from "date-fns";
import { cn } from "@/lib/utils";
import type { CalendarEntry } from "@/types";

/** Monday-first, matching how the backend numbers weekdays (Monday=0) and how
 * a working week actually reads on a fleet roster. */
const WEEK_STARTS_ON = 1;
const WEEKDAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const MAX_CHIPS_PER_DAY = 3;

/** How a day's entries are coloured. A recurring occurrence that has no trip
 * row yet is deliberately quieter than a real plan — it is a standing
 * intention, not yet something the gate has been told about. */
function chipTone(entry: CalendarEntry): string {
  if (entry.source === "schedule") {
    // An occurrence whose vehicle or driver is committed elsewhere will not
    // become a trip. Showing it like any other would promise a departure that
    // can never happen.
    if (entry.blockedBy) return "border-dashed border-border bg-muted text-muted-foreground line-through";
    return "border-dashed border-primary/40 bg-primary/5 text-primary";
  }
  switch (entry.trip?.effectiveStatus) {
    case "open":
      return "border-secondary/30 bg-secondary/10 text-secondary";
    case "completed":
      return "border-success/30 bg-success/10 text-success";
    case "cancelled":
      return "border-transparent bg-muted text-muted-foreground line-through";
    case "expired":
      return "border-destructive/30 bg-destructive/10 text-destructive";
    default:
      return "border-warning/30 bg-warning/10 text-warning";
  }
}

function entryTime(entry: CalendarEntry): string {
  if (!entry.departsAt) return "";
  return format(parseISO(entry.departsAt), "HH:mm");
}

function entryLabel(entry: CalendarEntry): string {
  const vehicle = entry.source === "trip" ? entry.trip?.vehicleRegistrationNumber : entry.vehicleRegistrationNumber;
  return [entryTime(entry), vehicle].filter(Boolean).join(" ");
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
 * selection, ranges and styling that we'd then have to override. */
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

  const today = new Date();

  return (
    <div className="flex flex-col gap-1">
      <div className="grid grid-cols-7 gap-1">
        {WEEKDAY_LABELS.map((label) => (
          <div key={label} className="px-1 pb-1 text-[0.6875rem] font-semibold uppercase tracking-wide text-muted-foreground">
            {label}
          </div>
        ))}
      </div>
      <div className="grid grid-cols-7 gap-1">
        {days.map((day) => {
          const key = format(day, "yyyy-MM-dd");
          const dayEntries = byDay.get(key) ?? [];
          const outsideMonth = !weekOnly && !isSameMonth(day, month);
          const isToday = isSameDay(day, today);
          const isSelected = selected ? isSameDay(day, selected) : false;

          return (
            <button
              type="button"
              key={key}
              onClick={() => onSelectDay(day)}
              aria-label={`${format(day, "EEEE d MMMM")} — ${dayEntries.length} trip(s)`}
              aria-pressed={isSelected}
              className={cn(
                "flex flex-col gap-1 rounded-lg border border-border p-1.5 text-left transition-colors",
                weekOnly ? "min-h-24" : "min-h-28",
                outsideMonth && "opacity-40",
                isSelected ? "border-primary bg-primary/5" : "hover:border-primary/40 hover:bg-muted",
                isToday && !isSelected && "border-primary/60",
              )}
            >
              <div className="flex items-baseline justify-between gap-1">
                <span
                  className={cn(
                    "font-tabular text-xs font-semibold",
                    isToday ? "text-primary" : "text-foreground",
                  )}
                >
                  {weekOnly ? format(day, "EEE d") : format(day, "d")}
                </span>
                {dayEntries.length > MAX_CHIPS_PER_DAY && (
                  <span className="font-tabular text-[0.625rem] text-muted-foreground">
                    {dayEntries.length}
                  </span>
                )}
              </div>

              <div className="flex flex-col gap-0.5">
                {dayEntries.slice(0, MAX_CHIPS_PER_DAY).map((entry, index) => (
                  <span
                    key={`${entry.source}-${entry.scheduleId ?? entry.trip?.id ?? index}`}
                    title={[
                      entry.source === "trip" ? entry.trip?.tripNumber : entry.scheduleName,
                      entry.source === "trip" ? entry.trip?.destination : entry.destination,
                      entry.source === "trip" ? entry.trip?.driverName : entry.driverName,
                      entry.blockedBy ? `Will not run — the ${entry.blockedBy} is booked elsewhere` : "",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                    className={cn(
                      "truncate rounded border px-1 py-0.5 font-tabular text-[0.625rem] font-medium leading-tight",
                      chipTone(entry),
                    )}
                  >
                    {entryLabel(entry)}
                  </span>
                ))}
                {dayEntries.length > MAX_CHIPS_PER_DAY && (
                  <span className="px-1 text-[0.625rem] text-muted-foreground">
                    +{dayEntries.length - MAX_CHIPS_PER_DAY} more
                  </span>
                )}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
