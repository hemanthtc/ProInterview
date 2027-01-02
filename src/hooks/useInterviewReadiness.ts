"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { avatarAudioService } from "@/services/avatarAudioService";

type Voice = "Neural voice" | "Browser voice" | "Live video" | "Text only";
type Check = "checking" | "ready" | "failed" | "skipped";
export function useInterviewReadiness(panel = false) {
  const [open, setOpen] = useState(true);
  const [question, setQuestion] = useState<Check>("checking");
  const [camera, setCamera] = useState<Check>(panel ? "skipped" : "checking");
  const [mic, setMic] = useState<Check>("checking");
  const [avatar, setAvatar] = useState<Check>(panel ? "skipped" : "checking");
  const [audio, setAudio] = useState<Check>("checking");
  const [voice, setVoice] = useState<Voice | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [slow, setSlow] = useState(false);
  const [issue, setIssue] = useState("");
  const [level, setLevel] = useState(0);
  const [attempt, retry] = useState(0);
  const [devices, setDevices] = useState(false);
  const [avatarAttempt, setAvatarAttempt] = useState(0);
  const dismissed = useRef(false);
  const release = useRef<(() => void) | null>(null);
  const retryAI = useRef<(() => void) | null>(null);
  const attach = useRef<((stream: MediaStream) => void) | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const connect = useCallback((cb: (s: MediaStream) => void) => {
    attach.current = cb;
    setDevices(true);
  }, []);
  const rendered = useCallback(
    (ok: boolean) => setAvatar(ok ? "ready" : "failed"),
    [],
  );
  const questionReady = useCallback(() => setQuestion("ready"), []);
  const failed = useCallback((again: () => void) => {
    if (dismissed.current) return false;
    retryAI.current = again;
    setQuestion("failed");
    return true;
  }, []);
  const prepare = useCallback(async (kind: Voice) => {
    if (dismissed.current) return;
    setVoice(kind);
    if (kind === "Live video") setAvatar("ready");
    if (kind === "Text only") setAudio("skipped");
    await new Promise<void>((resolve) => {
      release.current?.();
      release.current = resolve;
    });
  }, []);
  const unlock = useCallback(() => {
    try {
      avatarAudioService.unlockAudioContext();
      setAudio(avatarAudioService.playbackReady() ? "ready" : "failed");
    } catch {
      setAudio("failed");
    }
  }, []);
  useEffect(() => {
    if (!open || !devices) return;
    const slowTimer = setTimeout(() => setSlow(true), 20000);
    const tick = () => {
      if (!avatarAudioService.supportsAudio()) setAudio("skipped");
      else unlock();
    };
    tick();
    const timer = setInterval(() => {
      if (avatarAudioService.playbackReady())
        setAudio((prev) => (prev === "skipped" ? prev : "ready"));
    }, 350);
    return () => {
      clearTimeout(slowTimer);
      clearInterval(timer);
    };
  }, [open, unlock, devices]);

  useEffect(() => {
    if (!devices || !open) return;
    let cancelled = false,
      frame = 0;
    let source: MediaStreamAudioSourceNode | undefined;
    let video: HTMLVideoElement | undefined;
    const clean = () => {
      cancelAnimationFrame(frame);
      source?.disconnect();
      if (video) video.srcObject = null;
    };
    async function check() {
      if (cancelled) return;
      setIssue("");
      setMic("checking");
      if (!panel) setCamera("checking");
      stream.current?.getTracks().forEach((t) => t.stop());
      stream.current = null;
      try {
        if (!navigator.mediaDevices?.getUserMedia)
          throw Error("Media access unavailable");
        let s: MediaStream;
        try {
          s = await navigator.mediaDevices.getUserMedia({
            audio: true,
            video: !panel,
          });
        } catch (err) {
          if (panel || cancelled) throw err;
          try {
            s = await navigator.mediaDevices.getUserMedia({ video: true });
          } catch {
            if (cancelled) return;
            s = await navigator.mediaDevices.getUserMedia({ audio: true });
          }
        }
        if (cancelled) {
          s.getTracks().forEach((t) => t.stop());
          return;
        }
        stream.current = s;
        attach.current?.(s);
        const audioTrack = s.getAudioTracks()[0],
          videoTrack = s.getVideoTracks()[0];
        const live = (track?: MediaStreamTrack) =>
          track?.readyState === "live" && track.enabled && !track.muted;
        if (videoTrack) {
          video = document.createElement("video");
          video.muted = true;
          video.playsInline = true;
          video.srcObject = s;
          void video.play().catch(() => {});
        }
        const ctx = avatarAudioService.monitorContext();
        let meter: AnalyserNode | undefined;
        if (ctx && audioTrack) {
          try {
            source = ctx.createMediaStreamSource(s);
            meter = ctx.createAnalyser();
            meter.fftSize = 256;
            source.connect(meter);
          } catch {
            /* permission and track checks still work */
          }
        }
        const samples = new Uint8Array(256),
          start = performance.now();
        let last = -Infinity;
        function observe(now: number) {
          if (cancelled) return;
          if (now - last > 100) {
            last = now;
            const timeout = now - start > 10000;
            const a = live(audioTrack),
              v =
                live(videoTrack) &&
                !!video?.videoWidth &&
                video.readyState >= 2;
            setMic((prev) =>
              prev === "skipped"
                ? prev
                : a
                  ? "ready"
                  : !audioTrack || timeout
                    ? "failed"
                    : "checking",
            );
            if (!panel)
              setCamera((prev) =>
                prev === "skipped"
                  ? prev
                  : v
                    ? "ready"
                    : !videoTrack || timeout
                      ? "failed"
                      : "checking",
              );
            if (meter) {
              meter.getByteTimeDomainData(samples);
              setLevel(
                Math.min(
                  100,
                  Math.max(...samples.map((x) => Math.abs(x - 128))) * 3,
                ),
              );
            }
          }
          frame = requestAnimationFrame(observe);
        }
        observe(start);
      } catch (err) {
        if (cancelled) return;
        setIssue(
          err instanceof DOMException && err.name === "NotAllowedError"
            ? "Allow device access in your browser settings and retry."
            : "Check your devices and close any other app using them.",
        );
        setMic("failed");
        if (!panel) setCamera("failed");
      }
    }
    void Promise.resolve().then(check);
    return () => {
      cancelled = true;
      clean();
      if (panel || !dismissed.current)
        stream.current?.getTracks().forEach((t) => t.stop());
    };
  }, [devices, attempt, open, panel]);

  const checks = {
    camera,
    mic,
    audio,
    avatar,
    question,
    voice: (!voice
      ? "checking"
      : voice === "Text only"
        ? accepted
          ? "skipped"
          : "failed"
        : "ready") as Check,
  };
  const ready = Object.values(checks).every(
    (s) => s === "ready" || s === "skipped",
  );
  const dismiss = useCallback(() => {
    dismissed.current = true;
    setOpen(false);
    release.current?.();
    release.current = null;
  }, []);
  useEffect(() => {
    if (!open || !ready) return;
    const timer = setTimeout(dismiss, 700);
    return () => clearTimeout(timer);
  }, [open, ready, dismiss]);
  useEffect(
    () => () => {
      release.current?.();
      release.current = null;
    },
    [],
  );
  return {
    open,
    ready,
    checks,
    voice,
    level,
    issue,
    slow,
    panel,
    avatarAttempt,
    connect,
    rendered,
    questionReady,
    failed,
    prepare,
    unlock,
    retryDevices: () => retry((n) => n + 1),
    retryAvatar: () => {
      setAvatar("checking");
      setAvatarAttempt((n) => n + 1);
    },
    retryQuestion: () => {
      setQuestion("checking");
      retryAI.current?.();
    },
    skipDevices: () => {
      if (mic === "failed") setMic("skipped");
      if (camera === "failed") setCamera("skipped");
      setIssue("");
    },
    skipAvatar: () => setAvatar("skipped"),
    continueText: () => setAccepted(true),
  };
}
