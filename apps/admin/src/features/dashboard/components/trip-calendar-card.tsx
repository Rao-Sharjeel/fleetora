import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { addDays, format, isSameDay, parseISO, startOfWeek } from "date-fns";
import { CalendarDays, ChevronLeft, ChevronRight, Repeat } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { MonthGrid } from "@/features/trip-schedules/components/month-grid";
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
        <div>
          <CardTitle className="flex items-center gap-2">
            <CalendarDays className="h-4 w-4 text-muted-foreground" /> Trip Calendar
          </CardTitle>
          <CardDescription className="mt-1">
            {weekOffset === 0 ? "This week" : format(weekStart, "'Week of' d MMM")} · {planned} planned,{" "}
            {recurring} recurring
          </CardDescription>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button variant="ghost" size="icon" onClick={() => setWeekOffset((w) => w - 1)} aria-label="Previous week">
            <ChevronLeft className="h-4 w-4" />
          </Button>
          <Button variant="ghost" size="icon" onClick={() => setWeekOffset((w) => w + 1)} aria-label="Next week">
            <ChevronRight className="h-4 w-4" />
          </Button>
          <Button variant="outline" size="sm" onClick={() => navigate("/trips/calendar")}>
            Open
          </Button>
        </div>
      </CardHeader>
      <CardContent className="pt-2">
        {isLoading ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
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
          <div className="mt-3 flex flex-col gap-1 border-t border-border pt-3">
            <p className="text-[0.6875rem] font-semibold uppercase tracking-wide text-muted-foreground">
              Today
            </p>
            {today.slice(0, 4).map((entry, index) => (
              <div
                key={`${entry.source}-${entry.trip?.id ?? entry.scheduleId}-${index}`}
                className="flex items-center justify-between gap-2 text-xs"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="font-tabular font-semibold text-foreground">
                    {entry.departsAt ? format(parseISO(entry.departsAt), "HH:mm") : "—"}
                  </span>
                  <span className="truncate text-muted-foreground">
                    {(entry.source === "trip"
                      ? entry.trip?.vehicleRegistrationNumber
                      : entry.vehicleRegistrationNumber) ?? "—"}{" "}
                    ·{" "}
                    {(entry.source === "trip" ? entry.trip?.destination : entry.destination) ?? "—"}
                  </span>
                </span>
                {entry.source === "schedule" && (
                  <span
                    className={cn(
                      "flex shrink-0 items-center gap-1 text-[0.625rem] font-semibold uppercase tracking-wide",
                      "text-primary",
                    )}
                  >
                    <Repeat className="h-3 w-3" />
                  </span>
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
