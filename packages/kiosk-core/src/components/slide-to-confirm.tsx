import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronsRight, Check } from "lucide-react";

interface SlideToConfirmProps {
  /** What the guard is agreeing to. Shown on the track itself, so there is no
   * way to complete the gesture without the sentence being on screen. */
  label: string;
  confirmedLabel?: string;
  onConfirm: () => void;
  disabled?: boolean;
}

/** How far along the track counts as a deliberate confirmation. Not 100%:
 *  a thumb cannot reliably reach the last few pixels of a track that ends at
 *  the screen edge, and a gesture that *feels* unfinishable gets abandoned. */
const COMMIT_FRACTION = 0.9;

/**
 * A slide-to-confirm control, used where a tap would be too cheap.
 *
 * The gate uses this for one thing: a guard personally accepting that they are
 * letting a driver through who is not the one the trip named. That is a
 * statement about their own judgement which lands on a dashboard with their
 * name on it, so it deliberately cannot be produced by a stray touch, by a
 * tablet in a pocket, or by double-tapping through a screen that was expected
 * to be a "Next" button.
 *
 * Pointer events (not touch/mouse pairs) so the same code path serves the
 * gate tablet, an iPhone and a desk mouse; `setPointerCapture` keeps the
 * gesture alive when the finger slides off the track, which on a small screen
 * it very often does.
 */
export function SlideToConfirm({ label, confirmedLabel = "Confirmed", onConfirm, disabled }: SlideToConfirmProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [offset, setOffset] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const startXRef = useRef(0);
  const startOffsetRef = useRef(0);

  const travel = useCallback(() => {
    const track = trackRef.current;
    if (!track) return 0;
    // 56px thumb + 4px of padding either side.
    return Math.max(0, track.clientWidth - 64);
  }, []);

  const end = useCallback(() => {
    setDragging(false);
    const max = travel();
    setOffset((current) => {
      if (max > 0 && current >= max * COMMIT_FRACTION) {
        setConfirmed(true);
        return max;
      }
      // Short of the line: springs back, so an incomplete gesture is visibly
      // an incomplete gesture rather than a half-committed state.
      return 0;
    });
  }, [travel]);

  // Fired from an effect, not from `end`, so React has already committed the
  // confirmed state before the parent navigates away and unmounts this.
  useEffect(() => {
    if (confirmed) onConfirm();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [confirmed]);

  function handleDown(event: React.PointerEvent<HTMLDivElement>) {
    if (disabled || confirmed) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    startXRef.current = event.clientX;
    startOffsetRef.current = offset;
    setDragging(true);
  }

  function handleMove(event: React.PointerEvent<HTMLDivElement>) {
    if (!dragging || confirmed) return;
    const max = travel();
    const next = startOffsetRef.current + (event.clientX - startXRef.current);
    setOffset(Math.min(max, Math.max(0, next)));
  }

  const max = travel();
  const progress = max > 0 ? offset / max : 0;

  return (
    <div
      ref={trackRef}
      className={`relative h-16 w-full select-none overflow-hidden rounded-2xl border ${
        confirmed
          ? "border-kiosk-success/60 bg-kiosk-success/15"
          : "border-kiosk-warning/50 bg-kiosk-warning/10"
      } ${disabled ? "opacity-40" : ""}`}
    >
      {/* Fills in behind the thumb so the gesture reads as "arming" something. */}
      <div
        className="absolute inset-y-0 left-0 bg-kiosk-warning/15 transition-colors"
        style={{ width: `${progress * 100}%` }}
      />
      <p
        className={`pointer-events-none absolute inset-0 flex items-center justify-center px-16 text-center text-sm font-semibold ${
          confirmed ? "text-kiosk-success" : "text-kiosk-warning"
        }`}
        // Fades as the thumb approaches so the text is never trapped under it.
        style={{ opacity: confirmed ? 1 : 1 - progress * 0.85 }}
      >
        {confirmed ? confirmedLabel : label}
      </p>
      <div
        role="button"
        tabIndex={disabled || confirmed ? -1 : 0}
        aria-label={label}
        onPointerDown={handleDown}
        onPointerMove={handleMove}
        onPointerUp={end}
        onPointerCancel={end}
        // Keyboard and assistive-technology route to the same commitment —
        // held open deliberately, because a gate tablet is sometimes driven
        // with an attached keyboard when its touch digitiser fails.
        onKeyDown={(event) => {
          if (disabled || confirmed) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            setOffset(travel());
            setConfirmed(true);
          }
        }}
        style={{ transform: `translateX(${offset}px)`, touchAction: "none" }}
        className={`absolute left-1 top-1 flex h-14 w-14 items-center justify-center rounded-xl text-white ${
          confirmed ? "bg-kiosk-success" : "bg-kiosk-warning"
        } ${dragging ? "" : "transition-transform"}`}
      >
        {confirmed ? <Check className="h-6 w-6" /> : <ChevronsRight className="h-6 w-6" />}
      </div>
    </div>
  );
}
