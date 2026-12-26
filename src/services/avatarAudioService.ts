/**
 * Audio Playback and Viseme Synchronization Service.
 * Decodes Base64 WAV audio via Web Audio API, analyzes live RMS energy,
 * and synchronizes viseme cues precisely with audio playback for 3D digital human lip sync.
 */

import { buildAudioSyncedVisemes, type LiveLipSyncState } from "@/utils/lipSync";

export interface VisemeCue {
    viseme: string;
    time: number;
    intensity: number;
}

export class AvatarAudioService {
    private audioCtx: AudioContext | null = null;
    private currentSource: AudioBufferSourceNode | null = null;
    private analyser: AnalyserNode | null = null;
    private animFrameId: number | null = null;
    private isPlaying = false;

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

    private getAudioContext(): AudioContext | null {
        if (typeof window === "undefined") return null;
        if (!this.audioCtx) {
            const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
            if (!AudioCtx) return null;
            this.audioCtx = new AudioCtx();
        }
        if (this.audioCtx.state === "suspended") {
            this.audioCtx.resume().catch(() => {});
        }
        return this.audioCtx;
    }

    /**
     * Actively unlocks / resumes the AudioContext on user interaction (resolves AWS Amplify / HTTPS autoplay policy).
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

    /**
     * Play base64 WAV audio and dispatch time-synchronized visemes.
     */
    async playSpeechWithVisemes(
        audioBase64: string,
        visemes: VisemeCue[],
        onVisemeChange: (viseme: string, intensity: number) => void,
        onPlaybackEnded: () => void,
        onEnergyChange?: (energy: number) => void,
        spokenText?: string
    ): Promise<void> {
        this.stopPlayback();

        if (!audioBase64 || typeof window === "undefined") {
            onPlaybackEnded();
            return;
        }

        const ctx = this.getAudioContext();
        if (!ctx) {
            onPlaybackEnded();
            return;
        }

        if (ctx.state === "suspended") {
            try {
                await ctx.resume();
            } catch {}
        }

        // Convert Base64 string to ArrayBuffer
        const binaryStr = atob(audioBase64);
        const len = binaryStr.length;
        const bytes = new Uint8Array(len);
        for (let i = 0; i < len; i++) {
            bytes[i] = binaryStr.charCodeAt(i);
        }

        try {
            const audioBuffer = await ctx.decodeAudioData(bytes.buffer.slice(0));

            // Align visemes directly to the real decoded audio envelope (trims silence, gates pauses)
            const syncedVisemes =
                spokenText && audioBuffer.numberOfChannels > 0
                    ? buildAudioSyncedVisemes(spokenText, audioBuffer.getChannelData(0), audioBuffer.sampleRate, visemes)
                    : visemes;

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
            if (audioBuffer.numberOfChannels > 0) {
                const samples = audioBuffer.getChannelData(0);
                const tailThreshold = 0.01;
                let lastLoud = samples.length - 1;
                while (lastLoud > 0 && Math.abs(samples[lastLoud]) < tailThreshold) {
                    lastLoud--;
                }
                const naturalEnd = lastLoud / audioBuffer.sampleRate + 0.08;
                if (naturalEnd > 0.15 && naturalEnd < effectiveDuration) {
                    effectiveDuration = naturalEnd;
                }
            }

            source.start(0);
            const startTime = ctx.currentTime;

            // High-frequency synchronization loop
            const checkVisemes = () => {
                if (!this.isPlaying) return;

                const elapsed = ctx.currentTime - startTime;

                if (elapsed >= effectiveDuration) {
                    this.stopPlayback();
                    onPlaybackEnded();
                    return;
                }

                // Live RMS audio energy calculation (drives jaw closure on real silences)
                let normalizedEnergy = 0;
                if (analyser) {
                    analyser.getFloatTimeDomainData(energyData);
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
                if (this.isPlaying) {
                    this.stopPlayback();
                    onPlaybackEnded();
                }
            };

            this.animFrameId = requestAnimationFrame(checkVisemes);
        } catch (err) {
            console.error("Audio decode or playback error:", err);
            this.stopPlayback();
            onPlaybackEnded();
        }
    }

    /**
     * Immediately abort active speech playback and reset mouth.
     */
    stopPlayback(): void {
        this.isPlaying = false;
        this.liveLipSync.active = false;
        this.liveLipSync.viseme = "sil";
        this.liveLipSync.intensity = 0;
        this.liveLipSync.energy = 0;
        if (this.animFrameId !== null) {
            cancelAnimationFrame(this.animFrameId);
            this.animFrameId = null;
        }
        if (this.currentSource) {
            try {
                this.currentSource.stop();
                this.currentSource.disconnect();
            } catch {}
            this.currentSource = null;
        }
        this.analyser = null;
    }
}

export const avatarAudioService = new AvatarAudioService();
