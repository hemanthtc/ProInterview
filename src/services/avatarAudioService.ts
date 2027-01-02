import { audioStarts, cueAt } from "@/utils/wordTiming";
/**
 * Audio Playback and Viseme Synchronization Service.
 * Decodes Base64 WAV audio via Web Audio API, analyzes live RMS energy,
 * and synchronizes viseme cues precisely with audio playback for 3D digital human lip sync.
 */

import {
    resolveSyncedVisemes,
    computeCoarticulatedCue,
    estimateVisemeFromFrequencyBands,
    type LiveLipSyncState,
} from "@/utils/lipSync";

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
    private predecodeCache = new Map<string, Promise<AudioBuffer | null>>();

    /**
     * Zero-re-render mutable lip-sync state read directly by RealisticHumanRenderer's
     * 60 FPS WebGL loop so mouth movement has zero React-render lag and supports coarticulation.
     */
    public readonly liveLipSync: LiveLipSyncState = {
        active: false,
        viseme: "sil",
        intensity: 0,
        energy: 0,
        nextViseme: "sil",
        nextIntensity: 0,
        blend: 0,
    };

    private resetLiveLipSync(): void {
        this.liveLipSync.active = false;
        this.liveLipSync.viseme = "sil";
        this.liveLipSync.intensity = 0;
        this.liveLipSync.energy = 0;
        this.liveLipSync.nextViseme = "sil";
        this.liveLipSync.nextIntensity = 0;
        this.liveLipSync.blend = 0;
    }

    private cacheKeyForAudio(audioBase64: string): string {
        const len = audioBase64.length;
        const head = audioBase64.slice(0, 32);
        const tail = len > 32 ? audioBase64.slice(-32) : "";
        return `${len}:${head}:${tail}`;
    }

    /**
     * Exposes the shared Web Audio API clock so fallback animations stay synchronized
     * on one master timeline without drift.
     */
    getCurrentTime(): number {
        const ctx = this.audioCtx;
        if (ctx && typeof ctx.currentTime === "number") {
            return ctx.currentTime;
        }
        return (typeof performance !== "undefined" ? performance.now() : Date.now()) / 1000;
    }

    /**
     * Pre-decodes a base64 audio chunk into an AudioBuffer ahead of playback so
     * multi-sentence speech starts immediately with zero decode gap.
     */
    async predecodeAudio(audioBase64: string): Promise<AudioBuffer | null> {
        if (typeof window === "undefined") return null;
        const validation = validateAudioBase64(audioBase64);
        if (!validation.ok) return null;

        const ctx = this.getAudioContext();
        if (!ctx) return null;

        const key = this.cacheKeyForAudio(audioBase64);
        const existing = this.predecodeCache.get(key);
        if (existing) return existing;

        const promise = ctx
            .decodeAudioData(validation.bytes.buffer.slice(0) as ArrayBuffer)
            .catch(() => {
                this.predecodeCache.delete(key);
                return null;
            });

        this.predecodeCache.set(key, promise);
        if (this.predecodeCache.size > 12) {
            const oldest = this.predecodeCache.keys().next().value;
            if (oldest) this.predecodeCache.delete(oldest);
        }
        return promise;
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

    supportsAudio() { return typeof window !== "undefined" && !!(window.AudioContext || ("webkitAudioContext" in window)); }
    playbackReady() { return this.audioCtx?.state === "running"; }
    monitorContext() { return this.audioCtx; }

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
        spokenText?: string,
        cues?: { start: () => void; word: (index: number) => void; times?: number[] }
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
            const cacheKey = this.cacheKeyForAudio(audioBase64);
            const cachedDecode = this.predecodeCache.get(cacheKey);
            if (cachedDecode) {
                this.predecodeCache.delete(cacheKey);
                const predecoded = await cachedDecode;
                audioBuffer = predecoded ?? (await ctx.decodeAudioData(validation.bytes.buffer.slice(0) as ArrayBuffer));
            } else {
                audioBuffer = await ctx.decodeAudioData(validation.bytes.buffer.slice(0) as ArrayBuffer);
            }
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
            analyser.fftSize = 256;
            analyser.smoothingTimeConstant = 0.4;

            source.connect(analyser);
            analyser.connect(ctx.destination);

            this.currentSource = source;
            this.analyser = analyser;
            this.isPlaying = true;
            this.liveLipSync.active = true;

            const energyData = new Float32Array(analyser.fftSize);
            const hasFreqApi = typeof analyser.getByteFrequencyData === "function";
            const freqData = hasFreqApi ? new Uint8Array(analyser.frequencyBinCount) : null;
            const useRealtimeFrequencyBands = visemeSource === "silence" || syncedVisemes.length <= 1;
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

                // High-frequency synchronization loop driven by shared AudioContext.currentTime
                const starts = cues && spokenText ? audioStarts(spokenText, audioBuffer, cues.times) : [];
                let lastWord = -1;
                const scheduledStart = ctx.currentTime;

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
                        this.liveLipSync.nextViseme = "sil";
                        this.liveLipSync.nextIntensity = 0;
                        this.liveLipSync.blend = 0;
                        this.animFrameId = requestAnimationFrame(checkVisemes);
                        return;
                    }

                    const elapsed = Math.max(0, ctx.currentTime - scheduledStart);

                    const word = cueAt(starts, elapsed);
                    if (word !== lastWord) {
                        lastWord = word;
                        cues?.word(word);
                    }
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

                    let resolvedViseme = "sil";
                    let resolvedIntensity = 0;
                    let nextViseme = "sil";
                    let nextIntensity = 0;
                    let blend = 0;

                    if (useRealtimeFrequencyBands && this.analyser && freqData) {
                        // Raw audio without timestamps: real-time 3-band FFT estimation
                        this.analyser.getByteFrequencyData(freqData);
                        const est = estimateVisemeFromFrequencyBands({
                            frequencyData: freqData,
                            sampleRate: ctx.sampleRate || sampleRate,
                            fftSize: this.analyser.fftSize,
                            rmsEnergy: normalizedEnergy,
                        });
                        resolvedViseme = est.viseme;
                        resolvedIntensity = est.intensity;
                    } else {
                        // Sorted timeline matched against AudioContext.currentTime with coarticulation
                        const coart = computeCoarticulatedCue(syncedVisemes, elapsed);
                        const isSilentFrame = normalizedEnergy < 0.06 && coart.viseme !== "mbp";
                        resolvedViseme = isSilentFrame ? "sil" : coart.viseme;
                        resolvedIntensity = isSilentFrame ? 0 : coart.intensity;
                        nextViseme = isSilentFrame ? "sil" : coart.nextViseme;
                        nextIntensity = isSilentFrame ? 0 : coart.nextIntensity;
                        blend = isSilentFrame ? 0 : coart.blend;
                    }

                    // Update zero-lag 60 FPS ref consumed directly by RealisticHumanRenderer
                    this.liveLipSync.viseme = resolvedViseme;
                    this.liveLipSync.intensity = resolvedIntensity;
                    this.liveLipSync.nextViseme = nextViseme;
                    this.liveLipSync.nextIntensity = nextIntensity;
                    this.liveLipSync.blend = blend;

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
                    source.start(scheduledStart);
                    cues?.start();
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
        this.predecodeCache.clear();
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
