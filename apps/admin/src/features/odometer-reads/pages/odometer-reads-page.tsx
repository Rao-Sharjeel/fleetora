import { useState } from "react";
import { Camera, ExternalLink } from "lucide-react";
import { PageHeader } from "@/components/shared/page-header";
import { EmptyState } from "@/components/shared/empty-state";
import { CardGridSkeleton } from "@/components/shared/card-grid-skeleton";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useOdometerReads } from "@/features/odometer-reads/hooks";
import { formatDateTime, formatKm } from "@/lib/formatters";
import type { OdometerRead, OdometerReadOutcome } from "@/types";

const STAGE_LABEL: Record<OdometerRead["stage"], string> = {
  gate_out: "Gate-Out",
  gate_in: "Gate-In",
  fuel: "Fuel Entry",
};

/** What each outcome means, in the words someone looking for a problem would
 * use. "Declined" and "rejected" sound alike and are opposites: one is the
 * reader failing, the other is the reader working and the answer being
 * refused. */
const OUTCOME: Record<OdometerReadOutcome, { label: string; variant: "success" | "warning" | "destructive" | "muted" }> =
  {
    confident: { label: "Read", variant: "success" },
    unsure: { label: "Read, unsure", variant: "warning" },
    rejected: { label: "Refused as implausible", variant: "warning" },
    declined: { label: "Couldn't read", variant: "destructive" },
  };

/**
 * Every odometer photo the gate phones took, with what was read from it.
 *
 * Two questions get asked here, and they want different tabs. "Is this
 * reading right" is answered by finding the capture and looking at the
 * picture. "Why does this gate keep failing" is answered by the captures
 * nothing could be read from — which is why those get a tab of their own
 * rather than being buried among the successes.
 */
export function OdometerReadsPage() {
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Odo Reading Photos"
        description="Every odometer photo taken at a gate, and the reading it produced."
      />
      <Tabs defaultValue="all">
        <TabsList>
          <TabsTrigger value="all">All captures</TabsTrigger>
          <TabsTrigger value="declined">Couldn't read</TabsTrigger>
          <TabsTrigger value="rejected">Refused</TabsTrigger>
        </TabsList>
        <TabsContent value="all">
          <ReadList />
        </TabsContent>
        <TabsContent value="declined">
          <ReadList outcome="declined" />
        </TabsContent>
        <TabsContent value="rejected">
          <ReadList outcome="rejected" />
        </TabsContent>
      </Tabs>
    </div>
  );
}

function ReadList({ outcome }: { outcome?: OdometerReadOutcome }) {
  const { data: reads = [], isLoading } = useOdometerReads(outcome ? { outcome } : {});

  if (isLoading) return <CardGridSkeleton count={4} lines={3} />;
  if (reads.length === 0) {
    return (
      <EmptyState
        icon={Camera}
        title={
          outcome === "declined"
            ? "No captures have failed to read."
            : outcome === "rejected"
              ? "No readings have been refused."
              : "No odometer photos yet."
        }
        description={
          outcome
            ? undefined
            : "Photos appear here as guards capture odometers at the gate."
        }
      />
    );
  }

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      {reads.map((read) => (
        <ReadCard key={read.id} read={read} />
      ))}
    </div>
  );
}

function ReadCard({ read }: { read: OdometerRead }) {
  const [zoomed, setZoomed] = useState(false);
  const outcome = OUTCOME[read.outcome];

  return (
    <Card>
      <CardContent className="flex flex-col gap-3 p-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="font-semibold">
              {read.reading === null || read.reading === undefined ? (
                <span className="text-muted-foreground">No reading</span>
              ) : (
                formatKm(read.reading)
              )}
            </p>
            <p className="text-sm text-muted-foreground">
              {read.registrationNumber} · {STAGE_LABEL[read.stage]} · {formatDateTime(read.capturedAt)}
            </p>
          </div>
          <Badge variant={outcome.variant} dot={false}>
            {outcome.label}
          </Badge>
        </div>

        {read.photoUrl ? (
          <>
            {/* The picture is the point of this screen, so it opens to full
                size in place — judging whether a capture was sharp enough is
                impossible at card size. */}
            <button type="button" onClick={() => setZoomed(true)} className="group relative block">
              <img
                src={read.photoUrl}
                alt={`Odometer capture for ${read.registrationNumber}`}
                loading="lazy"
                className="max-h-64 w-full rounded-lg border border-border bg-muted object-contain"
              />
              <span className="absolute right-2 top-2 flex items-center gap-1 rounded-md bg-background/80 px-2 py-1 text-xs text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100">
                <ExternalLink className="h-3 w-3" /> Full size
              </span>
            </button>
            {zoomed && (
              <div
                role="presentation"
                onClick={() => setZoomed(false)}
                className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
              >
                <img
                  src={read.photoUrl}
                  alt={`Odometer capture for ${read.registrationNumber}, full size`}
                  className="max-h-full max-w-full object-contain"
                />
              </div>
            )}
          </>
        ) : (
          <p className="text-sm text-muted-foreground">No photo was stored.</p>
        )}

        <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground">
          <span>{read.deviceName || "Unknown phone"}</span>
          {read.attempt > 1 && <span>Attempt {read.attempt}</span>}
          {read.confidence !== null && read.confidence !== undefined && (
            <span>{Math.round(read.confidence * 100)}% confidence</span>
          )}
          {read.durationMs !== null && read.durationMs !== undefined && (
            <span>{(read.durationMs / 1000).toFixed(1)}s to read</span>
          )}
          {read.reader === "server" && <span>Read on the server</span>}
          {read.guardName && <span>{read.guardName}</span>}
        </div>
      </CardContent>
    </Card>
  );
}
