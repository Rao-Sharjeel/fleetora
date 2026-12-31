import type { ReactNode } from "react";
import { Label } from "@/components/ui/label";

export function FormField({
  label,
  error,
  /** A short note under the control — for a field whose empty state means
   * something ("leave blank while the hire is still running") rather than
   * simply being unfilled. */
  hint,
  children,
}: {
  label: string;
  error?: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label>{label}</Label>
      {children}
      {error ? (
        <span className="text-xs text-destructive">{error}</span>
      ) : (
        hint && <span className="text-xs text-muted-foreground">{hint}</span>
      )}
    </div>
  );
}
