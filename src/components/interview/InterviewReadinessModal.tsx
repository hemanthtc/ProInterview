"use client";
import { useEffect, useRef } from "react";
import type { useInterviewReadiness } from "@/hooks/useInterviewReadiness";
type Readiness = ReturnType<typeof useInterviewReadiness>;
export function InterviewReadinessModal({
  readiness: r,
}: {
  readiness: Readiness;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current;
    if (!node || !r.open) return;
    node.showModal();
    return () => node.close();
  }, [r.open]);
  if (!r.open) return null;
  const labels = {
    camera: "Camera preview",
    mic: "Microphone",
    audio: "Audio playback",
    avatar: "Interviewer avatar",
    question: "First question",
    voice:
      r.voice === "Text only"
        ? "Voice unavailable"
        : r.voice || "Interviewer voice",
  };
  const actions =
    "rounded-lg border border-white/25 px-3 py-2 text-sm hover:bg-white/10";
  const devices = r.checks.camera === "failed" || r.checks.mic === "failed";
  return (
    <dialog
      ref={dialog}
      aria-labelledby="room-checks"
      onCancel={(e) => e.preventDefault()}
      className="fixed inset-0 m-auto w-[min(92vw,420px)] max-h-[90dvh] overflow-y-auto rounded-3xl bg-slate-950 text-white border border-white/15 p-6 shadow-2xl backdrop:bg-slate-950/75 backdrop:backdrop-blur-sm"
    >
      <p className="text-xs font-semibold tracking-widest uppercase text-cyan-300">
        ProInterview
      </p>
      <h2 id="room-checks" className="mt-2 text-xl font-semibold">
        {r.ready ? "Ready to begin" : "Preparing your interview"}
      </h2>
      <p className="text-sm mt-2 text-slate-300">
        The interview starts automatically when the checks finish.
      </p>
      <ul aria-live="polite" className="my-4 divide-y divide-white/10">
        {(Object.keys(labels) as Array<keyof typeof labels>).map((k) => {
          if (r.panel && (k === "camera" || k === "avatar")) return null;
          const state = r.checks[k];
          return (
            <li key={k} className="flex items-center gap-2 py-3 text-sm">
              {labels[k]}
              {k === "mic" && state === "ready" && (
                <span
                  aria-hidden
                  className="w-12 h-1 rounded bg-white/20 overflow-hidden"
                >
                  <span
                    className="block h-full bg-cyan-300"
                    style={{ width: r.level + "%" }}
                  />
                </span>
              )}
              <span
                className={
                  "ml-auto text-xs " +
                  (state === "failed"
                    ? "text-amber-300"
                    : state === "ready"
                      ? "text-emerald-300"
                      : "text-slate-300")
                }
              >
                {
                  {
                    checking: "Checking…",
                    ready: "✓ Ready",
                    failed: "Needs attention",
                    skipped: "Skipped",
                  }[state]
                }
              </span>
            </li>
          );
        })}
      </ul>
      {r.slow && !r.ready && (
        <p className="mb-3 text-sm text-slate-300">
          Still preparing. Check for a browser permission prompt.
        </p>
      )}
      {r.checks.question === "failed" && (
        <p role="alert" className="mb-3 text-sm text-amber-200">
          The interviewer couldn’t load the first question. Check your
          connection and account access, then retry.
        </p>
      )}
      {devices && (
        <p className="mb-3 text-sm text-amber-200">
          {r.issue || "Check that your devices are enabled and available."}
        </p>
      )}
      <div className="flex gap-2 flex-wrap">
        {devices && (
          <>
            <button className={actions} onClick={r.retryDevices}>
              Retry devices
            </button>
            <button className={actions} onClick={r.skipDevices}>
              {r.panel
                ? "Use typed answers"
                : "Continue without unavailable devices"}
            </button>
          </>
        )}
        {r.checks.audio === "failed" && (
          <button className={actions} onClick={r.unlock}>
            Enable audio
          </button>
        )}
        {r.checks.question === "failed" && (
          <button className={actions} onClick={r.retryQuestion}>
            Retry question
          </button>
        )}
        {(r.checks.avatar === "failed" ||
          (r.slow && r.checks.avatar === "checking")) && (
          <>
            <button className={actions} onClick={r.retryAvatar}>
              Reload avatar
            </button>
            <button className={actions} onClick={r.skipAvatar}>
              Continue without avatar
            </button>
          </>
        )}
        {r.checks.voice === "failed" && (
          <button className={actions} onClick={r.continueText}>
            Use text only
          </button>
        )}
      </div>
      <button
        type="button"
        className="mt-4 inline-block text-sm text-slate-300 underline underline-offset-4"
        onClick={() => window.location.assign("/")}
      >
        Leave interview
      </button>
    </dialog>
  );
}
