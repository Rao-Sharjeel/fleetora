import { useState } from "react";
import { ArrowDown, ArrowUp, MapPin, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import {
  useAddTripStops,
  useDeleteTripStop,
  useReorderTripStops,
} from "@/features/trips/hooks";
import { ApiError } from "@/lib/api-client";
import type { Trip } from "@/types";

/**
 * The itinerary of one trip: the places it was asked to call at, beyond its
 * destination.
 *
 * Open for a planned trip and for one already out on the road — the second is
 * the reason this exists. A trip cannot be edited once the vehicle has left,
 * so before this the only way to record a pickup asked for mid-journey was to
 * cancel and re-plan a trip already under way, or to leave it off the record.
 * Only the itinerary has that wider window; everything else about the trip is
 * still fixed at departure.
 */
export function TripStopsDialog({ trip }: { trip: Trip }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [note, setNote] = useState("");

  const addStops = useAddTripStops();
  const deleteStop = useDeleteTripStop();
  const reorder = useReorderTripStops();

  const stops = trip.stops ?? [];
  const underWay = trip.status === "open";
  const busy = addStops.isPending || deleteStop.isPending || reorder.isPending;

  function fail(err: unknown, fallback: string) {
    toast.error(err instanceof ApiError ? err.message : fallback);
  }

  async function handleAdd() {
    const trimmed = name.trim();
    if (!trimmed) return;
    try {
      await addStops.mutateAsync({ tripId: trip.id, stops: [{ name: trimmed, note: note.trim() }] });
      setName("");
      setNote("");
      // Named rather than generic: on a trip already out, this is a change to
      // something that was authorized before it left, and the person making it
      // should see exactly what they just added.
      toast.success(underWay ? `${trimmed} added to a trip already under way.` : `${trimmed} added.`);
    } catch (err) {
      fail(err, "Could not add the stop.");
    }
  }

  async function handleDelete(stopId: string, stopName: string) {
    if (!window.confirm(`Remove ${stopName} from this itinerary?`)) return;
    try {
      await deleteStop.mutateAsync({ tripId: trip.id, stopId });
      toast.success(`${stopName} removed.`);
    } catch (err) {
      fail(err, "Could not remove the stop.");
    }
  }

  // Moves one stop and sends the whole resulting order: the backend refuses a
  // partial list, because an itinerary only means anything as a sequence.
  async function move(index: number, direction: -1 | 1) {
    const next = [...stops];
    const target = index + direction;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    try {
      await reorder.mutateAsync({ tripId: trip.id, stopIds: next.map((s) => s.id) });
    } catch (err) {
      fail(err, "Could not reorder the itinerary.");
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="icon" aria-label="Stops">
          <span className="relative">
            <MapPin className="h-4 w-4" />
            {stops.length > 0 && (
              <span className="absolute -right-2 -top-2 rounded-full bg-primary px-1 text-[10px] leading-4 text-primary-foreground">
                {stops.length}
              </span>
            )}
          </span>
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            Stops — {trip.tripNumber} to {trip.destination}
          </DialogTitle>
        </DialogHeader>

        {underWay && (
          <p className="rounded-lg border border-warning/30 bg-warning/10 p-2 text-sm text-warning">
            This vehicle has already left. Stops can still be added; nothing else about the trip can change.
          </p>
        )}

        <div className="flex flex-col gap-2">
          {stops.length === 0 ? (
            <p className="py-2 text-sm text-muted-foreground">
              No stops. The vehicle goes to {trip.destination} and back.
            </p>
          ) : (
            stops.map((stop, index) => (
              <div
                key={stop.id}
                className="flex items-start justify-between gap-3 rounded-lg border border-border p-3"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm text-muted-foreground">{index + 1}.</span>
                    <span className="text-sm font-medium">{stop.name}</span>
                    {stop.addedAfterDeparture && (
                      <Badge variant="warning">added after departure</Badge>
                    )}
                  </div>
                  {stop.note && <p className="mt-1 text-xs text-muted-foreground">{stop.note}</p>}
                  {stop.addedByName && (
                    <p className="mt-1 text-xs text-muted-foreground">Added by {stop.addedByName}</p>
                  )}
                </div>
                <div className="flex shrink-0 gap-1">
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Move ${stop.name} earlier`}
                    disabled={index === 0 || busy}
                    onClick={() => move(index, -1)}
                  >
                    <ArrowUp className="h-4 w-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Move ${stop.name} later`}
                    disabled={index === stops.length - 1 || busy}
                    onClick={() => move(index, 1)}
                  >
                    <ArrowDown className="h-4 w-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Remove ${stop.name}`}
                    disabled={busy}
                    onClick={() => handleDelete(stop.id, stop.name)}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              </div>
            ))
          )}
        </div>

        <div className="flex flex-col gap-2 border-t border-border pt-3">
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Stop, e.g. Gulberg warehouse"
            // Enter adds the stop: this dialog is used one-handed with a phone
            // against an ear, which is how the request usually arrives.
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void handleAdd();
              }
            }}
          />
          <Input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Note (optional), e.g. collect two pallets"
          />
          <Button
            onClick={handleAdd}
            disabled={!name.trim() || busy}
            loading={addStops.isPending}
            loadingText="Adding…"
          >
            <Plus className="mr-1 h-4 w-4" />
            Add Stop
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
