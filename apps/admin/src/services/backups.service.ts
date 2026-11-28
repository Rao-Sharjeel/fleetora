import { apiGet, apiPost } from "@/lib/api-client";

export type BackupStatus = "running" | "success" | "failed";

export interface DatabaseBackup {
  /** Object key in the backup bucket. Empty for a run that never uploaded. */
  key: string;
  /** When the dump was started, not when the upload landed — that is what
   * someone comparing against "when did we lose data" means. */
  takenAt: string;
  sizeBytes: number | null;
  status: BackupStatus;
  error: string;
  /** Username that asked for it, or "scheduled" for the management command. */
  triggeredBy: string;
  /** Whether the dump is actually in the bucket. False means a run still going
   * or one that failed — neither can be restored from. */
  inBucket: boolean;
}

export interface BackupsResponse {
  /** False when no backup bucket is set on the backend. */
  configured: boolean;
  /** Bucket and prefix the dumps go to. Never any credentials. */
  destination: string;
  backups: DatabaseBackup[];
  /** Why the list is empty, when that isn't simply "none yet". */
  detail: string;
}

export function getBackups(): Promise<BackupsResponse> {
  return apiGet<BackupsResponse>("/backups/");
}

/** Starts a backup. Returns as soon as the dump begins, not when it finishes —
 * the caller polls the list for the outcome. */
export function startBackup(): Promise<{ id: string; status: BackupStatus; startedAt: string }> {
  return apiPost("/backups/");
}
