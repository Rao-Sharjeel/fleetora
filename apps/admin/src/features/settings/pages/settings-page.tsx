import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, CheckCircle2, DatabaseBackup, Loader2 } from "lucide-react";
import { PageHeader } from "@/components/shared/page-header";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { FormField } from "@/components/shared/form-field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  useBackups,
  useSettings,
  useStartBackup,
  useUpdateKioskReleasePassword,
  useUpdateMaintenanceThresholds,
  useUpdateTimezone,
} from "@/features/settings/hooks";
import { useMasterCollection } from "@/features/master-data/hooks";
import { useCan, useIsAdmin } from "@/hooks/use-session";

const THEME_SWATCHES = [
  { label: "Primary (brass)", var: "--primary" },
  { label: "Secondary (steel)", var: "--secondary" },
  { label: "Accent (signal cyan)", var: "--accent" },
  { label: "Background (ink)", var: "--background" },
  { label: "Foreground", var: "--foreground" },
];

/** Stand-in for a wrapped row of badge chips, at assorted chip widths. */
function BadgeRowSkeleton() {
  return (
    <>
      <span className="sr-only" role="status">
        Loading…
      </span>
      {["w-20", "w-28", "w-16", "w-24", "w-32", "w-20"].map((w, i) => (
        <Skeleton key={i} className={`h-6 ${w} rounded-full`} />
      ))}
    </>
  );
}

export function SettingsPage() {
  const { data: purposes = [], isLoading: purposesLoading } = useMasterCollection("vehiclePurposes");
  const { data: departments = [], isLoading: departmentsLoading } = useMasterCollection("departmentMasters");

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Administration / Configuration" description="Company-wide masters, thresholds and theme." />

      <Card>
        <CardHeader>
          <CardTitle>Active Theme</CardTitle>
          <CardDescription>
            Sourced from src/styles/themes/default.css. Ship a new look by adding a themes/&lt;name&gt;.css file with
            the same variable names — no component changes required.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-4">
          {THEME_SWATCHES.map((s) => (
            <div key={s.var} className="flex flex-col items-center gap-2">
              <div
                className="h-12 w-12 rounded-lg border border-border"
                style={{ backgroundColor: `hsl(var(${s.var}))` }}
              />
              <span className="max-w-[6rem] text-center text-xs text-muted-foreground">{s.label}</span>
            </div>
          ))}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Configurable Trip Purposes</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-2">
          {purposesLoading ? (
            <BadgeRowSkeleton />
          ) : (
            purposes.map((p) => (
              <Badge key={p.id} variant="outline" dot={false}>
                {p.name}
              </Badge>
            ))
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Departments</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-2">
          {departmentsLoading ? (
            <BadgeRowSkeleton />
          ) : (
            departments.map((d) => (
              <Badge key={d.id} variant="outline" dot={false}>
                {d.name}
              </Badge>
            ))
          )}
        </CardContent>
      </Card>

      <FleetTimezoneCard />
      <MaintenanceThresholdsCard />
      <KioskDisconnectCard />
      <DatabaseBackupCard />
    </div>
  );
}

/** The fleet's own clock. Recurring trips are stored as wall time ("08:00")
 * and expanded in this zone, so a wrong value here moves every scheduled
 * departure by whole hours — see backend fleet/schedules.py. */
function FleetTimezoneCard() {
  const { data: settings, isLoading } = useSettings();
  const updateTz = useUpdateTimezone();
  const canEdit = useCan()("settings.edit");
  const [timezone, setTimezone] = useState("");

  useEffect(() => {
    if (settings) setTimezone(settings.timezone);
  }, [settings]);

  // Offered from the browser's own tz database rather than a hardcoded list,
  // so it can never fall behind the zones the backend accepts.
  const zones = useMemo(() => {
    const supported = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
    const list = supported ? supported("timeZone") : [];
    return list.length > 0 ? list : ["UTC", Intl.DateTimeFormat().resolvedOptions().timeZone];
  }, []);

  const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const localTime = useMemo(() => {
    if (!timezone) return "";
    try {
      return new Intl.DateTimeFormat(undefined, {
        timeZone: timezone,
        hour: "2-digit",
        minute: "2-digit",
        weekday: "short",
      }).format(new Date());
    } catch {
      return "";
    }
  }, [timezone]);

  async function handleSave() {
    try {
      await updateTz.mutateAsync(timezone);
      toast.success("Fleet timezone updated.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update the timezone.");
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Fleet Timezone</CardTitle>
        <CardDescription>
          The clock recurring trips are written against. “Every weekday at 08:00” means 08:00 here.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {isLoading ? (
          <Skeleton className="h-9 w-72" />
        ) : (
          <>
            <div className="grid gap-4 sm:max-w-md">
              <FormField label="Timezone">
                <Select value={timezone} onValueChange={setTimezone} disabled={!canEdit}>
                  <SelectTrigger>
                    <SelectValue placeholder="Select timezone" />
                  </SelectTrigger>
                  <SelectContent className="max-h-72">
                    {zones.map((zone) => (
                      <SelectItem key={zone} value={zone}>
                        {zone}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </FormField>
            </div>
            {localTime && (
              <p className="text-sm text-muted-foreground">
                It is currently <span className="font-tabular font-medium text-foreground">{localTime}</span> there.
                {timezone !== browserZone && ` Your own device is on ${browserZone}.`}
              </p>
            )}
            {canEdit && (
              <div>
                <Button
                  onClick={handleSave}
                  disabled={!timezone || timezone === settings?.timezone}
                  loading={updateTz.isPending}
                  loadingText="Saving…"
                >
                  Save Timezone
                </Button>
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

function MaintenanceThresholdsCard() {
  const { data: settings, isLoading } = useSettings();
  const updateThresholds = useUpdateMaintenanceThresholds();
  const canEdit = useCan()("settings.edit");
  const [dueSoonKm, setDueSoonKm] = useState("");
  const [urgentKm, setUrgentKm] = useState("");

  useEffect(() => {
    if (!settings) return;
    setDueSoonKm(String(settings.maintenanceThresholds.dueSoonKm));
    setUrgentKm(String(settings.maintenanceThresholds.urgentKm));
  }, [settings]);

  const dueSoonValue = Number(dueSoonKm);
  const urgentValue = Number(urgentKm);
  const isValid = dueSoonKm !== "" && urgentKm !== "" && dueSoonValue > urgentValue && urgentValue >= 0;

  async function handleSave() {
    if (!isValid) {
      toast.error("Due Soon threshold must be greater than the Urgent threshold.");
      return;
    }
    try {
      await updateThresholds.mutateAsync({ dueSoonKm: dueSoonValue, urgentKm: urgentValue });
      toast.success("Maintenance alert thresholds updated.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update thresholds.");
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Maintenance Alert Thresholds</CardTitle>
        <CardDescription>Remaining KM at which a vehicle's maintenance status changes on the Maintenance page.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {isLoading ? (
          <div aria-busy className="flex flex-col gap-4">
            <span className="sr-only" role="status">
              Loading settings…
            </span>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i} className="flex flex-col gap-2 rounded-lg border border-border p-3">
                  <Skeleton className="h-3 w-16" />
                  <Skeleton className="h-4 w-28" />
                </div>
              ))}
            </div>
            <div className="grid gap-4 sm:max-w-md sm:grid-cols-2">
              {Array.from({ length: 2 }).map((_, i) => (
                <div key={i} className="flex flex-col gap-2">
                  <Skeleton className="h-3 w-40" />
                  <Skeleton className="h-9 w-full" />
                </div>
              ))}
            </div>
            <Skeleton className="h-9 w-36" />
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
              <ThresholdRow label="Normal" value={`> ${dueSoonKm || "—"} KM remaining`} />
              <ThresholdRow label="Due Soon" value={`${urgentKm || "—"}–${dueSoonKm || "—"} KM`} />
              <ThresholdRow label="Urgent" value={`< ${urgentKm || "—"} KM`} />
              <ThresholdRow label="Overdue" value="Interval exceeded" />
            </div>
            <div className="grid gap-4 sm:grid-cols-2 sm:max-w-md">
              <FormField label="Due Soon threshold (KM remaining)">
                <Input type="number" min={0} disabled={!canEdit} value={dueSoonKm} onChange={(e) => setDueSoonKm(e.target.value)} />
              </FormField>
              <FormField label="Urgent threshold (KM remaining)">
                <Input type="number" min={0} disabled={!canEdit} value={urgentKm} onChange={(e) => setUrgentKm(e.target.value)} />
              </FormField>
            </div>
            {canEdit && (
            <div>
              <Button
                onClick={handleSave}
                disabled={!isValid}
                loading={updateThresholds.isPending}
                loadingText="Saving…"
              >
                Save Thresholds
              </Button>
            </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

function ThresholdRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border border-border p-3">
      <p className="font-medium">{label}</p>
      <p className="text-muted-foreground">{value}</p>
    </div>
  );
}

/**
 * The password a kiosk must present to unpair itself from this fleet.
 *
 * Phones move — reassigned, replaced, a guard leaves — and without this the
 * only way to free a device key is an administrator at this console, while
 * the phone goes on recording as whatever device it was issued as. The
 * password is what stops the guard holding it doing the same thing casually.
 *
 * Stored hashed and never served back, so this can only report whether one
 * exists, never show it. Leaving it unset means no device can disconnect
 * itself at all — the safe default, rather than one that reads as "no
 * password needed".
 */
function KioskDisconnectCard() {
  const { data: settings, isLoading } = useSettings();
  const updatePassword = useUpdateKioskReleasePassword();
  const canEdit = useCan()("settings.edit");
  const [password, setPassword] = useState("");

  const isSet = settings?.kioskReleasePasswordSet ?? false;

  async function handleSave() {
    if (password.length < 4) {
      toast.error("Use at least 4 characters.");
      return;
    }
    try {
      await updatePassword.mutateAsync(password);
      setPassword("");
      toast.success(isSet ? "Disconnect password changed." : "Disconnect password set.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save the password.");
    }
  }

  async function handleClear() {
    if (!window.confirm("Remove the password? No kiosk will be able to disconnect itself until a new one is set.")) {
      return;
    }
    try {
      await updatePassword.mutateAsync("");
      setPassword("");
      toast.success("Disconnect password removed.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to remove the password.");
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Kiosk Disconnect Password</CardTitle>
        <CardDescription>
          Required on a gate device before it can unpair itself. Its key is not revoked — the same key can be paired
          again afterwards, on that phone or another.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {isLoading ? (
          <div aria-busy className="flex flex-col gap-4">
            <span className="sr-only" role="status">
              Loading settings…
            </span>
            <Skeleton className="h-4 w-56" />
            <Skeleton className="h-9 w-full sm:max-w-sm" />
            <Skeleton className="h-9 w-36" />
          </div>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">
              {isSet
                ? "A password is set. Enter a new one to replace it."
                : "No password is set, so no kiosk can disconnect itself."}
            </p>
            <div className="sm:max-w-sm">
              <FormField label={isSet ? "New password" : "Password"}>
                <Input
                  type="password"
                  autoComplete="new-password"
                  disabled={!canEdit}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="At least 4 characters"
                />
              </FormField>
            </div>
            {canEdit && (
              <div className="flex flex-wrap gap-2">
                <Button
                  onClick={handleSave}
                  disabled={password.length < 4}
                  loading={updatePassword.isPending}
                  loadingText="Saving…"
                >
                  {isSet ? "Change Password" : "Set Password"}
                </Button>
                {isSet && (
                  <Button variant="outline" onClick={handleClear} disabled={updatePassword.isPending}>
                    Remove
                  </Button>
                )}
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

/** Bytes as something a person reads at a glance. */
function formatSize(bytes: number | null): string {
  if (bytes === null || bytes === undefined) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

/** An absolute local timestamp plus how long ago, because both questions get
 * asked of a backup list: "is there a recent one" and "which one is from
 * before the thing that went wrong". */
function formatTaken(iso: string): { absolute: string; relative: string } {
  const date = new Date(iso);
  const absolute = date.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  const minutes = Math.round((Date.now() - date.getTime()) / 60000);
  if (minutes < 1) return { absolute, relative: "just now" };
  if (minutes < 60) return { absolute, relative: `${minutes} min ago` };
  const hours = Math.round(minutes / 60);
  if (hours < 48) return { absolute, relative: `${hours} h ago` };
  return { absolute, relative: `${Math.round(hours / 24)} days ago` };
}

/**
 * Taking a dump of the database and keeping it off this machine.
 *
 * The droplet is a single point of failure for everything: the database, the
 * app, the uploads. This is the one screen that does something about that —
 * `pg_dump` to Backblaze B2, which is where the vehicle photos already live.
 *
 * Admin-only, matching the API, and for the same reasons: a dump covers every
 * tenant's schema, and it is heavy work on a two-worker droplet. There is
 * deliberately nothing here that downloads a dump — the list is names, sizes
 * and times, and restoring is done by an operator holding the bucket's own
 * credentials, not through a tenant's console.
 */
function DatabaseBackupCard() {
  const isAdmin = useIsAdmin();
  const { data, isLoading, isError, error } = useBackups();
  const start = useStartBackup();

  // Not merely hidden from non-admins in the UI: the endpoint refuses them, so
  // rendering the card would only show a permanently failing panel.
  if (!isAdmin) return null;

  const backups = data?.backups ?? [];
  const running = backups.some((b) => b.status === "running") || start.isPending;
  const latestGood = backups.find((b) => b.inBucket);

  async function handleBackup() {
    try {
      await start.mutateAsync();
      toast.success("Backup started. It will appear below when it finishes.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not start the backup.");
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <DatabaseBackup className="h-4 w-4" /> Database Backups
        </CardTitle>
        <CardDescription>
          A full dump of the database, uploaded to Backblaze B2 so it survives the loss of this server.
          {data?.destination ? ` Stored in ${data.destination}.` : ""}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {isLoading ? (
          <div aria-busy className="flex flex-col gap-3">
            <span className="sr-only" role="status">
              Loading backups…
            </span>
            <Skeleton className="h-9 w-40" />
            {Array.from({ length: 3 }).map((_, i) => (
              <Skeleton key={i} className="h-10 w-full" />
            ))}
          </div>
        ) : isError ? (
          <p className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
            {error instanceof Error ? error.message : "Could not load the backup list."}
          </p>
        ) : !data?.configured ? (
          // Being explicit about this rather than showing an empty list: "no
          // backups yet" and "backups were never switched on" look identical
          // and mean very different things when the server is gone.
          <p className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
            {data?.detail || "Backups are not configured on the server."}
          </p>
        ) : (
          <>
            {data.detail && (
              <p className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
                {data.detail}
              </p>
            )}

            <div className="flex flex-wrap items-center gap-3">
              <Button onClick={handleBackup} disabled={running} loading={running} loadingText="Backing up…">
                Back Up Now
              </Button>
              {latestGood ? (
                <span className="flex items-center gap-1.5 text-sm text-muted-foreground">
                  <CheckCircle2 className="h-4 w-4 text-success" />
                  Last backup {formatTaken(latestGood.takenAt).relative}
                </span>
              ) : (
                <span className="text-sm text-muted-foreground">No backup has been stored yet.</span>
              )}
            </div>

            {running && (
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                Dumping the database and uploading it. This keeps running if you leave the page.
              </p>
            )}

            {backups.length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border text-left text-xs uppercase text-muted-foreground">
                      <th className="py-2 pr-4 font-medium">Taken</th>
                      <th className="py-2 pr-4 font-medium">Size</th>
                      <th className="py-2 pr-4 font-medium">By</th>
                      <th className="py-2 font-medium">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {backups.map((backup, i) => {
                      const taken = formatTaken(backup.takenAt);
                      return (
                        <tr key={backup.key || `run-${i}`} className="border-b border-border/50 last:border-0">
                          <td className="py-2 pr-4 align-top">
                            <span className="block">{taken.absolute}</span>
                            <span className="block text-xs text-muted-foreground">{taken.relative}</span>
                          </td>
                          <td className="py-2 pr-4 align-top tabular-nums">{formatSize(backup.sizeBytes)}</td>
                          <td className="py-2 pr-4 align-top text-muted-foreground">{backup.triggeredBy || "—"}</td>
                          <td className="py-2 align-top">
                            {backup.status === "success" ? (
                              <Badge variant="success" dot={false}>
                                Stored
                              </Badge>
                            ) : backup.status === "running" ? (
                              <Badge variant="muted" dot={false}>
                                Running…
                              </Badge>
                            ) : (
                              <div>
                                <Badge variant="destructive" dot={false}>
                                  Failed
                                </Badge>
                                {backup.error && (
                                  <p className="mt-1 max-w-md text-xs text-muted-foreground">{backup.error}</p>
                                )}
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            <p className="text-xs text-muted-foreground">
              Dumps are in PostgreSQL's custom format, restored with <code>pg_restore</code>. They are not downloadable
              from here — a dump holds every tenant's data, so restoring is done with the bucket's own credentials.
            </p>
          </>
        )}
      </CardContent>
    </Card>
  );
}
