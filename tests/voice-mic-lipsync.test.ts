import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { AvatarAudioService, validateAudioBase64 } from "../src/services/avatarAudioService";
import {
    validateAndNormalizeVisemes,
    gateVisemesWithAudioEnergy,
    resolveSyncedVisemes,
    computeCoarticulatedCue,
    estimateVisemeFromFrequencyBands,
} from "../src/utils/lipSync";
import {
    SpeechRecognitionController,
    type SpeechRecognitionLike,
} from "../src/utils/speechRecognitionController";

// Helper: create a valid base64 WAV-sized payload (>= 44 bytes)
function makeValidAudioBase64(fillByte = 1): string {
    const bytes = new Uint8Array(64);
    bytes.fill(fillByte);
    return Buffer.from(bytes).toString("base64");
}

// Helper: minimal fake AudioContext for AvatarAudioService tests
function createMockAudioContext(options?: {
    decodeBehavior?: (buf: ArrayBuffer) => Promise<AudioBuffer>;
    startBehavior?: () => void;
}) {
    const listeners = new Map<string, Set<() => void>>();
    const sourceNodes: Array<{ onended: (() => void) | null; stop: ReturnType<typeof vi.fn>; start: ReturnType<typeof vi.fn> }> = [];
    const ctx = {
        state: "running" as AudioContextState,
        currentTime: 0,
        destination: {},
        resume: vi.fn(async () => {
            ctx.state = "running";
        }),
        addEventListener: vi.fn((type: string, cb: () => void) => {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type)!.add(cb);
        }),
        removeEventListener: vi.fn((type: string, cb: () => void) => {
            listeners.get(type)?.delete(cb);
        }),
        decodeAudioData: vi.fn(async (buf: ArrayBuffer) => {
            if (options?.decodeBehavior) return options.decodeBehavior(buf);
            const samples = new Float32Array(1000);
            for (let i = 0; i < samples.length; i++) {
                samples[i] = Math.sin((2 * Math.PI * 220 * i) / 1000) * 0.5;
            }
            return {
                duration: 1.0,
                length: samples.length,
                numberOfChannels: 1,
                sampleRate: 1000,
                getChannelData: () => samples,
            } as unknown as AudioBuffer;
        }),
        createAnalyser: vi.fn(() => ({
            fftSize: 512,
            smoothingTimeConstant: 0.2,
            connect: vi.fn(),
            getFloatTimeDomainData: vi.fn((arr: Float32Array) => {
                arr.fill(0.2);
            }),
        })),
        createBufferSource: vi.fn(() => {
            const node = {
                buffer: null as AudioBuffer | null,
                onended: null as (() => void) | null,
                connect: vi.fn(),
                disconnect: vi.fn(),
                stop: vi.fn(),
                start: vi.fn(() => {
                    if (options?.startBehavior) options.startBehavior();
                }),
            };
            sourceNodes.push(node);
            return node;
        }),
        _sourceNodes: sourceNodes,
    };
    return ctx;
}

// Helper: fake SpeechRecognition instance
class FakeSpeechRecognition implements SpeechRecognitionLike {
    continuous = false;
    interimResults = false;
    lang = "en-IN";
    onstart: (() => void) | null = null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    onresult: ((event: any) => void) | null = null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    onerror: ((event: any) => void) | null = null;
    onend: (() => void) | null = null;
    startCount = 0;
    stopCount = 0;
    abortCount = 0;
    startImpl?: () => void;

    start() {
        this.startCount += 1;
        if (this.startImpl) {
            this.startImpl();
            return;
        }
        this.onstart?.();
    }
    stop() {
        this.stopCount += 1;
        this.onend?.();
    }
    abort() {
        this.abortCount += 1;
    }
}

// Helper: build Web Speech API-like results list
function makeSpeechResults(segments: Array<{ text: string; isFinal: boolean }>) {
    return segments.map((seg) => {
        const item = {
            isFinal: seg.isFinal,
            0: { transcript: seg.text },
            length: 1,
        };
        return item;
    });
}

// Minimal React hooks harness to exercise real useAvatarSpeech without @testing-library/react
async function createAvatarSpeechHarness(options: {
    ttsEndpoint?: string;
    onPrepared?: (kind: string) => Promise<void>;
    onStart?: () => void;
    onEnd?: () => void;
    wasmSynthesize?: (text: string) => Promise<{ audio_base64: string; visemes: Array<{ viseme: string; time: number; intensity: number }>; sample_rate: number; duration_seconds: number; engine: string } | null>;
    playImpl?: (
        audioBase64: string,
        visemes: Array<{ viseme: string; time: number; intensity: number }>,
        onViseme: (v: string, intensity: number) => void,
        onEnded: () => void,
        onEnergy?: (e: number) => void,
        spokenText?: string,
        cues?: { start: () => void }
    ) => Promise<{ status: "completed" | "cancelled" | "error"; error?: string }>;
    stopPlaybackImpl?: () => void;
}) {
    vi.resetModules();

    const stateSlots: unknown[] = [];
    const refSlots: Array<{ current: unknown }> = [];
    const effectCleanups: Array<() => void> = [];
    let stateIdx = 0;
    let refIdx = 0;
    let didMount = false;
    const pendingEffects: Array<() => void | (() => void)> = [];

    const mockReact = {
        useState: (initial: unknown) => {
            const idx = stateIdx++;
            if (!(idx in stateSlots)) stateSlots[idx] = typeof initial === "function" ? (initial as () => unknown)() : initial;
            const setter = (val: unknown) => {
                stateSlots[idx] = typeof val === "function" ? (val as (p: unknown) => unknown)(stateSlots[idx]) : val;
            };
            return [stateSlots[idx], setter];
        },
        useRef: (initial: unknown) => {
            const idx = refIdx++;
            if (!(idx in refSlots)) refSlots[idx] = { current: initial };
            return refSlots[idx];
        },
        useCallback: <T>(fn: T) => fn,
        useEffect: (fn: () => void | (() => void)) => {
            if (!didMount) pendingEffects.push(fn);
        },
    };

    const wasmSynthesize = vi.fn(options.wasmSynthesize ?? (async () => null));
    const playSpeechWithVisemes = vi.fn(
        options.playImpl ??
            (async (_audio, _visemes, _onV, onEnded, _energy, _text, cues) => {
                cues?.start();
                onEnded();
                return { status: "completed" as const };
            })
    );
    const stopPlayback = vi.fn(options.stopPlaybackImpl ?? (() => {}));
    const unlockAudioContext = vi.fn();
    const liveLipSync = { active: false, viseme: "sil", intensity: 0, energy: 0 };

    vi.doMock("react", () => mockReact);
    vi.doMock("../src/services/piperWasmService", () => ({
        piperWasmService: {
            init: vi.fn(async () => false),
            synthesize: wasmSynthesize,
            isReady: vi.fn(() => false),
        },
    }));
    vi.doMock("../src/services/avatarAudioService", async () => {
        const actual = await vi.importActual<typeof import("../src/services/avatarAudioService")>("../src/services/avatarAudioService");
        return {
            ...actual,
            avatarAudioService: {
                liveLipSync,
                unlockAudioContext,
                stopPlayback,
                predecodeAudio: vi.fn(async () => ({ duration: 1 })),
                playSpeechWithVisemes,
            },
        };
    });

    const mod = await import("../src/hooks/useAvatarSpeech");
    const hook = mod.useAvatarSpeech({
        ttsEndpoint: options.ttsEndpoint ?? "/api/tts/synthesize",
        onPrepared: options.onPrepared,
        onStart: options.onStart,
        onEnd: options.onEnd,
    });

    didMount = true;
    for (const eff of pendingEffects) {
        const cleanup = eff();
        if (typeof cleanup === "function") effectCleanups.push(cleanup);
    }

    return {
        hook,
        wasmSynthesize,
        playSpeechWithVisemes,
        stopPlayback,
        liveLipSync,
        unmount: () => {
            for (const c of effectCleanups) c();
        },
    };
}

describe("Voice, Microphone, and 3D Lip-Sync Repair Suite (15 Scenarios)", () => {
    const origWindow = globalThis.window;
    const origWorker = globalThis.Worker;
    const origFetch = globalThis.fetch;
    const origRAF = globalThis.requestAnimationFrame;
    const origCAF = globalThis.cancelAnimationFrame;

    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        vi.doUnmock("react");
        vi.doUnmock("../src/services/piperWasmService");
        vi.doUnmock("../src/services/avatarAudioService");
        vi.doUnmock("../src/utils/sarvam");
        globalThis.window = origWindow;
        globalThis.Worker = origWorker;
        globalThis.fetch = origFetch;
        globalThis.requestAnimationFrame = origRAF;
        globalThis.cancelAnimationFrame = origCAF;
    });

    // 1. WASM initialization failure
    it("1. handles WASM initialization failure safely without throwing", async () => {
        vi.resetModules();

        class FailingWorker {
            onmessage: ((e: MessageEvent) => void) | null = null;
            onerror: ((e: ErrorEvent) => void) | null = null;
            postMessage() {
                // Immediately simulate worker init error
                queueMicrotask(() => {
                    this.onmessage?.({ data: { id: 1, type: "error", error: "ONNX init failed" } } as MessageEvent);
                });
            }
            terminate() {}
        }

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (globalThis as any).window = {};
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (globalThis as any).Worker = FailingWorker;

        const { piperWasmService } = await import("../src/services/piperWasmService");
        const ready = await piperWasmService.init();
        expect(ready).toBe(false);
        expect(piperWasmService.isReady()).toBe(false);

        const synthResult = await piperWasmService.synthesize("Hello world");
        expect(synthResult).toBeNull();
    });

    // 2. WASM synthesis failure and fallback
    it("2. falls back from WASM synthesis failure to server TTS API", async () => {
        const validAudio = makeValidAudioBase64(7);
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
            if (!init || init.method === "GET") {
                return { ok: true, json: async () => ({ ready: false }) } as Response;
            }
            return {
                ok: true,
                json: async () => ({ audio_base64: validAudio, visemes: [{ viseme: "aa", time: 0, intensity: 0.8 }] }),
            } as Response;
        });
        globalThis.fetch = fetchMock as unknown as typeof fetch;

        const onStart = vi.fn();
        const onEnd = vi.fn();
        const harness = await createAvatarSpeechHarness({
            onPrepared: async kind => {
                expect(kind).toBe("Neural voice");
                expect(onStart).not.toHaveBeenCalled();
            },
            wasmSynthesize: async () => {
                throw new Error("WASM synthesis crashed");
            },
            onStart,
            onEnd,
        });

        await harness.hook.speak("Hello candidate.");

        expect(harness.wasmSynthesize).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledWith(
            "/api/tts/synthesize",
            expect.objectContaining({ method: "POST" })
        );
        expect(harness.playSpeechWithVisemes).toHaveBeenCalledTimes(1);
        expect(onStart).toHaveBeenCalledTimes(1);
        expect(onEnd).toHaveBeenCalledTimes(1);
    });

    // 3. ONNX fallback failure and Sarvam fallback
    it("3. falls back through :8001 -> :8000 -> Sarvam neural TTS in exact order", async () => {
        vi.resetModules();
        const sarvamAudio = makeValidAudioBase64(9);
        const calledUrls: string[] = [];

        const sarvamMock = vi.fn(async () => ({ audioBase64: sarvamAudio }));
        vi.doMock("../src/utils/sarvam", () => ({
            getSarvamKey: () => "test-sarvam-key",
            sarvamTextToSpeech: sarvamMock,
        }));

        globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
            const urlStr = String(url);
            calledUrls.push(urlStr);
            if (urlStr.includes(":8001")) {
                // Return invalid payload from :8001 to verify validation does not short-circuit
                return new Response(JSON.stringify({ audio_base64: "not-valid-base64!!" }), { status: 200 });
            }
            if (urlStr.includes(":8000")) {
                throw new Error("Connection refused");
            }
            return new Response("", { status: 404 });
        }) as unknown as typeof fetch;

        const { POST } = await import("../src/app/api/tts/synthesize/route");
        const req = new NextRequest("http://localhost:3000/api/tts/synthesize", {
            method: "POST",
            body: JSON.stringify({ text: "Welcome to the interview", speed: 1.0 }),
            headers: { "Content-Type": "application/json" },
        });
        const res = await POST(req);
        const data = await res.json();

        expect(calledUrls.some((u) => u.includes(":8001/api/tts/synthesize"))).toBe(true);
        expect(calledUrls.some((u) => u.includes(":8000/api/speech/synthesize"))).toBe(true);
        expect(calledUrls.findIndex((u) => u.includes(":8001"))).toBeLessThan(
            calledUrls.findIndex((u) => u.includes(":8000"))
        );
        expect(sarvamMock).toHaveBeenCalledTimes(1);
        expect(data.audio_base64).toBe(sarvamAudio);
        expect(data.engine).toBe("Sarvam Neural TTS");
        expect(Array.isArray(data.visemes)).toBe(true);
        expect(data.visemes.length).toBeGreaterThan(0);
    });

    // 4. Invalid audio payload
    it("4. rejects invalid, empty, corrupted, or truncated audio payloads before playback", async () => {
        expect(validateAudioBase64("").ok).toBe(false);
        expect(validateAudioBase64("   ").ok).toBe(false);
        expect(validateAudioBase64(null).ok).toBe(false);
        expect(validateAudioBase64("!!!invalid!!!").ok).toBe(false);
        expect(validateAudioBase64(Buffer.from("tiny").toString("base64")).ok).toBe(false);
        expect(validateAudioBase64(makeValidAudioBase64(3)).ok).toBe(true);
        expect(validateAudioBase64(`data:audio/wav;base64,${makeValidAudioBase64(4)}`).ok).toBe(true);

        const mockCtx = createMockAudioContext();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (globalThis as any).window = { AudioContext: function () { return mockCtx; } };

        const service = new AvatarAudioService();
        const onViseme = vi.fn();
        const onEnd = vi.fn();
        const result = await service.playSpeechWithVisemes("@@@bad@@@", [], onViseme, onEnd);

        expect(result.status).toBe("error");
        expect(onEnd).toHaveBeenCalledTimes(1);
        expect(mockCtx.decodeAudioData).not.toHaveBeenCalled();
        expect(service.liveLipSync.active).toBe(false);
        expect(service.liveLipSync.viseme).toBe("sil");
    });

    // 5. Audio decoding failure
    it("5. reports audio decode failure and triggers server fallback when WASM audio fails to decode", async () => {
        const mockCtx = createMockAudioContext({
            decodeBehavior: async () => {
                throw new Error("EncodingError: Unable to decode audio data");
            },
        });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (globalThis as any).window = { AudioContext: function () { return mockCtx; } };

        const service = new AvatarAudioService();
        const onEnd = vi.fn();
        const result = await service.playSpeechWithVisemes(makeValidAudioBase64(5), [], vi.fn(), onEnd);
        expect(result.status).toBe("error");
        expect(result.error).toContain("Unable to decode");
        expect(onEnd).toHaveBeenCalledTimes(1);
        expect(service.isAudioPlaying()).toBe(false);

        // Verify hook retries the same sentence via server TTS when WASM playback returns error
        const wasmAudio = makeValidAudioBase64(1);
        const serverAudio = makeValidAudioBase64(2);
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
            if (!init || init.method === "GET") return { ok: true, json: async () => ({}) } as Response;
            return { ok: true, json: async () => ({ audio_base64: serverAudio, visemes: [] }) } as Response;
        });
        globalThis.fetch = fetchMock as unknown as typeof fetch;

        const harness = await createAvatarSpeechHarness({
            wasmSynthesize: async () => ({
                audio_base64: wasmAudio,
                visemes: [],
                sample_rate: 22050,
                duration_seconds: 1,
                engine: "wasm",
            }),
            playImpl: async (audio, _v, _onV, onEnded) => {
                if (audio === wasmAudio) {
                    onEnded();
                    return { status: "error", error: "decode failed" };
                }
                onEnded();
                return { status: "completed" };
            },
        });

        await harness.hook.speak("Testing decode retry.");
        expect(harness.playSpeechWithVisemes).toHaveBeenCalledTimes(2);
        expect(harness.playSpeechWithVisemes.mock.calls[0][0]).toBe(wasmAudio);
        expect(harness.playSpeechWithVisemes.mock.calls[1][0]).toBe(serverAudio);
    });

    // 6. Playback interruption and cancellation
    it("6. cancels in-flight playback cleanly and prevents stale requests from overwriting newer speech", async () => {
        let resolveDecode!: (buf: AudioBuffer) => void;
        const mockCtx = createMockAudioContext({
            decodeBehavior: () =>
                new Promise<AudioBuffer>((resolve) => {
                    resolveDecode = resolve;
                }),
        });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (globalThis as any).window = { AudioContext: function () { return mockCtx; } };

        const service = new AvatarAudioService();
        const playbackPromise = service.playSpeechWithVisemes(makeValidAudioBase64(6), [], vi.fn(), vi.fn());
        // Let resume/decode start
        await Promise.resolve();
        await Promise.resolve();
        service.stopPlayback();

        // Resolving stale decode after stopPlayback must return cancelled and never start audio
        const samples = new Float32Array(100);
        resolveDecode({
            duration: 0.1,
            length: 100,
            numberOfChannels: 1,
            sampleRate: 1000,
            getChannelData: () => samples,
        } as unknown as AudioBuffer);

        const res = await playbackPromise;
        expect(res.status).toBe("cancelled");
        expect(mockCtx._sourceNodes.length).toBe(0);

        // Hook-level check: idle stop() must NOT emit spurious onEnd; stale speak() cannot emit onEnd
        const onStart = vi.fn();
        const onEnd = vi.fn();
        const spokenTexts: string[] = [];
        let finishFirstWasm!: (v: null) => void;
        globalThis.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
            if (!init || init.method === "GET") return { ok: true, json: async () => ({}) } as Response;
            return { ok: true, json: async () => ({ audio_base64: makeValidAudioBase64(8), visemes: [] }) } as Response;
        }) as unknown as typeof fetch;

        const harness = await createAvatarSpeechHarness({
            onStart,
            onEnd,
            wasmSynthesize: async (text) => {
                spokenTexts.push(text);
                if (text.includes("First")) {
                    return await new Promise<null>((resolve) => {
                        finishFirstWasm = resolve;
                    });
                }
                return { audio_base64: makeValidAudioBase64(8), visemes: [], sample_rate: 22050, duration_seconds: 1, engine: "wasm" };
            },
        });

        harness.hook.stop(); // idle stop -> no spurious onEnd
        expect(onEnd).toHaveBeenCalledTimes(0);

        const p1 = harness.hook.speak("First older request.");
        const p2 = harness.hook.speak("Second newer request.");
        await p2;
        finishFirstWasm(null);
        await p1;

        expect(onStart).toHaveBeenCalledTimes(1);
        expect(onEnd).toHaveBeenCalledTimes(1);
        expect(harness.playSpeechWithVisemes).toHaveBeenCalledTimes(1);
        expect(harness.playSpeechWithVisemes.mock.calls[0][5]).toBe("Second newer request.");
    });

    // 7. Multi-sentence synthesis failure (no silent skip, no replay of completed sentences)
    it("7. does not silently skip failed later sentences or replay completed sentences", async () => {
        const longSentence1 = "A".repeat(160) + " finished first part.";
        const longSentence2 = "B".repeat(160) + " failed second part.";
        const validAudio = makeValidAudioBase64(4);
        const fallbackUtterances: string[] = [];

        class MockSpeechSynthesisUtterance {
            text: string;
            voice = null;
            pitch = 1;
            rate = 1;
            volume = 1;
            onboundary = null;
            onend: (() => void) | null = null;
            onerror: (() => void) | null = null;
            constructor(text: string) {
                this.text = text;
            }
        }

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (globalThis as any).SpeechSynthesisUtterance = MockSpeechSynthesisUtterance;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (globalThis as any).window = {
            speechSynthesis: {
                getVoices: () => [],
                cancel: vi.fn(),
                speak: vi.fn((u: MockSpeechSynthesisUtterance) => {
                    fallbackUtterances.push(u.text);
                    u.onend?.();
                }),
            },
        };

        globalThis.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
            if (!init || init.method === "GET") return { ok: true, json: async () => ({}) } as Response;
            const body = JSON.parse(String(init.body));
            if (body.text.startsWith("AAA")) {
                return { ok: true, json: async () => ({ audio_base64: validAudio, visemes: [] }) } as Response;
            }
            // Second chunk fails on server
            return { ok: false, json: async () => ({}) } as Response;
        }) as unknown as typeof fetch;

        const onStart = vi.fn();
        const onEnd = vi.fn();
        const harness = await createAvatarSpeechHarness({ onStart, onEnd });

        await harness.hook.speak(`${longSentence1} ${longSentence2}`);

        // Sentence 1 played once via neural audio (NOT replayed in browser fallback)
        expect(harness.playSpeechWithVisemes).toHaveBeenCalledTimes(1);
        expect(harness.playSpeechWithVisemes.mock.calls[0][5]).toBe(longSentence1);

        // Sentence 2 was NOT silently skipped — passed alone to browser emergency fallback
        expect(fallbackUtterances).toEqual([longSentence2]);
        expect(onStart).toHaveBeenCalledTimes(1);
        expect(onEnd).toHaveBeenCalledTimes(1);
    });

    // 8. Missing or malformed viseme timestamps
    it("8. safely rejects missing or malformed viseme timestamps", () => {
        expect(validateAndNormalizeVisemes(null, 2.0)).toEqual([]);
        expect(validateAndNormalizeVisemes([], 2.0)).toEqual([]);
        expect(
            validateAndNormalizeVisemes(
                [
                    null,
                    { viseme: "UNKNOWN_SHAPE", time: 0.2, intensity: 0.8 },
                    { viseme: "aa", time: -0.5, intensity: 0.8 },
                    { viseme: "ee", time: Number.NaN, intensity: 0.7 },
                    { viseme: "oo", time: 5.0, intensity: 0.7 },
                    { viseme: "sil", time: 0.1, intensity: 0 },
                ],
                2.0
            )
        ).toEqual([]);
    });

    // 9. Engine-provided viseme timing preserved
    it("9. preserves valid engine-provided viseme timestamps instead of replacing with text estimates", () => {
        const sampleRate = 1000;
        const samples = new Float32Array(2000);
        for (let i = 0; i < samples.length; i++) {
            samples[i] = Math.sin((2 * Math.PI * 180 * i) / sampleRate) * 0.5;
        }
        const engineCues = [
            { viseme: "oo", time: 0.25, intensity: 0.9 },
            { viseme: "mbp", time: 0.85, intensity: 0.8 },
            { viseme: "ah", time: 1.35, intensity: 0.85 }, // alias normalized to "aa"
        ];

        const resolved = resolveSyncedVisemes({
            text: "Hello world completely different text",
            engineVisemes: engineCues,
            samples,
            sampleRate,
        });

        expect(resolved.source).toBe("engine");
        expect(resolved.cues.some((c) => c.viseme === "oo" && c.time === 0.25)).toBe(true);
        expect(resolved.cues.some((c) => c.viseme === "mbp" && c.time === 0.85)).toBe(true);
        expect(resolved.cues.some((c) => c.viseme === "aa" && c.time === 1.35)).toBe(true);
        expect(resolved.cues[resolved.cues.length - 1].viseme).toBe("sil");
    });

    // 10. Text-derived viseme fallback
    it("10. falls back to text-derived visemes when engine timestamps are unavailable or malformed", () => {
        const sampleRate = 1000;
        const samples = new Float32Array(1500);
        for (let i = 200; i < 1200; i++) {
            samples[i] = Math.sin((2 * Math.PI * 200 * i) / sampleRate) * 0.5;
        }

        const resolved = resolveSyncedVisemes({
            text: "Phone map hello",
            engineVisemes: [{ viseme: "invalid", time: -1, intensity: 1 }],
            samples,
            sampleRate,
        });

        expect(resolved.source).toBe("text_fallback");
        expect(resolved.cues.some((c) => c.viseme !== "sil")).toBe(true);
        expect(resolved.cues[0].viseme).toBe("sil");
        expect(resolved.cues[resolved.cues.length - 1].viseme).toBe("sil");
    });

    // 11. Silence detection and mouth reset
    it("11. closes the mouth during silence gaps and returns neutral for silent audio", () => {
        const sampleRate = 1000;
        const silentSamples = new Float32Array(1000);
        const silentResolved = resolveSyncedVisemes({
            text: "Hello",
            engineVisemes: [{ viseme: "aa", time: 0.2, intensity: 0.9 }],
            samples: silentSamples,
            sampleRate,
        });
        expect(silentResolved.source).toBe("silence");
        expect(silentResolved.cues).toEqual([{ viseme: "sil", time: 0, intensity: 0 }]);

        // Audio with speech (0..0.4s), genuine silence pause (0.4..0.8s), speech (0.8..1.2s)
        const paused = new Float32Array(1200);
        for (let i = 0; i < 400; i++) paused[i] = Math.sin((2 * Math.PI * 200 * i) / sampleRate) * 0.6;
        for (let i = 800; i < 1200; i++) paused[i] = Math.sin((2 * Math.PI * 200 * i) / sampleRate) * 0.6;

        const gated = gateVisemesWithAudioEnergy(
            [
                { viseme: "aa", time: 0.2, intensity: 0.9 },
                { viseme: "aa", time: 0.6, intensity: 0.9 }, // sits inside silent gap
                { viseme: "oo", time: 1.0, intensity: 0.9 },
            ],
            paused,
            sampleRate
        );

        const atSilence = gated.find((c) => c.time === 0.6);
        expect(atSilence?.viseme).toBe("sil");
        expect(atSilence?.intensity).toBe(0);
        expect(gated.find((c) => c.time === 0.2)?.viseme).toBe("aa");
        expect(gated.find((c) => c.time === 1.0)?.viseme).toBe("oo");
        expect(gated[gated.length - 1].viseme).toBe("sil");
    });

    // 12. Microphone permission denied
    it("12. stops and refuses to restart after microphone permission denial", () => {
        const fake = new FakeSpeechRecognition();
        const listeningStates: boolean[] = [];
        const errors: string[] = [];

        const controller = new SpeechRecognitionController(
            {
                createRecognition: () => fake,
                onListeningChange: (v) => listeningStates.push(v),
                onTranscript: vi.fn(),
                onErrorNotice: (m) => errors.push(m),
                isInterviewEnded: () => false,
            },
            { restartDelayMs: 50 }
        );

        expect(controller.start()).toBe(true);
        fake.onerror?.({ error: "not-allowed" });
        fake.onend?.();
        vi.advanceTimersByTime(500);

        expect(controller.isListening()).toBe(false);
        expect(listeningStates[listeningStates.length - 1]).toBe(false);
        expect(errors.length).toBeGreaterThanOrEqual(1);
        expect(errors[0].toLowerCase()).toContain("blocked");
        expect(fake.startCount).toBe(1); // never restarted
        expect(controller.start()).toBe(false); // refuses subsequent start until user reloads/grants
    });

    // 13. Unexpected microphone recognition termination
    it("13. restarts on unexpected termination while listening and preserves captured transcript", () => {
        const fake = new FakeSpeechRecognition();
        let latestText = "";

        const controller = new SpeechRecognitionController(
            {
                createRecognition: () => fake,
                getBaseText: () => "",
                onListeningChange: vi.fn(),
                onTranscript: (full) => {
                    latestText = full;
                },
                onErrorNotice: vi.fn(),
                isInterviewEnded: () => false,
            },
            { restartDelayMs: 100 }
        );

        controller.start();
        fake.onresult?.({
            resultIndex: 0,
            results: makeSpeechResults([{ text: "I have five years of experience", isFinal: true }]),
        });
        expect(latestText).toBe("I have five years of experience");

        // Unexpected browser stop (user did NOT call controller.stop())
        fake.onend?.();
        vi.advanceTimersByTime(120);
        expect(fake.startCount).toBe(2);

        // Empty result after restart must NOT overwrite captured speech
        fake.onresult?.({
            resultIndex: 0,
            results: makeSpeechResults([{ text: "", isFinal: false }]),
        });
        expect(latestText).toBe("I have five years of experience");

        // New speech appends after preserved text
        fake.onresult?.({
            resultIndex: 0,
            results: makeSpeechResults([{ text: "building React applications", isFinal: true }]),
        });
        expect(latestText).toBe("I have five years of experience building React applications");
    });

    // 14. Manual microphone stop
    it("14. never restarts after manual stop and prevents duplicate start calls", () => {
        const fake = new FakeSpeechRecognition();
        const listeningStates: boolean[] = [];

        const controller = new SpeechRecognitionController(
            {
                createRecognition: () => fake,
                onListeningChange: (v) => listeningStates.push(v),
                onTranscript: vi.fn(),
                onErrorNotice: vi.fn(),
                isInterviewEnded: () => false,
            },
            { restartDelayMs: 50 }
        );

        expect(controller.start()).toBe(true);
        expect(controller.start()).toBe(true); // duplicate start ignored
        expect(fake.startCount).toBe(1);

        controller.stop();
        vi.advanceTimersByTime(500);

        expect(fake.stopCount).toBe(1);
        expect(fake.startCount).toBe(1); // never restarted
        expect(controller.isListening()).toBe(false);
        expect(listeningStates[listeningStates.length - 1]).toBe(false);
    });

    // 15. Interview end and component cleanup
    it("15. stops cleanly and never restarts on interview end or component destroy", () => {
        const fake = new FakeSpeechRecognition();
        let ended = false;
        const onTranscript = vi.fn();

        const controller = new SpeechRecognitionController(
            {
                createRecognition: () => fake,
                onListeningChange: vi.fn(),
                onTranscript,
                onErrorNotice: vi.fn(),
                isInterviewEnded: () => ended,
            },
            { restartDelayMs: 50 }
        );

        controller.start();
        // Interview ends before recognition emits onend
        ended = true;
        fake.onend?.();
        vi.advanceTimersByTime(500);
        expect(fake.startCount).toBe(1); // must NOT restart after interview ends
        expect(controller.start()).toBe(false);

        // Component cleanup via destroy()
        ended = false;
        const fake2 = new FakeSpeechRecognition();
        const controller2 = new SpeechRecognitionController(
            {
                createRecognition: () => fake2,
                onListeningChange: vi.fn(),
                onTranscript,
                onErrorNotice: vi.fn(),
                isInterviewEnded: () => false,
            },
            { restartDelayMs: 50 }
        );
        controller2.start();
        fake2.onend?.(); // schedules restart timer
        controller2.destroy(); // cancels timer, aborts, detaches handlers
        vi.advanceTimersByTime(500);

        expect(fake2.abortCount).toBe(1);
        expect(fake2.startCount).toBe(1);
        expect(fake2.onstart).toBeNull();
        expect(fake2.onresult).toBeNull();
        expect(fake2.onerror).toBeNull();
        expect(fake2.onend).toBeNull();
        expect(controller2.start()).toBe(false);
    });

    // 16. Anticipatory coarticulation blending
    it("16. computes anticipatory coarticulation blend during the tail of a phoneme", () => {
        const cues = [
            { viseme: "aa", time: 0.0, intensity: 0.9 },
            { viseme: "oo", time: 0.2, intensity: 0.8 },
            { viseme: "sil", time: 0.4, intensity: 0 },
        ];

        // Early in cue -> no blend yet
        const early = computeCoarticulatedCue(cues, 0.05);
        expect(early.viseme).toBe("aa");
        expect(early.nextViseme).toBe("oo");
        expect(early.blend).toBe(0);

        // Final 35% of cue (0.18 out of 0.20) -> smoothly blends toward upcoming "oo"
        const tail = computeCoarticulatedCue(cues, 0.18);
        expect(tail.viseme).toBe("aa");
        expect(tail.nextViseme).toBe("oo");
        expect(tail.blend).toBeGreaterThan(0.2);
        expect(tail.blend).toBeLessThanOrEqual(0.45);
    });

    // 17. Real-time 3-band FFT frequency estimation (low/mid/high) + silence gate
    it("17. estimates rounded, open/spread, and sibilant visemes from 3 FFT bands and closes on silence", () => {
        const sampleRate = 22050;
        const fftSize = 256;
        const binCount = fftSize / 2;
        const hzPerBin = sampleRate / fftSize;

        const makeSpectrum = (minHz: number, maxHz: number, level: number) => {
            const arr = new Uint8Array(binCount);
            for (let i = 0; i < binCount; i++) {
                const hz = i * hzPerBin;
                if (hz >= minHz && hz <= maxHz) arr[i] = level;
            }
            return arr;
        };

        // Low band (100-400 Hz) dominant -> rounded ("oo" / "oh")
        const lowDom = estimateVisemeFromFrequencyBands({
            frequencyData: makeSpectrum(100, 400, 200),
            sampleRate,
            fftSize,
            rmsEnergy: 0.5,
        });
        expect(["oo", "oh"]).toContain(lowDom.viseme);

        // Mid band (400-2000 Hz) dominant -> open vowel ("aa")
        const midDom = estimateVisemeFromFrequencyBands({
            frequencyData: makeSpectrum(400, 2000, 200),
            sampleRate,
            fftSize,
            rmsEnergy: 0.6,
        });
        expect(midDom.viseme).toBe("aa");

        // High band (2000-6000 Hz) dominant -> sibilant ("ch")
        const highDom = estimateVisemeFromFrequencyBands({
            frequencyData: makeSpectrum(2000, 6000, 200),
            sampleRate,
            fftSize,
            rmsEnergy: 0.45,
        });
        expect(highDom.viseme).toBe("ch");

        // Below silence threshold -> neutral "sil"
        const silent = estimateVisemeFromFrequencyBands({
            frequencyData: makeSpectrum(400, 2000, 200),
            sampleRate,
            fftSize,
            rmsEnergy: 0.01,
        });
        expect(silent.viseme).toBe("sil");
        expect(silent.intensity).toBe(0);
    });

    // 18. Shared AudioContext pre-decode cache reuses decoded AudioBuffer without re-decoding
    it("18. pre-decodes AudioBuffer into the shared AudioContext cache and reuses it", async () => {
        const mockCtx = createMockAudioContext();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (globalThis as any).window = { AudioContext: function () { return mockCtx; } };

        const service = new AvatarAudioService();
        const audio = makeValidAudioBase64(11);
        const buf1 = await service.predecodeAudio(audio);
        expect(buf1).not.toBeNull();
        expect(mockCtx.decodeAudioData).toHaveBeenCalledTimes(1);

        // Same chunk returns cached decode promise without invoking decodeAudioData again
        const buf2 = await service.predecodeAudio(audio);
        expect(buf2).toBe(buf1);
        expect(mockCtx.decodeAudioData).toHaveBeenCalledTimes(1);
    });

    // 19. First-question synthesize() waits for WASM worker init instead of skipping straight to fallback
    it("19. waits for Piper WASM init on the first call so Question 1 uses Tier 1 Web Worker", async () => {
        vi.resetModules();
        const validAudio = makeValidAudioBase64(13);

        class ReadyWorker {
            onmessage: ((e: MessageEvent) => void) | null = null;
            onerror: ((e: ErrorEvent) => void) | null = null;
            postMessage(data: { id: number; type: string }) {
                if (data.type === "init") {
                    setTimeout(() => {
                        this.onmessage?.({ data: { id: data.id, type: "init_ok" } } as MessageEvent);
                    }, 50);
                } else if (data.type === "synthesize") {
                    queueMicrotask(() => {
                        this.onmessage?.({
                            data: {
                                id: data.id,
                                type: "synthesize_ok",
                                audio_base64: validAudio,
                                duration_seconds: 1.2,
                                sample_rate: 22050,
                            },
                        } as MessageEvent);
                    });
                }
            }
            terminate() {}
        }

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (globalThis as any).window = {};
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (globalThis as any).Worker = ReadyWorker;

        const { piperWasmService } = await import("../src/services/piperWasmService");
        expect(piperWasmService.isReady()).toBe(false);

        const synthPromise = piperWasmService.synthesize("Welcome to your first question.");
        await vi.advanceTimersByTimeAsync(100);
        const result = await synthPromise;

        expect(piperWasmService.isReady()).toBe(true);
        expect(result).not.toBeNull();
        expect(result?.audio_base64).toBe(validAudio);
        expect(result?.engine).toContain("Piper WASM Worker");
    });
});
