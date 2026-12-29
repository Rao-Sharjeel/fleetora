import { useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import {
  addDays,
  addMonths,
  endOfMonth,
  endOfWeek,
  format,
  isSameDay,
  parseISO,
  startOfMonth,
  startOfWeek,
  subMonths,
} from "date-fns";
import {
  Ban,
  CalendarDays,
  CalendarRange,
  ChevronLeft,
  ChevronRight,
  LayoutGrid,
  Pencil,
  Repeat,
  Route,
  SkipForward,
  TriangleAlert,
} from "lucide-react";
import { toast } from "sonner";
import { PageHeader } from "@/components/shared/page-header";
import { EmptyState } from "@/components/shared/empty-state";
import { StatusBadge } from "@/components/shared/status-badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { CALENDAR_TONES, MonthGrid, toneFor } from "@/features/trip-schedules/components/month-grid";
import { BOARD_DAYS, ScheduleBoard } from "@/features/trip-schedules/components/schedule-board";
import { ScheduleDialog } from "@/features/trip-schedules/components/schedule-dialog";
import {
  useCalendar,
  useDeactivateTripSchedule,
  useMaterializeOccurrence,
  useSkipOccurrence,
  useTripSchedules,
} from "@/features/trip-schedules/hooks";
import { useCancelTripPlan } from "@/features/trips/hooks";
import { useCan } from "@/hooks/use-session";
import { cn } from "@/lib/utils";
import { formatFleetTime } from "@/lib/fleet-time";
import type { CalendarEntry } from "@/types";

const ALL = "all";

/** Which tones get a swatch, in the order a day actually moves through them. */
const LEGEND = ["recurring", "planned", "open", "completed", "blocked"] as const;

const STEP_LABEL: Record<View, string> = { board: "fortnight", month: "month", week: "week" };

type View = "board" | "month" | "week";

const VIEWS = [
  ["board", "Board", LayoutGrid],
  ["month", "Month", CalendarDays],
  ["week", "Week", CalendarRange],
] as const;

export function TripCalendarPage() {
  const navigate = useNavigate();
  const can = useCan();
  const canCreate = can("trips.create");
  const canEdit = can("trips.edit");

  // ?date=yyyy-mm-dd — how the dashboard card hands a specific day over.
  // Read once as the initial state rather than watched: after landing, the
  // user's clicks own the selection, and re-syncing would fight them.
  const [searchParams] = useSearchParams();
  const initialDay = useMemo(() => {
    const requested = searchParams.get("date");
    if (!requested) return new Date();
    const parsed = parseISO(requested);
    return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The board leads: "which vehicle is committed when" is the question this
  // screen exists to answer, and a month of day-cells cannot show it.
  const [view, setView] = useState<View>("board");
  const [anchor, setAnchor] = useState(initialDay);
  const [selected, setSelected] = useState<Date>(initialDay);
  const [vehicleFilter, setVehicleFilter] = useState(ALL);

  // The window asked of the API is padded to whole weeks, because the grid
  // shows the days either side of the month and they must carry their trips.
  const boardStart = useMemo(() => startOfWeek(anchor, { weekStartsOn: 1 }), [anchor]);

  const { from, to } = useMemo(() => {
    if (view === "week") {
      const start = startOfWeek(anchor, { weekStartsOn: 1 });
      return { from: format(start, "yyyy-MM-dd"), to: format(addDays(start, 6), "yyyy-MM-dd") };
    }
    if (view === "board") {
      return {
        from: format(boardStart, "yyyy-MM-dd"),
        to: format(addDays(boardStart, BOARD_DAYS - 1), "yyyy-MM-dd"),
      };
    }
    return {
      from: format(startOfWeek(startOfMonth(anchor), { weekStartsOn: 1 }), "yyyy-MM-dd"),
      to: format(endOfWeek(endOfMonth(anchor), { weekStartsOn: 1 }), "yyyy-MM-dd"),
    };
  }, [anchor, view, boardStart]);

  const { data: calendar, isLoading } = useCalendar(from, to);
  const { data: schedules = [] } = useTripSchedules();
  const materialize = useMaterializeOccurrence();
  const skipOccurrence = useSkipOccurrence();
  const cancelPlan = useCancelTripPlan();
  const deactivate = useDeactivateTripSchedule();

  const vehicles = useMemo(() => {
    const seen = new Map<string, string>();
    for (const entry of calendar?.entries ?? []) {
      const id = entry.source === "trip" ? entry.trip?.vehicleId : entry.vehicleId;
      const label =
        entry.source === "trip" ? entry.trip?.vehicleRegistrationNumber : entry.vehicleRegistrationNumber;
      if (id && label) seen.set(id, label);
    }
    return [...seen.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [calendar]);

  const entries = useMemo(() => {
    const all = calendar?.entries ?? [];
    if (vehicleFilter === ALL) return all;
    return all.filter(
      (entry) => (entry.source === "trip" ? entry.trip?.vehicleId : entry.vehicleId) === vehicleFilter,
    );
  }, [calendar, vehicleFilter]);

  const selectedKey = format(selected, "yyyy-MM-dd");
  const dayEntries = entries.filter((entry) => entry.date === selectedKey);

  const activeSchedules = schedules.filter((schedule) => schedule.isActive);

  function step(direction: -1 | 1) {
    setAnchor((current) => {
      if (view === "week") return addDays(current, direction * 7);
      if (view === "board") return addDays(current, direction * BOARD_DAYS);
      return direction === 1 ? addMonths(current, 1) : subMonths(current, 1);
    });
  }

  async function handleEditOccurrence(entry: CalendarEntry) {
    if (!entry.scheduleId) return;
    try {
      // A future occurrence is not a row yet, so there is nothing to edit
      // until it is pulled forward into a real planned trip.
      const trip = await materialize.mutateAsync({ scheduleId: entry.scheduleId, date: entry.date });
      toast.success(`${trip.tripNumber} created for ${format(parseISO(entry.date), "d MMM")}.`);
      navigate("/trips");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not create that trip.");
    }
  }

  async function handleSkip(entry: CalendarEntry) {
    if (!entry.scheduleId) return;
    if (!window.confirm(`Skip “${entry.scheduleName}” on ${format(parseISO(entry.date), "d MMM")}?`)) return;
    const reason = window.prompt("Reason (optional):") ?? undefined;
    try {
      await skipOccurrence.mutateAsync({ scheduleId: entry.scheduleId, date: entry.date, reason });
      toast.success("That date was taken out of the series.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not skip that date.");
    }
  }

  async function handleCancelTrip(entry: CalendarEntry) {
    if (!entry.trip) return;
    if (!window.confirm(`Cancel the plan for ${entry.trip.tripNumber}?`)) return;
    const reason = window.prompt("Reason (optional):") ?? undefined;
    try {
      await cancelPlan.mutateAsync({ id: entry.trip.id, reason });
      toast.success(`${entry.trip.tripNumber} cancelled.`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not cancel that trip.");
    }
  }

  async function handleDeactivate(id: string, name: string) {
    if (
      !window.confirm(
        `Stop “${name}” from running? Trips it has already produced stay on the record; any that haven't departed are cancelled.`,
      )
    )
      return;
    try {
      await deactivate.mutateAsync(id);
      toast.success(`“${name}” stopped.`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not stop that schedule.");
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Trip Calendar"
        description="Recurring trips and everything planned, by date. A recurring trip becomes a real plan on the day it runs."
        actions={
          <div className="flex items-center gap-2">
            <Button variant="outline" onClick={() => navigate("/trips")}>
              <Route className="h-4 w-4" /> Trip Register
            </Button>
            {canCreate && <ScheduleDialog mode="add" initialDate={selectedKey} />}
          </div>
        }
      />

      <Card>
        <CardHeader className="flex-row flex-wrap items-center justify-between gap-3 pb-3">
          <div className="flex items-center gap-3">
            {/* The two arrows are joined into one control: they are a single
                idea — move the window — and two loose icon buttons read as
                two unrelated ones. */}
            <div className="flex items-center overflow-hidden rounded-lg border border-input">
              <button
                type="button"
                onClick={() => step(-1)}
                aria-label={`Previous ${STEP_LABEL[view]}`}
                className="px-2 py-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setAnchor(new Date());
                  setSelected(new Date());
                }}
                className="border-x border-input px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                Today
              </button>
              <button
                type="button"
                onClick={() => step(1)}
                aria-label={`Next ${STEP_LABEL[view]}`}
                className="px-2 py-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
            <CardTitle className="font-display text-lg tracking-tight">
              {view === "month" ? (
                <>
                  {format(anchor, "MMMM")}{" "}
                  <span className="font-tabular font-normal text-muted-foreground">
                    {format(anchor, "yyyy")}
                  </span>
                </>
              ) : (
                `${format(boardStart, "d MMM")} – ${format(
                  addDays(boardStart, (view === "board" ? BOARD_DAYS : 7) - 1),
                  "d MMM yyyy",
                )}`
              )}
            </CardTitle>
          </div>

          <div className="flex items-center gap-2">
            {vehicles.length > 1 && (
              <Select value={vehicleFilter} onValueChange={setVehicleFilter}>
                <SelectTrigger className="h-8 w-40 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL}>All vehicles</SelectItem>
                  {vehicles.map(([id, label]) => (
                    <SelectItem key={id} value={id}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            <div className="flex items-center gap-0.5 rounded-lg bg-muted p-0.5">
              {VIEWS.map(([value, label, Icon]) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setView(value)}
                  aria-pressed={view === value}
                  className={cn(
                    "flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                    view === value
                      ? "bg-card text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Icon className="h-3.5 w-3.5" /> {label}
                </button>
              ))}
            </div>
          </div>
        </CardHeader>
        <CardContent className="pt-0">
          {view === "board" ? (
            <ScheduleBoard
              start={boardStart}
              entries={entries}
              selected={selected}
              onSelectDay={setSelected}
            />
          ) : (
            <MonthGrid
              month={anchor}
              entries={entries}
              selected={selected}
              onSelectDay={setSelected}
              weekOnly={view === "week"}
            />
          )}
          {/* Read straight off the same tone table the chips use, so a swatch
              can never end up describing a colour the grid stopped using. */}
          <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[0.6875rem] text-muted-foreground">
            {LEGEND.map((key) => {
              const tone = CALENDAR_TONES[key];
              return (
                <span key={key} className="flex items-center gap-1.5">
                  <span className={cn("flex items-center gap-1 rounded px-1 py-0.5", tone.chip)}>
                    <tone.icon className="h-2.5 w-2.5" aria-hidden="true" />
                  </span>
                  {tone.label}
                </span>
              );
            })}
          </div>
        </CardContent>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="flex flex-col">
          <CardHeader className="flex-row items-start justify-between gap-3 pb-3">
            <div>
              <CardTitle className="font-display text-base tracking-tight">
                {format(selected, "EEEE d MMMM")}
              </CardTitle>
              <CardDescription className="mt-1">
                {dayEntries.length} trip{dayEntries.length === 1 ? "" : "s"} on this day
              </CardDescription>
            </div>
            {isSameDay(selected, new Date()) && (
              <span className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-[0.625rem] font-semibold uppercase tracking-wide text-primary">
                Today
              </span>
            )}
          </CardHeader>
          <CardContent className="flex flex-col gap-2 pt-0">
            {isLoading && <p className="text-sm text-muted-foreground">Loading…</p>}
            {!isLoading && dayEntries.length === 0 && (
              <EmptyState
                icon={CalendarDays}
                title="Nothing on this day"
                description={
                  canCreate ? "Create a recurring trip, or plan a one-off from the Trip Register." : undefined
                }
              />
            )}
            {dayEntries.map((entry, index) => (
              <div
                key={`${entry.source}-${entry.trip?.id ?? entry.scheduleId}-${index}`}
                className="group flex items-stretch gap-3 overflow-hidden rounded-xl border border-border bg-card transition-colors hover:border-primary/30 hover:bg-muted/30"
              >
                {/* The departure time is pulled out into a rail: a day's rows
                    then line up as a timetable instead of a list of sentences. */}
                <div
                  className={cn(
                    "flex w-16 shrink-0 flex-col items-center justify-center gap-0.5 border-r border-border/70 px-1 py-3",
                    toneFor(entry).chip,
                  )}
                >
                  <span className="font-tabular text-sm font-semibold">
                    {formatFleetTime(entry.departsAt)}
                  </span>
                  {entry.source === "schedule" && (
                    <Repeat className="h-3 w-3 opacity-70" aria-label="Recurring" />
                  )}
                </div>

                <div className="min-w-0 flex-1 py-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate font-tabular text-sm font-semibold text-foreground">
                      {entry.source === "trip"
                        ? entry.trip?.vehicleRegistrationNumber
                        : entry.vehicleRegistrationNumber}
                    </span>
                    {entry.source === "trip" ? (
                      <StatusBadge status={entry.trip!.effectiveStatus} />
                    ) : entry.blockedBy ? (
                      <span className="flex items-center gap-1 rounded-full bg-destructive/10 px-2 py-0.5 text-[0.625rem] font-semibold uppercase tracking-wide text-destructive">
                        <TriangleAlert className="h-3 w-3" /> Won't run
                      </span>
                    ) : (
                      <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[0.625rem] font-semibold uppercase tracking-wide text-primary">
                        Recurring
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 truncate text-xs text-muted-foreground">
                    {[
                      entry.source === "trip" ? entry.trip?.driverName : entry.driverName,
                      entry.source === "trip" ? entry.trip?.destination : entry.destination,
                      entry.scheduleName || undefined,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                  {entry.blockedBy && (
                    <p className="mt-1.5 rounded-md bg-destructive/5 px-2 py-1 text-xs text-destructive">
                      The {entry.blockedBy} is booked elsewhere this day, so this one won't run. Free that
                      trip up, or skip this date to settle it.
                    </p>
                  )}
                </div>

                {canEdit && (
                  <div className="flex shrink-0 items-center gap-2 pr-2">
                    {entry.source === "schedule" && (
                      <>
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label="Make this a plan now"
                          title="Create the trip now, so it can be edited on its own"
                          onClick={() => handleEditOccurrence(entry)}
                        >
                          <Pencil className="h-4 w-4" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label="Skip this date"
                          title="Skip this date"
                          onClick={() => handleSkip(entry)}
                        >
                          <SkipForward className="h-4 w-4" />
                        </Button>
                      </>
                    )}
                    {entry.source === "trip" && entry.trip?.status === "planned" && (
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label="Cancel this plan"
                        title="Cancel this plan"
                        onClick={() => handleCancelTrip(entry)}
                      >
                        <Ban className="h-4 w-4" />
                      </Button>
                    )}
                  </div>
                )}
              </div>
            ))}
          </CardContent>
        </Card>

        <Card className="flex flex-col">
          <CardHeader className="pb-3">
            <CardTitle className="font-display text-base tracking-tight">Recurring Trips</CardTitle>
            <CardDescription className="mt-1">
              {activeSchedules.length} running. Each one produces a plan on the morning it runs.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-2 pt-0">
            {activeSchedules.length === 0 && (
              <EmptyState
                icon={Repeat}
                title="No recurring trips yet"
                description="A fixed route with a fixed driver, vehicle and time — set it up once and it appears on the calendar."
              />
            )}
            {activeSchedules.map((schedule) => {
              const conflicts = schedule.exceptions.filter((exception) => exception.action === "conflict");
              return (
                <div
                  key={schedule.id}
                  className="flex items-start gap-3 rounded-xl border border-border bg-card p-3 transition-colors hover:border-primary/30 hover:bg-muted/30"
                >
                  <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                    <Repeat className="h-4 w-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold text-foreground">{schedule.name}</p>
                    <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
                      <span className="font-tabular font-medium text-foreground/80">
                        {schedule.departureTime.slice(0, 5)}
                      </span>
                      <span>·</span>
                      <span className="font-tabular">{schedule.vehicleRegistrationNumber}</span>
                      <span>·</span>
                      <span className="truncate">{schedule.driverName}</span>
                      <span>·</span>
                      <span>{describePattern(schedule)}</span>
                    </p>
                    {conflicts.length > 0 && (
                      <p className="mt-1 flex items-center gap-1 text-xs text-destructive">
                        <TriangleAlert className="h-3 w-3 shrink-0" />
                        {conflicts.length} date{conflicts.length === 1 ? "" : "s"} skipped — the vehicle or
                        driver was already committed
                      </p>
                    )}
                  </div>
                  {canEdit && (
                    <div className="flex shrink-0 items-center gap-2">
                      <ScheduleDialog mode="edit" schedule={schedule} />
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label="Stop this recurring trip"
                        title="Stop this recurring trip"
                        onClick={() => handleDeactivate(schedule.id, schedule.name)}
                      >
                        <Ban className="h-4 w-4" />
                      </Button>
                    </div>
                  )}
                </div>
              );
            })}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

const WEEKDAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** Plain words for a recurrence, so the list reads without decoding. */
function describePattern(schedule: {
  frequency: string;
  weekdays: number[];
  dayOfMonth?: number | null;
}): string {
  if (schedule.frequency === "daily") return "every day";
  if (schedule.frequency === "monthly") return `on the ${schedule.dayOfMonth ?? "—"}${ordinal(schedule.dayOfMonth)}`;
  const days = (schedule.weekdays ?? []).map((day) => WEEKDAY_NAMES[day]).filter(Boolean);
  if (days.length === 5 && days.every((day) => day !== "Sat" && day !== "Sun")) return "weekdays";
  if (days.length === 7) return "every day";
  return days.join(", ") || "no days set";
}

function ordinal(value?: number | null): string {
  if (!value) return "";
  if (value % 10 === 1 && value !== 11) return "st";
  if (value % 10 === 2 && value !== 12) return "nd";
  if (value % 10 === 3 && value !== 13) return "rd";
  return "th";
}
