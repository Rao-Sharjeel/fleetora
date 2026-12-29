import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { addDays, format, isSameDay, parseISO, startOfWeek } from "date-fns";
import { formatFleetTime } from "@/lib/fleet-time";
import { CalendarDays, ChevronLeft, ChevronRight, Repeat } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { MonthGrid, toneFor } from "@/features/trip-schedules/components/month-grid";
import { useCalendar } from "@/features/trip-schedules/hooks";
import { cn } from "@/lib/utils";

/** The week ahead, on the dashboard: what is already planned and what the
 * recurring schedules are about to produce, in one strip.
 *
 * Reads the same `/trips/calendar/` window the calendar screen does, so an
 * owner glancing at this card and a manager on the calendar are never looking
 * at different numbers for the same day. Read-only by design — this is the
 * "what is my fleet doing this week" view, and every action lives one click
 * away on the calendar itself.
 */
export function TripCalendarCard() {
  const navigate = useNavigate();
  const [weekOffset, setWeekOffset] = useState(0);

  const weekStart = useMemo(
    () => addDays(startOfWeek(new Date(), { weekStartsOn: 1 }), weekOffset * 7),
    [weekOffset],
  );
  const from = format(weekStart, "yyyy-MM-dd");
  const to = format(addDays(weekStart, 6), "yyyy-MM-dd");

  const { data: calendar, isLoading } = useCalendar(from, to);
  const entries = calendar?.entries ?? [];

  const recurring = entries.filter((entry) => entry.source === "schedule").length;
  const planned = entries.filter((entry) => entry.source === "trip").length;

  const today = entries.filter((entry) => isSameDay(parseISO(entry.date), new Date()));

  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-start justify-between gap-3 pb-2">
        <div className="flex min-w-0 items-start gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <CalendarDays className="h-4 w-4" />
          </span>
          <div className="min-w-0">
            <CardTitle className="font-display text-base tracking-tight">Trip Calendar</CardTitle>
            <CardDescription className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span>{weekOffset === 0 ? "This week" : format(weekStart, "'Week of' d MMM")}</span>
              <span className="flex items-center gap-1.5">
                <span className="h-1.5 w-1.5 rounded-full bg-warning" />
                {planned} planned
              </span>
              <span className="flex items-center gap-1.5">
                <span className="h-1.5 w-1.5 rounded-full bg-primary/60" />
                {recurring} recurring
              </span>
            </CardDescription>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <div className="flex items-center overflow-hidden rounded-lg border border-input">
            <button
              type="button"
              onClick={() => setWeekOffset((w) => w - 1)}
              aria-label="Previous week"
              className="px-2 py-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            {weekOffset !== 0 && (
              <button
                type="button"
                onClick={() => setWeekOffset(0)}
                className="border-x border-input px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                This week
              </button>
            )}
            <button
              type="button"
              onClick={() => setWeekOffset((w) => w + 1)}
              aria-label="Next week"
              className={cn(
                "px-2 py-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
                weekOffset === 0 && "border-l border-input",
              )}
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
          <Button variant="outline" size="sm" onClick={() => navigate("/trips/calendar")}>
            Open
          </Button>
        </div>
      </CardHeader>
      <CardContent className="pt-2">
        {isLoading ? (
          <div className="h-28 animate-pulse rounded-xl border border-border bg-muted/40" />
        ) : (
          <MonthGrid
            month={weekStart}
            entries={entries}
            weekOnly
            // Clicking a day on the dashboard goes where the actions are,
            // rather than selecting it in a card that can't act on it.
            onSelectDay={(day) => navigate(`/trips/calendar?date=${format(day, "yyyy-MM-dd")}`)}
          />
        )}

        {today.length > 0 && (
          <div className="mt-4 flex flex-col gap-1.5 border-t border-border pt-3">
            <p className="text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
              Leaving today
            </p>
            {today.slice(0, 4).map((entry, index) => (
              <div
                key={`${entry.source}-${entry.trip?.id ?? entry.scheduleId}-${index}`}
                className="flex items-center gap-2.5 text-xs"
              >
                <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", toneFor(entry).accent)} />
                <span className="font-tabular shrink-0 font-semibold text-foreground">
                  {formatFleetTime(entry.departsAt)}
                </span>
                <span className="font-tabular shrink-0 text-foreground/80">
                  {(entry.source === "trip"
                    ? entry.trip?.vehicleRegistrationNumber
                    : entry.vehicleRegistrationNumber) ?? "—"}
                </span>
                <span className="truncate text-muted-foreground">
                  {(entry.source === "trip" ? entry.trip?.destination : entry.destination) ?? "—"}
                </span>
                {entry.source === "schedule" && (
                  <Repeat className="ml-auto h-3 w-3 shrink-0 text-primary" aria-label="Recurring" />
                )}
              </div>
            ))}
            {today.length > 4 && (
              <span className="text-[0.625rem] text-muted-foreground">+{today.length - 4} more today</span>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
