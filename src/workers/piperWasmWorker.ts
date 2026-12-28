/// <reference lib="webworker" />

/**
 * Dedicated Web Worker for Piper WASM + ONNX Runtime neural TTS inference.
 * Keeps heavy single-threaded WASM synthesis completely off the main UI thread
 * so React rendering, clicks, typing, and 3D avatar playback remain responsive.
 */

const ONNX_RUNTIME_VERSION = "1.31.1";
const PIPER_WASM_PATHS = {
    onnxWasm: `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ONNX_RUNTIME_VERSION}/dist/`,
    piperData: "https://cdn.jsdelivr.net/npm/@diffusionstudio/piper-wasm@1.0.0/build/piper_phonemize.data",
    piperWasm: "https://cdn.jsdelivr.net/npm/@diffusionstudio/piper-wasm@1.0.0/build/piper_phonemize.wasm",
};

type WorkerRequest =
    | { id: number; type: "init"; voiceId: string }
    | { id: number; type: "synthesize"; text: string; voiceId: string };

type WorkerResponse =
    | { id: number; type: "init_ok" }
    | { id: number; type: "progress"; progress: number }
    | {
          id: number;
          type: "synthesize_ok";
          audio_base64: string;
          duration_seconds: number;
          sample_rate: number;
      }
    | { id: number; type: "error"; error: string };

let session: { predict: (text: string) => Promise<Blob> } | null = null;
let initPromise: Promise<void> | null = null;

async function ensureSession(voiceId: string): Promise<{ predict: (text: string) => Promise<Blob> }> {
    if (session) return session;
    if (initPromise) {
        await initPromise;
        if (session) return session;
    }

    initPromise = (async () => {
        // Keep onnxruntime-web single-threaded inside this dedicated Web Worker.
        // Multi-threaded mode spawns cross-origin pthread Workers from cdn.jsdelivr.net,
        // which browsers block with SecurityError when crossOriginIsolated is true.
        const ort = await import("onnxruntime-web");
        if (ort?.env?.wasm) {
            ort.env.wasm.proxy = false;
            try {
                Object.defineProperty(ort.env.wasm, "numThreads", {
                    get: () => 1,
                    set: () => {
                        // Prevent @zahid0/piper-tts-web from overwriting numThreads to hardwareConcurrency
                    },
                    configurable: true,
                });
            } catch {
                ort.env.wasm.numThreads = 1;
            }
        }

        const tts = await import("@zahid0/piper-tts-web");
        if (!tts.TtsSession) {
            throw new Error("TtsSession unavailable in @zahid0/piper-tts-web");
        }
        const created = await tts.TtsSession.create({
            voiceId,
            wasmPaths: PIPER_WASM_PATHS,
            progress: (p) => {
                if (p && typeof p.loaded === "number" && typeof p.total === "number" && p.total > 0) {
                    const msg: WorkerResponse = {
                        id: -1,
                        type: "progress",
                        progress: Math.round((p.loaded * 100) / p.total),
                    };
                    self.postMessage(msg);
                }
            },
        });
        session = created;
    })();

    try {
        await initPromise;
    } catch (err) {
        initPromise = null;
        throw err;
    }

    if (!session) {
        throw new Error("Failed to initialize Piper WASM session");
    }
    return session;
}

function arrayBufferToBase64(arrayBuffer: ArrayBuffer): string {
    const bytes = new Uint8Array(arrayBuffer);
    let binary = "";
    const chunkSize = 8192;
    for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunkSize)));
    }
    return btoa(binary);
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
    const data = event.data;
    if (!data || typeof data.id !== "number") return;

    try {
        if (data.type === "init") {
            await ensureSession(data.voiceId);
            const msg: WorkerResponse = { id: data.id, type: "init_ok" };
            self.postMessage(msg);
            return;
        }

        if (data.type === "synthesize") {
            const activeSession = await ensureSession(data.voiceId);
            const wavBlob = await activeSession.predict(data.text);
            if (!wavBlob) {
                throw new Error("Piper WASM returned empty audio blob");
            }
            const arrayBuffer = await wavBlob.arrayBuffer();
            const pcmBytes = Math.max(0, arrayBuffer.byteLength - 44);
            const duration_seconds = Math.max(0.5, pcmBytes / 44100);
            const audio_base64 = arrayBufferToBase64(arrayBuffer);

            const msg: WorkerResponse = {
                id: data.id,
                type: "synthesize_ok",
                audio_base64,
                duration_seconds,
                sample_rate: 22050,
            };
            self.postMessage(msg);
        }
    } catch (err) {
        const msg: WorkerResponse = {
            id: data.id,
            type: "error",
            error: err instanceof Error ? err.message : String(err),
        };
        self.postMessage(msg);
    }
};
