/**
 * Client-Side WebAssembly Piper Neural Text-to-Speech Service.
 * Runs Piper ONNX inference inside a dedicated Web Worker so heavy single-threaded
 * WASM synthesis never blocks the browser's main UI thread (clicks, typing, 3D avatar).
 *
 * Benefits for AWS Amplify:
 * - 0 Backend Python daemons or extra ports (no 8001 / 8000)
 * - 0 Extra terminals opened locally
 * - 100% identical en_US-lessac voice quality and natural human tone
 * - Cached permanently in browser OPFS (Origin Private File System)
 * - Synchronizes with 3D ARKit avatar visemes in real-time
 */

import { VisemeCue } from "./avatarAudioService";
import { buildWeightedVisemes } from "@/utils/lipSync";

export interface PiperWasmSynthesisResult {
    audio_base64: string;
    sample_rate: number;
    duration_seconds: number;
    visemes: VisemeCue[];
    engine: string;
}

type PendingRequest = {
    resolve: (value: unknown) => void;
    reject: (reason?: unknown) => void;
    timer: ReturnType<typeof setTimeout>;
};

class PiperWasmService {
    private worker: Worker | null = null;
    private ready = false;
    private initPromise: Promise<boolean> | null = null;
    private downloadProgress = 0;
    private voiceId = "en_US-lessac-medium" as const;
    private isUnavailable = false;
    private nextRequestId = 1;
    private pending = new Map<number, PendingRequest>();

    private getWorker(): Worker | null {
        if (typeof window === "undefined" || typeof Worker === "undefined") {
            return null;
        }
        if (this.worker) return this.worker;

        try {
            const worker = new Worker(
                new URL("../workers/piperWasmWorker.ts", import.meta.url),
                { type: "module" }
            );

            worker.onmessage = (event: MessageEvent) => {
                const msg = event.data;
                if (!msg || typeof msg !== "object") return;

                if (msg.type === "progress" && typeof msg.progress === "number") {
                    this.downloadProgress = msg.progress;
                    return;
                }

                const pendingReq = this.pending.get(msg.id);
                if (!pendingReq) return;
                clearTimeout(pendingReq.timer);
                this.pending.delete(msg.id);

                if (msg.type === "error") {
                    pendingReq.reject(new Error(msg.error || "Piper WASM worker error"));
                } else {
                    pendingReq.resolve(msg);
                }
            };

            worker.onerror = (event) => {
                console.warn("[PiperWasm] Worker unavailable, falling back to server/browser TTS:", event?.message || event);
                this.failAllPending(new Error(event?.message || "Piper WASM worker failed"));
                this.isUnavailable = true;
                this.ready = false;
                this.terminateWorker();
            };

            this.worker = worker;
            return worker;
        } catch (err) {
            console.warn("[PiperWasm] Failed to spawn Web Worker (falling back):", (err as Error)?.message || err);
            this.isUnavailable = true;
            return null;
        }
    }

    private failAllPending(err: Error) {
        for (const [, req] of this.pending) {
            clearTimeout(req.timer);
            req.reject(err);
        }
        this.pending.clear();
    }

    private terminateWorker() {
        if (this.worker) {
            try {
                this.worker.terminate();
            } catch {}
            this.worker = null;
        }
    }

    private sendWorkerRequest<T>(payload: Record<string, unknown>, timeoutMs: number): Promise<T> {
        const worker = this.getWorker();
        if (!worker) {
            return Promise.reject(new Error("Web Worker unavailable"));
        }

        const id = this.nextRequestId++;
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error("Piper WASM worker request timed out"));
            }, timeoutMs);

            this.pending.set(id, {
                resolve: resolve as (v: unknown) => void,
                reject,
                timer,
            });
            worker.postMessage({ id, ...payload });
        });
    }

    /**
     * Pre-warms and downloads the neural model inside a background Web Worker.
     */
    async init(): Promise<boolean> {
        if (typeof window === "undefined" || typeof Worker === "undefined") return false;
        if (this.isUnavailable) return false;
        if (this.ready) return true;
        if (this.initPromise) return this.initPromise;

        this.initPromise = (async () => {
            try {
                await this.sendWorkerRequest({ type: "init", voiceId: this.voiceId }, 45_000);
                this.ready = true;
                return true;
            } catch (err) {
                console.warn(
                    "[PiperWasm] Client WASM TTS unavailable in current browser environment (falling back to server TTS):",
                    (err as Error)?.message || err
                );
                this.isUnavailable = true;
                this.ready = false;
                this.terminateWorker();
                return false;
            }
        })();

        return this.initPromise;
    }

    /**
     * Checks if the neural model is ready for real-time client inference.
     */
    isReady(): boolean {
        return this.ready;
    }

    /**
     * Returns download progress (0 to 100) during initial first-load download.
     */
    getProgress(): number {
        return this.downloadProgress;
    }

    /**
     * Synthesizes text into 22.05kHz WAV audio and synchronized visemes off the main thread.
     */
    async synthesize(text: string): Promise<PiperWasmSynthesisResult | null> {
        if (typeof window === "undefined" || typeof Worker === "undefined") return null;
        if (this.isUnavailable) return null;

        const cleanText = text
            .replace(/\[MODE:(?:CHAT|CODE|DRAW)\]/gi, "")
            .replace(/\[TERMINATE\]/gi, "")
            .trim();

        if (!cleanText) return null;

        try {
            // Wait for Tier 1 WASM initialization (up to 12s) so Question 1 uses the Web Worker
            // whenever possible (fast on repeat OPFS-cached visits). If a first-ever cold model
            // download exceeds 12s, fall through to Tier 2 while init continues in the background.
            if (!this.ready) {
                const initPromise = this.init();
                let waitTimer: ReturnType<typeof setTimeout> | null = null;
                const ready = await Promise.race<boolean>([
                    initPromise,
                    new Promise<boolean>((resolve) => {
                        waitTimer = setTimeout(() => resolve(false), 12_000);
                    }),
                ]);
                if (waitTimer) clearTimeout(waitTimer);
                if (!ready) {
                    return null;
                }
            }

            const result = await this.sendWorkerRequest<{
                audio_base64: string;
                duration_seconds: number;
                sample_rate: number;
            }>({ type: "synthesize", text: cleanText, voiceId: this.voiceId }, 25_000);

            if (!result?.audio_base64) return null;

            const visemes = this.generateTimedVisemes(cleanText, result.duration_seconds);

            return {
                audio_base64: result.audio_base64,
                sample_rate: result.sample_rate || 22050,
                duration_seconds: result.duration_seconds,
                visemes,
                engine: "Piper WASM Worker (Client Neural)",
            };
        } catch (err) {
            console.warn("[PiperWasm] Client-side synthesis encountered error, falling back:", err);
            return null;
        }
    }

    /**
     * Converts text into weighted, digraph-aware ARKit visemes across the speech duration.
     */
    private generateTimedVisemes(text: string, durationSec: number): VisemeCue[] {
        return buildWeightedVisemes(text, durationSec);
    }
}

export const piperWasmService = new PiperWasmService();
