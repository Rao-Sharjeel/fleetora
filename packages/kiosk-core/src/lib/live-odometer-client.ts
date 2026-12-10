/**
 * Creates the live-reading worker.
 *
 * A factory rather than each caller writing `new Worker(new URL(...))`,
 * because the URL has to be resolved relative to *this* module for a bundler
 * to find and fingerprint the worker. A caller in another package cannot spell
 * that path, and a bare specifier inside `new URL` does not resolve at all —
 * so without this the gate app and the lab would each need their own copy of
 * the worker, which is exactly the duplication that would let the number on
 * screen drift from the number that gets recorded.
 */
export function createLiveOdometerWorker(): Worker {
  return new Worker(new URL("./live-odometer-worker.ts", import.meta.url), { type: "module" });
}
