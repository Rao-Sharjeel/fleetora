import { useMemo } from "react";
import { addDays, eachDayOfInterval, format, isSameDay, isWeekend } from "date-fns";
import { cn } from "@/lib/utils";
import { formatFleetTime } from "@/lib/fleet-time";
import { toneFor } from "@/features/trip-schedules/components/month-grid";
import type { CalendarEntry } from "@/types";

/** How many days of the fortnight a board column covers. Two weeks is the
 * window a fleet is actually planned over: long enough to see a pattern, short
 * enough that every column stays wide enough to read a time in. */
export const BOARD_DAYS = 14;

const MAX_ENTRIES_PER_CELL = 2;

interface Row {
  vehicleId: string;
  registration: string;
  /** Whoever drives it most often in this window — enough to identify the row. */
  driver: string;
  byDate: Map<string, CalendarEntry[]>;
  committedDays: number;
}

export interface ScheduleBoardProps {
  /** First day of the window. */
  start: Date;
  entries: CalendarEntry[];
  selected?: Date | null;
  onSelectDay: (day: Date) => void;
}

function vehicleOf(entry: CalendarEntry): { id: string; registration: string } | null {
  const id = entry.source === "trip" ? entry.trip?.vehicleId : entry.vehicleId;
  const registration =
    entry.source === "trip" ? entry.trip?.vehicleRegistrationNumber : entry.vehicleRegistrationNumber;
  if (!id) return null;
  return { id, registration: registration ?? "—" };
}

function driverOf(entry: CalendarEntry): string {
  return (entry.source === "trip" ? entry.trip?.driverName : entry.driverName) ?? "";
}

function destinationOf(entry: CalendarEntry): string {
  return (entry.source === "trip" ? entry.trip?.destination : entry.destination) ?? "";
}

function timeOf(entry: CalendarEntry): string {
  return formatFleetTime(entry.departsAt);
}

/** The schedule board: one row per vehicle, one column per day.
 *
 * A month-of-boxes calendar answers "what is happening on the 14th", which is
 * not the question a fleet owner asks. Theirs is "which vehicle is committed
 * when, and which is sitting idle" — two axes, vehicle and date, that a single
 * grid of day-cells flattens into one and then has to hide behind "+2 more".
 * Here both axes are real, so an empty row reads as an idle vehicle and a
 * solid row as one that is working every day, without anyone counting chips.
 *
 * Built as a semantic `<table>`, not a div grid: the cells genuinely are a
 * matrix, and a table gives every one of them a row and column header for
 * free — a screen reader announces "ABC-123, Tuesday 9" rather than reading
 * out eighty unlabelled buttons.
 */
export function ScheduleBoard({ start, entries, selected, onSelectDay }: ScheduleBoardProps) {
  const days = useMemo(
    () => eachDayOfInterval({ start, end: addDays(start, BOARD_DAYS - 1) }),
    [start],
  );

  const rows = useMemo(() => {
    const map = new Map<string, Row>();
    const driverTally = new Map<string, Map<string, number>>();

    for (const entry of entries) {
      const vehicle = vehicleOf(entry);
      if (!vehicle) continue;

      let row = map.get(vehicle.id);
      if (!row) {
        row = {
          vehicleId: vehicle.id,
          registration: vehicle.registration,
          driver: "",
          byDate: new Map(),
          committedDays: 0,
        };
        map.set(vehicle.id, row);
      }

      const bucket = row.byDate.get(entry.date);
      if (bucket) bucket.push(entry);
      else row.byDate.set(entry.date, [entry]);

      // An occurrence that cannot run is not a commitment — counting it would
      // report a vehicle as busy on a day it is in fact free.
      if (!entry.blockedBy) {
        const driver = driverOf(entry);
        if (driver) {
          const tally = driverTally.get(vehicle.id) ?? new Map<string, number>();
          tally.set(driver, (tally.get(driver) ?? 0) + 1);
          driverTally.set(vehicle.id, tally);
        }
      }
    }

    for (const row of map.values()) {
      row.committedDays = [...row.byDate.values()].filter((bucket) =>
        bucket.some((entry) => !entry.blockedBy),
      ).length;
      const tally = driverTally.get(row.vehicleId);
      if (tally) {
        row.driver = [...tally.entries()].sort((a, b) => b[1] - a[1])[0][0];
      }
    }

    return [...map.values()].sort((a, b) => a.registration.localeCompare(b.registration));
  }, [entries]);

  const today = new Date();

  if (rows.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-border px-6 py-12 text-center">
        <p className="text-sm font-medium text-foreground">Nothing scheduled in this fortnight</p>
        <p className="mt-1 text-xs text-muted-foreground">
          Recurring trips and planned one-offs both show up here, by vehicle.
        </p>
      </div>
    );
  }

  return (
    <div className="relative overflow-x-auto rounded-xl border border-border">
      <table className="w-full border-separate border-spacing-0 text-sm">
        <caption className="sr-only">
          Vehicles down the side, days across the top, from{" "}
          {format(days[0], "d MMMM yyyy")} to {format(days[days.length - 1], "d MMMM yyyy")}.
        </caption>
        <thead>
          <tr>
            {/* Pinned so the registration stays readable while the fortnight
                scrolls sideways — a row of bars with no label is useless. */}
            <th
              scope="col"
              className="sticky left-0 z-20 min-w-44 border-b border-r border-border bg-muted/60 px-3 py-2 text-left text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-muted-foreground backdrop-blur"
            >
              Vehicle
            </th>
            {days.map((day) => {
              const isToday = isSameDay(day, today);
              return (
                <th
                  key={day.toISOString()}
                  scope="col"
                  aria-current={isToday ? "date" : undefined}
                  className={cn(
                    "w-16 border-b border-border px-1 py-2 text-center align-bottom",
                    isWeekend(day) ? "bg-muted/50" : "bg-muted/25",
                  )}
                >
                  <span className="block text-[0.625rem] font-medium uppercase tracking-wide text-muted-foreground">
                    {format(day, "EEEEE")}
                  </span>
                  <span
                    className={cn(
                      "font-tabular mx-auto mt-0.5 flex h-5 w-5 items-center justify-center rounded-full text-xs font-semibold",
                      isToday ? "bg-primary text-primary-foreground" : "text-foreground",
                    )}
                  >
                    {format(day, "d")}
                  </span>
                </th>
              );
            })}
            <th
              scope="col"
              className="w-24 border-b border-l border-border bg-muted/60 px-3 py-2 text-left text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-muted-foreground"
            >
              Load
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.vehicleId} className="group/row">
              <th
                scope="row"
                className="sticky left-0 z-10 border-b border-r border-border bg-card px-3 py-1.5 text-left align-middle transition-colors group-hover/row:bg-muted/40"
              >
                <span className="font-tabular block text-xs font-semibold text-foreground">
                  {row.registration}
                </span>
                {row.driver && (
                  <span className="block truncate text-[0.6875rem] text-muted-foreground">
                    {row.driver}
                  </span>
                )}
              </th>

              {days.map((day) => {
                const key = format(day, "yyyy-MM-dd");
                const cellEntries = row.byDate.get(key) ?? [];
                const isSelected = selected ? isSameDay(day, selected) : false;

                return (
                  <td
                    key={key}
                    className={cn(
                      "relative border-b border-border p-0.5 align-top transition-colors",
                      isWeekend(day) && "bg-muted/25",
                      isSelected && "bg-primary/8",
                      "group-hover/row:bg-muted/25",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => onSelectDay(day)}
                      aria-pressed={isSelected}
                      // Everything the bar shows visually, spelled out: a bar
                      // with a time in it tells a screen reader nothing, and a
                      // title attribute never reaches a touch device at all.
                      aria-label={
                        cellEntries.length === 0
                          ? `${row.registration} free on ${format(day, "EEEE d MMMM")}`
                          : `${row.registration} on ${format(day, "EEEE d MMMM")}: ${cellEntries
                              .map(
                                (entry) =>
                                  `${timeOf(entry)} ${destinationOf(entry) || entry.scheduleName}, ${
                                    toneFor(entry).label
                                  }`,
                              )
                              .join("; ")}`
                      }
                      className="flex min-h-9 w-full flex-col gap-0.5 rounded-md p-0.5 outline-none hover:bg-primary/10 focus-visible:ring-2 focus-visible:ring-primary/70"
                    >
                      {cellEntries.length === 0 ? (
                        <span
                          className="mx-auto my-auto h-1 w-1 rounded-full bg-border"
                          aria-hidden="true"
                        />
                      ) : (
                        <>
                          {cellEntries.slice(0, MAX_ENTRIES_PER_CELL).map((entry, index) => {
                            const tone = toneFor(entry);
                            return (
                              <span
                                key={`${entry.source}-${entry.scheduleId ?? entry.trip?.id ?? index}`}
                                className={cn(
                                  "flex items-center gap-0.5 overflow-hidden rounded px-1 py-0.5",
                                  tone.chip,
                                )}
                              >
                                <tone.icon className="h-2.5 w-2.5 shrink-0 opacity-70" aria-hidden="true" />
                                <span className="font-tabular text-[0.625rem] font-medium leading-none">
                                  {timeOf(entry)}
                                </span>
                              </span>
                            );
                          })}
                          {cellEntries.length > MAX_ENTRIES_PER_CELL && (
                            <span className="text-[0.5625rem] font-medium text-muted-foreground">
                              +{cellEntries.length - MAX_ENTRIES_PER_CELL}
                            </span>
                          )}
                        </>
                      )}
                    </button>
                  </td>
                );
              })}

              {/* The number an owner is really after: how hard this vehicle is
                  working over the fortnight, next to the days it is doing it. */}
              <td className="border-b border-l border-border px-3 py-1.5 align-middle transition-colors group-hover/row:bg-muted/40">
                <span className="font-tabular text-xs font-semibold text-foreground">
                  {row.committedDays}
                  <span className="text-muted-foreground">/{BOARD_DAYS}</span>
                </span>
                <span className="mt-1 block h-1 w-full overflow-hidden rounded-full bg-muted">
                  <span
                    className={cn(
                      "block h-full rounded-full",
                      row.committedDays === 0 ? "bg-transparent" : "bg-primary/70",
                    )}
                    style={{ width: `${(row.committedDays / BOARD_DAYS) * 100}%` }}
                  />
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
