/**
 * The fleet's wall clock. This deployment runs in Pakistan only, so every
 * schedule-derived time on the calendar is a Pakistan time — mirror of the
 * backend's `common.models.FLEET_TIMEZONE`. Change both together if the
 * deployment ever moves.
 */
export const FLEET_TIMEZONE = "Asia/Karachi";

const HHMM = new Intl.DateTimeFormat("en-GB", {
  timeZone: FLEET_TIMEZONE,
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

/**
 * An ISO instant rendered as "HH:mm" in the fleet's own zone, not the viewer's.
 *
 * A recurring departure is defined in fleet wall time ("17:00"), and the API
 * sends back the instant that stands for. Formatting that instant with the
 * browser's zone (as plain date-fns `format` does) only reads right when the
 * device happens to be on Pakistan time; off it, a 17:00 departure shows as
 * 22:00 or 12:00. Pinning the zone here makes the calendar agree with the
 * schedule everywhere, on any machine.
 */
export function formatFleetTime(iso: string | null | undefined, fallback = "—"): string {
  if (!iso) return fallback;
  const instant = new Date(iso);
  if (Number.isNaN(instant.getTime())) return fallback;
  return HHMM.format(instant);
}
