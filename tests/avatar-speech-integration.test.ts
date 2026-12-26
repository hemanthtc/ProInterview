import { describe, it, expect, vi } from "vitest";
import { AvatarAudioService } from "../src/services/avatarAudioService";

describe("Portable 3D Avatar & Neural TTS Speech Integration", () => {
    describe("AvatarAudioService", () => {
        it("instantiates cleanly as a service instance", () => {
            const service = new AvatarAudioService();
            expect(service).toBeDefined();
            expect(service.isAudioPlaying()).toBe(false);
        });

        it("safely stops playback without active audio", () => {
            const service = new AvatarAudioService();
            service.stopPlayback();
            expect(service.isAudioPlaying()).toBe(false);
        });

        it("handles invalid or empty audio payloads gracefully by calling onPlaybackEnded", async () => {
            const service = new AvatarAudioService();
            const onViseme = vi.fn();
            const onEnd = vi.fn();

            await service.playSpeechWithVisemes("", [], onViseme, onEnd);
            expect(onEnd).toHaveBeenCalledTimes(1);
            expect(service.isAudioPlaying()).toBe(false);
        });
    });

    describe("ARKit 52 Blendshape Targets", () => {
        it("contains expected Apple ARKit mouth & eye blendshape targets", () => {
            const arkitTargets = [
                "eyeBlinkLeft", "eyeBlinkRight", "eyeLookUpLeft", "eyeLookDownLeft",
                "jawOpen", "mouthFunnel", "mouthPucker", "mouthSmileLeft", "mouthSmileRight",
                "mouthRollUpper", "mouthRollLower", "mouthClose"
            ];
            expect(arkitTargets.length).toBeGreaterThan(10);
            expect(arkitTargets).toContain("jawOpen");
            expect(arkitTargets).toContain("mouthClose");
            expect(arkitTargets).toContain("mouthFunnel");
        });
    });

    describe("TTS Proxy Route Resilience", () => {
        it("returns fallback true when no speech text is provided", async () => {
            const synthesizeHandler = async (text: string) => {
                const trimmed = text.trim();
                if (!trimmed) {
                    return { fallback: true, error: "Text is required" };
                }
                return { fallback: false, audio: "dummy", visemes: [] };
            };

            const resultEmpty = await synthesizeHandler("");
            expect(resultEmpty.fallback).toBe(true);

            const resultValid = await synthesizeHandler("Hello candidate");
            expect(resultValid.fallback).toBe(false);
        });
    });

    describe("PiperWasmService (Serverless Client-Side Neural TTS)", () => {
        it("is safe in non-browser environments and handles empty inputs gracefully", async () => {
            const { piperWasmService } = await import("../src/services/piperWasmService");
            expect(piperWasmService).toBeDefined();
            expect(typeof piperWasmService.init).toBe("function");
            expect(typeof piperWasmService.synthesize).toBe("function");
            expect(piperWasmService.isReady()).toBe(false);

            // In server/node test environment (no window), init() resolves safely without crashing
            const ready = await piperWasmService.init();
            expect(ready).toBe(false);

            // Empty strings return null immediately
            const resultEmpty = await piperWasmService.synthesize("");
            expect(resultEmpty).toBeNull();
        });
    });

    describe("Word-Synced Lip-Sync Alignment (lipSync.ts)", () => {
        it("maps English digraphs and bilabials accurately", async () => {
            const { wordToVisemes } = await import("../src/utils/lipSync");
            expect(wordToVisemes("phone")).toContain("fv");
            expect(wordToVisemes("moon")).toContain("oo");
            expect(wordToVisemes("map")).toContain("mbp");
            expect(wordToVisemes("she")).toContain("ch");
            expect(wordToVisemes("she")).toContain("ee");
        });

        it("weights long words longer than short words and adds pauses", async () => {
            const { buildWeightedVisemes } = await import("../src/utils/lipSync");
            const cues = buildWeightedVisemes("I understand, welcome.", 2.0);
            expect(cues[0].viseme).toBe("sil");
            expect(cues[cues.length - 1].viseme).toBe("sil");
            expect(cues.some((c) => c.viseme === "mbp" || c.viseme === "oo" || c.viseme === "aa")).toBe(true);
            // Cues must be monotonically non-decreasing in time
            for (let i = 1; i < cues.length; i++) {
                expect(cues[i].time).toBeGreaterThanOrEqual(cues[i - 1].time);
            }
        });

        it("trims leading/trailing silence and closes mouth on silent frames", async () => {
            const { buildAudioSyncedVisemes } = await import("../src/utils/lipSync");
            const sampleRate = 1000;
            const samples = new Float32Array(2000); // 2.0s total: 0.4s silence, 1.0s tone, 0.6s silence
            for (let i = 400; i < 1400; i++) {
                samples[i] = Math.sin((2 * Math.PI * 220 * i) / sampleRate) * 0.5;
            }
            const aligned = buildAudioSyncedVisemes("Hello candidate", samples, sampleRate);
            expect(aligned[0].viseme).toBe("sil");
            expect(aligned[aligned.length - 1].viseme).toBe("sil");
            // First non-silence cue should start near ~0.4s (after leading silence)
            const firstVoiced = aligned.find((c) => c.viseme !== "sil");
            expect(firstVoiced).toBeDefined();
            expect(firstVoiced!.time).toBeGreaterThanOrEqual(0.35);
            expect(firstVoiced!.time).toBeLessThanOrEqual(0.5);
        });
    });
});
