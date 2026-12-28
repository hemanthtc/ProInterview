/**
 * Audio Playback and Viseme Synchronization Service.
 * Decodes Base64 WAV audio via Web Audio API, analyzes live RMS energy,
 * and synchronizes viseme cues precisely with audio playback for 3D digital human lip sync.
 */

import { resolveSyncedVisemes, type LiveLipSyncState } from "@/utils/lipSync";

export interface VisemeCue {
    viseme: string;
    time: number;
    intensity: number;
}

export interface PlaybackResult {
    status: "completed" | "cancelled" | "error";
    error?: string;
    visemeSource?: "engine" | "text_fallback" | "silence";
}

const MIN_AUDIO_BYTES = 44;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Validates and decodes a base64 audio payload (supports optional data URI prefix).
 */
export function validateAudioBase64(
    audioBase64: unknown
): { ok: true; bytes: Uint8Array } | { ok: false; error: string } {
    if (typeof audioBase64 !== "string") {
        return { ok: false, error: "Audio payload must be a base64 string" };
    }

    let cleaned = audioBase64.trim();
    if (!cleaned) {
        return { ok: false, error: "Audio payload is empty" };
    }

    const commaIdx = cleaned.indexOf(",");
    if (cleaned.startsWith("data:") && commaIdx !== -1) {
        cleaned = cleaned.slice(commaIdx + 1).trim();
    }

    cleaned = cleaned.replace(/\s+/g, "");
    if (!cleaned || cleaned.length % 4 !== 0 || !BASE64_PATTERN.test(cleaned)) {
        return { ok: false, error: "Audio payload is not valid base64" };
    }

    try {
        const binaryStr = atob(cleaned);
        const len = binaryStr.length;
        if (len < MIN_AUDIO_BYTES) {
            return { ok: false, error: `Audio payload too small (${len} bytes)` };
        }
        const bytes = new Uint8Array(len);
        for (let i = 0; i < len; i++) {
            bytes[i] = binaryStr.charCodeAt(i);
        }
        return { ok: true, bytes };
    } catch (err) {
        return {
            ok: false,
            error: err instanceof Error ? `Base64 decode failed: ${err.message}` : "Base64 decode failed",
        };
    }
}

export class AvatarAudioService {
    private audioCtx: AudioContext | null = null;
    private currentSource: AudioBufferSourceNode | null = null;
    private analyser: AnalyserNode | null = null;
    private animFrameId: number | null = null;
    private isPlaying = false;
    private playbackId = 0;
    private activeResolve: ((result: PlaybackResult) => void) | null = null;
    private visibilityHandler: (() => void) | null = null;
    private stateChangeHandler: (() => void) | null = null;

    /**
     * Zero-re-render mutable lip-sync state read directly by RealisticHumanRenderer's
     * 60 FPS WebGL loop so mouth movement has zero React-render lag.
     */
    public readonly liveLipSync: LiveLipSyncState = {
        active: false,
        viseme: "sil",
        intensity: 0,
        energy: 0,
    };

    private resetLiveLipSync(): void {
        this.liveLipSync.active = false;
        this.liveLipSync.viseme = "sil";
        this.liveLipSync.intensity = 0;
        this.liveLipSync.energy = 0;
    }

    private attachLifecycleListeners(ctx: AudioContext): void {
        if (typeof document !== "undefined" && !this.visibilityHandler) {
            this.visibilityHandler = () => {
                if (document.visibilityState === "visible" && this.isPlaying && this.audioCtx?.state === "suspended") {
                    this.audioCtx.resume().catch(() => {});
                }
            };
            document.addEventListener("visibilitychange", this.visibilityHandler);
        }

        if (!this.stateChangeHandler && typeof ctx.addEventListener === "function") {
            this.stateChangeHandler = () => {
                if (!this.isPlaying) return;
                if (ctx.state === "suspended" && (typeof document === "undefined" || document.visibilityState === "visible")) {
                    ctx.resume().catch(() => {});
                }
            };
            ctx.addEventListener("statechange", this.stateChangeHandler);
        }
    }

    private getAudioContext(): AudioContext | null {
        if (typeof window === "undefined") return null;
        if (!this.audioCtx) {
            const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
            if (!AudioCtx) return null;
            this.audioCtx = new AudioCtx();
            this.attachLifecycleListeners(this.audioCtx);
        }
        if (this.audioCtx.state === "suspended") {
            this.audioCtx.resume().catch(() => {});
        }
        return this.audioCtx;
    }

    /**
     * Actively unlocks / resumes the AudioContext on user interaction (resolves HTTPS autoplay policy).
     */
    unlockAudioContext(): void {
        const ctx = this.getAudioContext();
        if (ctx && ctx.state === "suspended") {
            ctx.resume().catch(() => {});
        }
    }

    /**
     * Check if speech audio is currently playing.
     */
    isAudioPlaying(): boolean {
        return this.isPlaying;
    }

    private cleanupSource(): void {
        if (this.animFrameId !== null) {
            cancelAnimationFrame(this.animFrameId);
            this.animFrameId = null;
        }
        if (this.currentSource) {
            this.currentSource.onended = null;
            try {
                this.currentSource.stop();
            } catch {}
            try {
                this.currentSource.disconnect();
            } catch {}
            this.currentSource = null;
        }
        this.analyser = null;
    }

    /**
     * Play base64 WAV/audio payload and dispatch time-synchronized visemes.
     * Returns a structured PlaybackResult so callers can distinguish completed,
     * cancelled, and failed playback (enabling clean fallback on decode/playback errors).
     */
    async playSpeechWithVisemes(
        audioBase64: string,
        visemes: VisemeCue[],
        onVisemeChange: (viseme: string, intensity: number) => void,
        onPlaybackEnded: () => void,
        onEnergyChange?: (energy: number) => void,
        spokenText?: string
    ): Promise<PlaybackResult> {
        this.stopPlayback();
        const myPlaybackId = ++this.playbackId;

        const finishInvalid = (error: string): PlaybackResult => {
            if (myPlaybackId === this.playbackId) {
                this.resetLiveLipSync();
            }
            onVisemeChange("sil", 0);
            onPlaybackEnded();
            return { status: "error", error };
        };

        if (typeof window === "undefined") {
            return finishInvalid("Audio playback unavailable outside browser");
        }

        const validation = validateAudioBase64(audioBase64);
        if (!validation.ok) {
            return finishInvalid(validation.error);
        }

        const ctx = this.getAudioContext();
        if (!ctx) {
            return finishInvalid("Web Audio API is unavailable");
        }

        if (ctx.state === "suspended") {
            try {
                await ctx.resume();
            } catch {
                // Continue; browser may still permit decode and fail cleanly on play if blocked
            }
        }

        if (myPlaybackId !== this.playbackId) {
            return { status: "cancelled" };
        }

        let audioBuffer: AudioBuffer;
        try {
            audioBuffer = await ctx.decodeAudioData(validation.bytes.buffer.slice(0) as ArrayBuffer);
        } catch (err) {
            if (myPlaybackId !== this.playbackId) {
                return { status: "cancelled" };
            }
            const msg = err instanceof Error ? err.message : "Failed to decode audio buffer";
            console.error("[AvatarAudioService] Audio decode error:", msg);
            return finishInvalid(msg);
        }

        if (myPlaybackId !== this.playbackId) {
            return { status: "cancelled" };
        }

        if (!audioBuffer || audioBuffer.length === 0 || audioBuffer.duration <= 0 || audioBuffer.numberOfChannels <= 0) {
            return finishInvalid("Decoded audio buffer is empty");
        }

        try {
            const samples = audioBuffer.getChannelData(0);
            const sampleRate = audioBuffer.sampleRate;

            // Prefer valid engine-provided timestamps (RMS-gated); fall back to text estimates only when unavailable
            const { cues: syncedVisemes, source: visemeSource } = resolveSyncedVisemes({
                text: spokenText,
                engineVisemes: visemes,
                samples,
                sampleRate,
            });

            const source = ctx.createBufferSource();
            source.buffer = audioBuffer;

            const analyser = ctx.createAnalyser();
            analyser.fftSize = 512;
            analyser.smoothingTimeConstant = 0.2;

            source.connect(analyser);
            analyser.connect(ctx.destination);

            this.currentSource = source;
            this.analyser = analyser;
            this.isPlaying = true;
            this.liveLipSync.active = true;

            const energyData = new Float32Array(analyser.fftSize);
            let lastViseme = "sil";
            let lastIntensity = 0;

            // Trim excessive dead silence at the end of a chunk so multi-chunk speech stays tight
            let effectiveDuration = audioBuffer.duration;
            const tailThreshold = 0.01;
            let lastLoud = samples.length - 1;
            while (lastLoud > 0 && Math.abs(samples[lastLoud]) < tailThreshold) {
                lastLoud--;
            }
            const naturalEnd = lastLoud / sampleRate + 0.08;
            if (naturalEnd > 0.15 && naturalEnd < effectiveDuration) {
                effectiveDuration = naturalEnd;
            }

            return await new Promise<PlaybackResult>((resolve) => {
                let settled = false;

                const settle = (result: PlaybackResult, notifyEnded: boolean) => {
                    if (settled) return;
                    settled = true;
                    if (this.activeResolve === cancelActive) {
                        this.activeResolve = null;
                    }
                    if (myPlaybackId === this.playbackId) {
                        this.isPlaying = false;
                        this.resetLiveLipSync();
                        this.cleanupSource();
                    }
                    if (notifyEnded) {
                        onVisemeChange("sil", 0);
                        onPlaybackEnded();
                    }
                    resolve(result);
                };

                const cancelActive = (res: PlaybackResult) => {
                    settle(res, false);
                };
                this.activeResolve = cancelActive;

                // High-frequency synchronization loop driven by AudioContext.currentTime
                const startTime = ctx.currentTime;

                const checkVisemes = () => {
                    if (!this.isPlaying || myPlaybackId !== this.playbackId || settled) {
                        this.animFrameId = null;
                        return;
                    }

                    // Keep mouth neutral while AudioContext is suspended (e.g., background tab)
                    if (ctx.state === "suspended") {
                        this.liveLipSync.viseme = "sil";
                        this.liveLipSync.intensity = 0;
                        this.liveLipSync.energy = 0;
                        this.animFrameId = requestAnimationFrame(checkVisemes);
                        return;
                    }

                    const elapsed = Math.max(0, ctx.currentTime - startTime);

                    if (elapsed >= effectiveDuration) {
                        settle({ status: "completed", visemeSource }, true);
                        return;
                    }

                    // Live RMS audio energy calculation (drives jaw closure on real silences)
                    let normalizedEnergy = 0;
                    if (this.analyser) {
                        this.analyser.getFloatTimeDomainData(energyData);
                        let sumSquares = 0.0;
                        for (let i = 0; i < energyData.length; i++) {
                            sumSquares += energyData[i] * energyData[i];
                        }
                        const rms = Math.sqrt(sumSquares / energyData.length);
                        normalizedEnergy = Math.min(1.0, rms * 6.0);
                        this.liveLipSync.energy = normalizedEnergy;
                        if (onEnergyChange) {
                            onEnergyChange(normalizedEnergy);
                        }
                    }

                    // Find current active viseme cue using binary search
                    let activeCue: VisemeCue = { viseme: "sil", time: 0, intensity: 0 };
                    let lo = 0;
                    let hi = syncedVisemes.length - 1;
                    while (lo <= hi) {
                        const mid = (lo + hi) >> 1;
                        if (syncedVisemes[mid].time <= elapsed) {
                            activeCue = syncedVisemes[mid];
                            lo = mid + 1;
                        } else {
                            hi = mid - 1;
                        }
                    }

                    // Gate open-mouth visemes closed during real silence gaps in the audio
                    const isSilentFrame = normalizedEnergy < 0.06 && activeCue.viseme !== "mbp";
                    const resolvedViseme = isSilentFrame ? "sil" : activeCue.viseme;
                    const resolvedIntensity = isSilentFrame ? 0 : activeCue.intensity;

                    // Update zero-lag 60 FPS ref consumed directly by RealisticHumanRenderer
                    this.liveLipSync.viseme = resolvedViseme;
                    this.liveLipSync.intensity = resolvedIntensity;

                    if (resolvedViseme !== lastViseme || Math.abs(resolvedIntensity - lastIntensity) > 0.05) {
                        lastViseme = resolvedViseme;
                        lastIntensity = resolvedIntensity;
                        onVisemeChange(resolvedViseme, resolvedIntensity);
                    }

                    this.animFrameId = requestAnimationFrame(checkVisemes);
                };

                source.onended = () => {
                    if (myPlaybackId === this.playbackId && !settled) {
                        settle({ status: "completed", visemeSource }, true);
                    }
                };

                try {
                    source.start(0);
                    this.animFrameId = requestAnimationFrame(checkVisemes);
                } catch (startErr) {
                    const msg = startErr instanceof Error ? startErr.message : "Audio source start failed";
                    console.error("[AvatarAudioService] Audio start error:", msg);
                    settle({ status: "error", error: msg }, true);
                }
            });
        } catch (err) {
            const msg = err instanceof Error ? err.message : "Audio playback error";
            console.error("[AvatarAudioService] Audio playback error:", msg);
            return finishInvalid(msg);
        }
    }

    /**
     * Immediately abort active speech playback and reset mouth.
     */
    stopPlayback(): void {
        this.playbackId += 1;
        this.isPlaying = false;
        this.resetLiveLipSync();
        this.cleanupSource();
        if (this.activeResolve) {
            const resolver = this.activeResolve;
            this.activeResolve = null;
            resolver({ status: "cancelled" });
        }
    }

    /**
     * Detaches lifecycle listeners (used on teardown/tests).
     */
    dispose(): void {
        this.stopPlayback();
        if (typeof document !== "undefined" && this.visibilityHandler) {
            document.removeEventListener("visibilitychange", this.visibilityHandler);
            this.visibilityHandler = null;
        }
        if (this.audioCtx && this.stateChangeHandler && typeof this.audioCtx.removeEventListener === "function") {
            this.audioCtx.removeEventListener("statechange", this.stateChangeHandler);
            this.stateChangeHandler = null;
        }
    }
}

export const avatarAudioService = new AvatarAudioService();
