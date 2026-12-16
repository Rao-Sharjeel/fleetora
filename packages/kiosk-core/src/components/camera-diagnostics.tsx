import { useEffect, useState } from "react";
import { getBuildId } from "../lib/build-info";
import { readCapabilities } from "../lib/camera-controls";

/**
 * What the camera is actually doing, for when the preview is black.
 *
 * A black rectangle has two completely different causes that look identical
 * on the phone: no frames are arriving, or frames are arriving and not being
 * drawn. The first is a camera that was taken away — restarting the stream
 * fixes it. The second is a rendering problem in the WebView, where
 * restarting can never help and the numbers below keep ticking regardless.
 *
 * Without this there is no way to tell them apart from a photograph of a
 * black screen, which is all a remote diagnosis has to work with.
 */
export function CameraDiagnostics({
  stream,
  video,
  stalled,
  onClose,
}: {
  stream: MediaStream | null;
  video: HTMLVideoElement | null;
  stalled: boolean;
  onClose: () => void;
}) {
  const [, tick] = useState(0);
  const [advanced, setAdvanced] = useState(0);
  /** Every camera the browser admits to, so a missing control can be told
   *  apart from the app having opened the wrong lens. */
  const [cameras, setCameras] = useState<string>("…");

  useEffect(() => {
    navigator.mediaDevices
      ?.enumerateDevices?.()
      .then((all) => {
        const video = all.filter((d) => d.kind === "videoinput");
        // Labels are empty until a camera permission has been granted, which
        // by this point it has — an empty label here is itself a finding.
        setCameras(`${video.length}: ${video.map((d) => d.label || "(unlabelled)").join(" | ")}`);
      })
      .catch((err) => setCameras(`failed — ${String(err)}`));
  }, []);

  useEffect(() => {
    let last = -1;
    const timer = window.setInterval(() => {
      const now = video?.currentTime ?? -1;
      if (now !== last && now > 0) setAdvanced((n) => n + 1);
      last = now;
      tick((n) => n + 1);
    }, 500);
    return () => window.clearInterval(timer);
  }, [video]);

  const track = stream?.getVideoTracks()[0] ?? null;
  const settings = track?.getSettings?.() ?? {};
  const caps = readCapabilities(track);
  // The raw object as well as our reading of it: "the browser offers no zoom"
  // and "the browser offers a zoom range we rejected" are different faults
  // with different fixes, and the second is invisible from caps alone.
  const rawCaps = (track?.getCapabilities?.() ?? null) as
    | (Record<string, unknown> & {
        zoom?: { min: number; max: number; step?: number };
        width?: { max?: number };
        height?: { max?: number };
        frameRate?: { max?: number };
      })
    | null;

  const rows: Array<[string, string]> = [
    ["stream", stream ? "present" : "none"],
    ["track", track ? `${track.readyState} muted=${track.muted} enabled=${track.enabled}` : "none"],
    ["device", String(track?.label || "?").slice(0, 28)],
    ["settings", `${settings.width ?? "?"}x${settings.height ?? "?"} @${Math.round(settings.frameRate ?? 0)}fps`],
    ["video el", video ? `${video.videoWidth}x${video.videoHeight} ready=${video.readyState} paused=${video.paused}` : "none"],
    ["frames", `currentTime advanced ${advanced}x`],
    ["app thinks", stalled ? "STALLED" : "healthy"],
    // Why a control is missing. The zoom slider, the torch button and
    // tap-to-focus are each drawn only when the open track says it supports
    // them, so an absent control is a statement about this camera rather
    // than about the build — and from a photograph of the screen the two are
    // indistinguishable. These rows are the difference between "this device
    // has no zoom" and "this device got the wrong build".
    [
      "caps api",
      track?.getCapabilities
        ? rawCaps && Object.keys(rawCaps).length > 0
          ? `present, ${Object.keys(rawCaps).length} keys`
          : "present but empty"
        : "NOT SUPPORTED by this browser",
    ],
    [
      "zoom",
      rawCaps?.zoom
        ? `offered ${rawCaps.zoom.min}–${rawCaps.zoom.max} step ${rawCaps.zoom.step ?? "?"}${
            caps.zoom ? " — slider shown" : " — slider hidden, range is empty"
          }`
        : "not offered by this camera — slider hidden",
    ],
    [
      "torch",
      caps.torch ? "offered" : "not offered",
    ],
    // What this camera could give if asked, against what it was asked for.
    //
    // On a phone with no zoom this is the only lever left that puts more real
    // sensor pixels on the digits, and it is the one number that says whether
    // pulling it would do anything. A camera already at its ceiling has
    // nothing more to give and the answer is to stand closer; a camera
    // streaming 1080p with a 4K ceiling is leaving most of its resolution
    // unused, which on a small guide box is exactly the detail the recogniser
    // is short of.
    [
      "max stream",
      rawCaps?.width?.max
        ? `${rawCaps.width.max}x${rawCaps.height?.max ?? "?"} @${rawCaps.frameRate?.max ?? "?"}fps — asked for 1920x1080`
        : "not reported",
    ],
    ["focus", `${((rawCaps?.focusMode as string[]) ?? []).join(",") || "none"} · tap=${caps.tapToFocus}`],
    ["cameras", cameras],
    ["browser", navigator.userAgent.slice(0, 80)],
    ["build", getBuildId()],
  ];

  return (
    <div className="absolute inset-0 z-10 flex flex-col gap-2 overflow-auto bg-black/90 p-4 text-left">
      <div className="flex items-center justify-between">
        <span className="text-xs font-semibold text-white">Camera diagnostics</span>
        <button type="button" onClick={onClose} className="rounded-md bg-white/15 px-2 py-1 text-xs text-white">
          Close
        </button>
      </div>
      <dl className="flex flex-col gap-1">
        {rows.map(([k, v]) => (
          <div key={k} className="flex gap-2 text-[11px] leading-tight">
            <dt className="w-20 shrink-0 text-kiosk-muted">{k}</dt>
            <dd className="min-w-0 break-words font-mono text-white">{v}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-1 text-[10px] leading-snug text-kiosk-muted">
        If "frames" keeps climbing while the preview is black, the camera is working and the WebView is not drawing
        it — restarting will not help. If it stays still, the camera is not delivering frames.
      </p>
      <p className="text-[10px] leading-snug text-kiosk-muted">
        A missing zoom slider is the "zoom" row above: if it says the camera does not offer zoom, no build will
        bring the slider back on this device — fill the guide box by moving the phone instead.
      </p>
    </div>
  );
}
