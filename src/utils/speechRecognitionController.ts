/**
 * Reliable, testable lifecycle controller for browser Web Speech API (SpeechRecognition).
 *
 * Guarantees:
 * - Prevents duplicate start/stop calls.
 * - Never restarts after manual stop, interview end, component cleanup, or permission denial.
 * - Restarts cleanly after unexpected termination while the user still intends to speak.
 * - Preserves previously captured speech across restarts using assembleSpeechResults.
 * - Surfaces clear, actionable user-facing error notices.
 */

import { assembleSpeechResults, type SpeechTranscriptItem } from "./speechTranscript";

export interface SpeechRecognitionLike {
    continuous: boolean;
    interimResults: boolean;
    lang: string;
    onstart: (() => void) | null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    onresult: ((event: any) => void) | null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    onerror: ((event: any) => void) | null;
    onend: (() => void) | null;
    start: () => void;
    stop: () => void;
    abort?: () => void;
}

export interface SpeechRecognitionControllerCallbacks {
    createRecognition: () => SpeechRecognitionLike | null;
    getLanguage?: () => string;
    getBaseText?: () => string;
    onListeningChange: (listening: boolean) => void;
    onTranscript: (fullText: string, finalText: string, newFinalSegment: string) => void;
    onErrorNotice: (message: string) => void;
    isInterviewEnded: () => boolean;
}

export class SpeechRecognitionController {
    private recognition: SpeechRecognitionLike | null = null;
    private callbacks: SpeechRecognitionControllerCallbacks;
    private userWantsListening = false;
    private isRunning = false;
    private permissionDenied = false;
    private destroyed = false;
    private restartTimer: ReturnType<typeof setTimeout> | null = null;
    private consecutiveNetworkErrors = 0;
    private committedText = "";
    private latestFinalText = "";
    private restartDelayMs: number;
    private maxNetworkRetries: number;

    constructor(
        callbacks: SpeechRecognitionControllerCallbacks,
        options?: { restartDelayMs?: number; maxNetworkRetries?: number }
    ) {
        this.callbacks = callbacks;
        this.restartDelayMs = options?.restartDelayMs ?? 180;
        this.maxNetworkRetries = options?.maxNetworkRetries ?? 2;
    }

    public isListening(): boolean {
        return this.userWantsListening && !this.destroyed && !this.permissionDenied && !this.callbacks.isInterviewEnded();
    }

    public updateCallbacks(next: Partial<SpeechRecognitionControllerCallbacks>): void {
        this.callbacks = { ...this.callbacks, ...next };
    }

    private clearRestartTimer(): void {
        if (this.restartTimer !== null) {
            clearTimeout(this.restartTimer);
            this.restartTimer = null;
        }
    }

    private ensureInstance(): SpeechRecognitionLike | null {
        if (this.destroyed) return null;
        if (this.recognition) return this.recognition;

        const instance = this.callbacks.createRecognition();
        if (!instance) return null;

        instance.continuous = true;
        instance.interimResults = true;
        if (this.callbacks.getLanguage) {
            try {
                instance.lang = this.callbacks.getLanguage() || "en-IN";
            } catch {}
        }

        instance.onstart = () => {
            if (this.destroyed || this.callbacks.isInterviewEnded()) {
                this.safeStopInstance();
                return;
            }
            this.isRunning = true;
            this.consecutiveNetworkErrors = 0;
            this.callbacks.onListeningChange(true);
        };

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        instance.onresult = (event: any) => {
            if (this.destroyed || this.callbacks.isInterviewEnded()) return;
            this.consecutiveNetworkErrors = 0;

            const results: ArrayLike<SpeechTranscriptItem> | undefined = event?.results;
            if (!results || results.length === 0) return;

            const prevFinal = this.latestFinalText;
            const { fullText, finalOnlyText } = assembleSpeechResults(this.committedText, results);

            // Guard against empty/partial overwrite wiping previously captured speech
            if (!fullText && (this.committedText || this.latestFinalText)) {
                return;
            }

            // Compute newly finalized segment for Voice Coach metrics
            let newFinalSegment = "";
            const startIdx = typeof event?.resultIndex === "number" ? event.resultIndex : 0;
            for (let i = startIdx; i < results.length; i++) {
                const item = results[i];
                if (item?.isFinal) {
                    const seg = item[0]?.transcript?.trim();
                    if (seg) newFinalSegment = [newFinalSegment, seg].filter(Boolean).join(" ");
                }
            }

            if (finalOnlyText.length >= prevFinal.length) {
                this.latestFinalText = finalOnlyText;
            }

            this.callbacks.onTranscript(fullText || prevFinal, this.latestFinalText, newFinalSegment);
        };

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        instance.onerror = (event: any) => {
            const err = String(event?.error || "");

            if (err === "no-speech" || err === "aborted") {
                return;
            }

            if (err === "not-allowed" || err === "service-not-allowed") {
                this.permissionDenied = true;
                this.userWantsListening = false;
                this.clearRestartTimer();
                this.safeStopInstance();
                this.callbacks.onListeningChange(false);
                this.callbacks.onErrorNotice(
                    "Microphone access was blocked. Allow microphone permission in your browser settings and reload or retry."
                );
                return;
            }

            if (err === "audio-capture") {
                this.userWantsListening = false;
                this.clearRestartTimer();
                this.safeStopInstance();
                this.callbacks.onListeningChange(false);
                this.callbacks.onErrorNotice(
                    "No microphone detected. Check your microphone connection or system audio settings."
                );
                return;
            }

            if (err === "network") {
                this.consecutiveNetworkErrors += 1;
                if (this.consecutiveNetworkErrors >= this.maxNetworkRetries) {
                    this.userWantsListening = false;
                    this.clearRestartTimer();
                    this.safeStopInstance();
                    this.callbacks.onListeningChange(false);
                    this.callbacks.onErrorNotice(
                        "Voice recognition lost connection to the browser speech service. Please type your answer or retry the mic."
                    );
                }
                return;
            }

            if (err === "language-not-supported") {
                this.userWantsListening = false;
                this.clearRestartTimer();
                this.safeStopInstance();
                this.callbacks.onListeningChange(false);
                this.callbacks.onErrorNotice(
                    "Selected speech language is not supported by this browser. Try switching language or typing your answer."
                );
                return;
            }

            console.warn("Speech recognition notice:", err);
        };

        instance.onend = () => {
            this.isRunning = false;

            // Preserve all finalized speech captured before recognition ended/restarted
            if (this.latestFinalText) {
                this.committedText = this.latestFinalText;
            }

            const shouldRestart =
                this.userWantsListening &&
                !this.destroyed &&
                !this.permissionDenied &&
                !this.callbacks.isInterviewEnded();

            if (!shouldRestart) {
                this.callbacks.onListeningChange(false);
                return;
            }

            this.clearRestartTimer();
            this.restartTimer = setTimeout(() => {
                this.restartTimer = null;
                if (
                    !this.userWantsListening ||
                    this.destroyed ||
                    this.permissionDenied ||
                    this.callbacks.isInterviewEnded()
                ) {
                    this.callbacks.onListeningChange(false);
                    return;
                }
                this.internalStart();
            }, this.restartDelayMs);
        };

        this.recognition = instance;
        return instance;
    }

    private safeStopInstance(): void {
        if (!this.recognition) return;
        try {
            this.recognition.stop();
        } catch {
            // Ignore InvalidStateError when already stopped
        }
        this.isRunning = false;
    }

    private internalStart(): boolean {
        if (this.destroyed || this.callbacks.isInterviewEnded()) return false;
        if (this.isRunning) return true;

        const instance = this.ensureInstance();
        if (!instance) {
            this.userWantsListening = false;
            this.callbacks.onListeningChange(false);
            this.callbacks.onErrorNotice(
                "Voice input is not supported in this browser. Please use Chrome or Edge, or type your answer."
            );
            return false;
        }

        if (this.callbacks.getLanguage) {
            try {
                instance.lang = this.callbacks.getLanguage() || "en-IN";
            } catch {}
        }

        try {
            instance.start();
            this.isRunning = true;
            this.callbacks.onListeningChange(true);
            return true;
        } catch (err) {
            const name = err instanceof Error ? err.name : "";
            if (name === "InvalidStateError") {
                this.isRunning = true;
                this.callbacks.onListeningChange(true);
                return true;
            }
            this.isRunning = false;
            this.userWantsListening = false;
            this.callbacks.onListeningChange(false);
            this.callbacks.onErrorNotice(
                "Could not start microphone. Check browser microphone permissions and try again."
            );
            return false;
        }
    }

    public start(): boolean {
        if (this.destroyed || this.callbacks.isInterviewEnded()) return false;
        if (this.permissionDenied) {
            this.callbacks.onErrorNotice(
                "Microphone access was denied. Enable microphone permission in your browser settings to use voice input."
            );
            this.callbacks.onListeningChange(false);
            return false;
        }
        if (this.userWantsListening && this.isRunning) {
            return true;
        }

        this.clearRestartTimer();
        this.consecutiveNetworkErrors = 0;

        // Seed committed text from the current input box so existing typed/spoken words are preserved
        const base = this.callbacks.getBaseText?.() ?? "";
        this.committedText = base.trim();
        this.latestFinalText = this.committedText;
        this.userWantsListening = true;

        return this.internalStart();
    }

    public stop(options?: { resetBuffer?: boolean }): void {
        this.userWantsListening = false;
        this.clearRestartTimer();
        this.safeStopInstance();
        if (options?.resetBuffer) {
            this.committedText = "";
            this.latestFinalText = "";
        }
        this.callbacks.onListeningChange(false);
    }

    public toggle(): boolean {
        if (this.userWantsListening || this.isRunning) {
            this.stop();
            return false;
        }
        return this.start();
    }

    public resetTranscript(): void {
        this.committedText = "";
        this.latestFinalText = "";
    }

    public destroy(): void {
        this.destroyed = true;
        this.userWantsListening = false;
        this.clearRestartTimer();
        if (this.recognition) {
            this.recognition.onstart = null;
            this.recognition.onresult = null;
            this.recognition.onerror = null;
            this.recognition.onend = null;
            try {
                if (this.recognition.abort) {
                    this.recognition.abort();
                } else {
                    this.recognition.stop();
                }
            } catch {}
            this.recognition = null;
        }
        this.isRunning = false;
        this.committedText = "";
        this.latestFinalText = "";
    }
}
