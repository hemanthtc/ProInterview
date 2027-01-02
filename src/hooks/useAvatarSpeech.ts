"use client";

import { useState, useCallback, useRef, useEffect } from "react";
import { avatarAudioService, validateAudioBase64, type PlaybackResult, type VisemeCue } from "@/services/avatarAudioService";
import { piperWasmService } from "@/services/piperWasmService";
import { browserVoiceAvailable } from "@/utils/speakInterview";
import { followBrowserSpeech, words } from "@/utils/wordTiming";
import { wordToVisemes } from "@/utils/lipSync";
import { type AvatarState } from "@/components/Avatar/RealisticHumanRenderer";

export interface UseAvatarSpeechOptions {
    ttsEndpoint?: string;
    defaultSpeed?: number;
    onStart?: () => void;
    onPrepared?: (kind: "Neural voice" | "Browser voice" | "Text only") => Promise<void>;
    onWord?: (index: number) => void;
    onEnd?: () => void;
}

export interface UseAvatarSpeechReturn {
    state: AvatarState;
    currentViseme: string;
    visemeIntensity: number;
    audioEnergy: number;
    isSpeaking: boolean;
    speak: (text: string, speed?: number) => Promise<void>;
    stop: () => void;
    setState: (state: AvatarState) => void;
}

interface SynthesizedAudioPayload {
    audio_base64: string;
    visemes: VisemeCue[];
    wordStarts?: number[];
    source: "wasm" | "server";
}

function splitIntoSentences(text: string): string[] {
    // Only split at real sentence boundaries (punctuation followed by whitespace or newline),
    // not inside tokens like "Node.js", "3.5", or "e.g."
    const rawChunks = text
        .split(/(?<=[.!?])\s+|\n+/)
        .map((c) => c.trim())
        .filter(Boolean);

    if (rawChunks.length === 0) return [text];

    // Group adjacent short/medium sentences into natural ~240-char chunks so the TTS engine
    // uses a brief natural pause at "." instead of a 1s+ stop-start round-trip per sentence.
    const MAX_CHUNK_CHARS = 240;
    const chunks: string[] = [];
    for (const part of rawChunks) {
        if (chunks.length > 0 && chunks[chunks.length - 1].length + part.length + 1 <= MAX_CHUNK_CHARS) {
            chunks[chunks.length - 1] += " " + part;
        } else {
            chunks.push(part);
        }
    }
    return chunks;
}

export function useAvatarSpeech(options: UseAvatarSpeechOptions = {}): UseAvatarSpeechReturn {
    const events = useRef(options);
    useEffect(() => { events.current = options; }, [options]);
    const stopTracking = useRef<(() => void) | null>(null);
    const {
        ttsEndpoint = "/api/tts/synthesize",
        defaultSpeed = 1.0,
        onStart,
        onEnd,
    } = options;

    const [state, setState] = useState<AvatarState>("idle");
    const [currentViseme, setCurrentViseme] = useState<string>("sil");
    const [visemeIntensity, setVisemeIntensity] = useState<number>(0);
    const [audioEnergy, setAudioEnergy] = useState<number>(0);

    const isSpeaking = state === "speaking";
    const abortControllerRef = useRef<AbortController | null>(null);
    const requestIdRef = useRef(0);
    const isActiveRef = useRef(false);
    const hasStartedRef = useRef(false);
    const fallbackTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const fallbackRafRef = useRef<number | null>(null);
    const boundaryTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const lastVisemeUpdateRef = useRef(0);
    const lastVisemeValueRef = useRef("sil");
    const lastEnergyUpdateRef = useRef(0);
    const lastEnergyValueRef = useRef(0);
    const onStartRef = useRef(onStart);
    const onEndRef = useRef(onEnd);

    useEffect(() => {
        onStartRef.current = onStart;
        onEndRef.current = onEnd;
    }, [onStart, onEnd]);

    const handleVisemeUpdate = useCallback((v: string, intensity: number) => {
        const now = typeof performance !== "undefined" ? performance.now() : Date.now();
        if (v !== lastVisemeValueRef.current || now - lastVisemeUpdateRef.current >= 75) {
            lastVisemeValueRef.current = v;
            lastVisemeUpdateRef.current = now;
            setCurrentViseme(v);
            setVisemeIntensity(intensity);
        }
    }, []);

    const handleEnergyUpdate = useCallback((energy: number) => {
        const now = typeof performance !== "undefined" ? performance.now() : Date.now();
        if (now - lastEnergyUpdateRef.current >= 90 && Math.abs(energy - lastEnergyValueRef.current) > 0.06) {
            lastEnergyUpdateRef.current = now;
            lastEnergyValueRef.current = energy;
            setAudioEnergy(energy);
        }
    }, []);

    const cleanupFallback = useCallback(() => {
        stopTracking.current?.();
        stopTracking.current = null;
        if (boundaryTimeoutRef.current) {
            clearTimeout(boundaryTimeoutRef.current);
            boundaryTimeoutRef.current = null;
        }
        if (fallbackTimerRef.current) {
            clearInterval(fallbackTimerRef.current);
            fallbackTimerRef.current = null;
        }
        if (fallbackRafRef.current !== null && typeof cancelAnimationFrame === "function") {
            cancelAnimationFrame(fallbackRafRef.current);
            fallbackRafRef.current = null;
        }
        if (typeof window !== "undefined" && "speechSynthesis" in window) {
            try {
                window.speechSynthesis.cancel();
            } catch {}
        }
        avatarAudioService.liveLipSync.active = false;
        avatarAudioService.liveLipSync.viseme = "sil";
        avatarAudioService.liveLipSync.intensity = 0;
        avatarAudioService.liveLipSync.energy = 0;
        avatarAudioService.liveLipSync.nextViseme = "sil";
        avatarAudioService.liveLipSync.nextIntensity = 0;
        avatarAudioService.liveLipSync.blend = 0;
    }, []);

    const resetMouthState = useCallback(() => {
        setState("idle");
        setCurrentViseme("sil");
        setVisemeIntensity(0);
        setAudioEnergy(0);
    }, []);

    const notifyStartOnce = useCallback((requestId: number) => {
        if (requestId !== requestIdRef.current) return;
        if (!hasStartedRef.current) {
            hasStartedRef.current = true;
            setState("speaking");
            onStartRef.current?.();
        }
    }, []);

    const notifyEndOnce = useCallback((requestId: number) => {
        if (requestId !== requestIdRef.current) return;
        if (isActiveRef.current) {
            isActiveRef.current = false;
            hasStartedRef.current = false;
            resetMouthState();
            onEndRef.current?.();
        } else {
            resetMouthState();
        }
    }, [resetMouthState]);

    const stopInternal = useCallback((notifyEnd: boolean) => {
        const wasActive = isActiveRef.current;
        requestIdRef.current += 1;
        isActiveRef.current = false;
        hasStartedRef.current = false;

        cleanupFallback();
        if (abortControllerRef.current) {
            try {
                abortControllerRef.current.abort();
            } catch {}
            abortControllerRef.current = null;
        }
        avatarAudioService.stopPlayback();
        resetMouthState();

        if (notifyEnd && wasActive) {
            onEndRef.current?.();
        }
    }, [cleanupFallback, resetMouthState]);

    const stop = useCallback(() => {
        stopInternal(true);
    }, [stopInternal]);

    // Background pre-warm probe on mount + clean cancellation on unmount
    useEffect(() => {
        if (typeof window !== "undefined") {
            piperWasmService.init().catch(() => {});
            fetch(ttsEndpoint, { method: "GET" }).catch(() => {});
        }
        return () => {
            stopInternal(false);
        };
    }, [ttsEndpoint, stopInternal]);

    const speakBrowserFallback = useCallback(
        async (cleanText: string, speed: number, requestId: number, offset = 0): Promise<void> => {
            if (requestId !== requestIdRef.current) return;

            if (typeof window === "undefined" || !window.speechSynthesis || typeof SpeechSynthesisUtterance === "undefined") {
                await events.current.onPrepared?.("Text only");
                notifyEndOnce(requestId);
                return;
            }

            cleanupFallback();
            if (requestId !== requestIdRef.current) return;

            if (events.current.onPrepared && !(await browserVoiceAvailable().catch(() => false))) {
                if (requestId !== requestIdRef.current) return;
                await events.current.onPrepared("Text only");
                notifyEndOnce(requestId);
                return;
            }
            if (requestId !== requestIdRef.current) return;
            await events.current.onPrepared?.("Browser voice");
            if (requestId !== requestIdRef.current) return;

            await new Promise<void>((resolve) => {
                let settled = false;
                const finishPlayback = () => {
                    if (settled) return;
                    settled = true;
                    if (requestId === requestIdRef.current) {
                        cleanupFallback();
                        notifyEndOnce(requestId);
                    }
                    resolve();
                };

                try {
                    const utterance = new SpeechSynthesisUtterance(cleanText);

                    // Voice selection: prioritize warm conversational voices
                    const voices = window.speechSynthesis.getVoices();
                    if (voices && voices.length > 0) {
                        const targetVoiceKeywords = [
                            "google us english",
                            "microsoft jenny online",
                            "microsoft jenny",
                            "microsoft aria online",
                            "microsoft aria",
                            "microsoft zira",
                            "samantha",
                            "microsoft guy",
                            "natural",
                            "neural",
                            "en-us",
                        ];
                        let selectedVoice: SpeechSynthesisVoice | null = null;
                        for (const kw of targetVoiceKeywords) {
                            const found = voices.find((v) => v.name.toLowerCase().includes(kw));
                            if (found) {
                                selectedVoice = found;
                                break;
                            }
                        }
                        if (!selectedVoice) {
                            selectedVoice =
                                voices.find((v) => v.lang === "en-US" || v.lang === "en_US") ||
                                voices.find((v) => v.lang?.toLowerCase().startsWith("en")) ||
                                voices[0] ||
                                null;
                        }
                        if (selectedVoice) {
                            utterance.voice = selectedVoice;
                        }
                    }

                    utterance.pitch = 0.95;
                    utterance.rate = Math.max(0.75, Math.min(1.35, speed * 0.9));
                    utterance.volume = 1.0;

                    // Sync per-word lip shapes directly to speechSynthesis word boundaries (zero React lag via liveLipSync)
                    const live = avatarAudioService.liveLipSync;
                    live.active = true;
                    live.viseme = "sil";
                    live.intensity = 0;
                    live.energy = 0;

                    let wordVisemes: string[] = [];
                    let wordVisemeIdx = 0;
                    let gotBoundaryEvent = false;
                    const fallbackWords = cleanText.split(/\s+/).filter(Boolean);
                    let fallbackWordIdx = 0;

                    const scheduleWordStep = (visemesForWord: string[], stepMs: number) => {
                        if (fallbackRafRef.current !== null && typeof cancelAnimationFrame === "function") {
                            cancelAnimationFrame(fallbackRafRef.current);
                            fallbackRafRef.current = null;
                        }
                        if (fallbackTimerRef.current) {
                            clearInterval(fallbackTimerRef.current);
                            fallbackTimerRef.current = null;
                        }
                        wordVisemes = visemesForWord;
                        wordVisemeIdx = 0;

                        const stepSec = Math.max(0.045, stepMs / 1000);
                        const getClock = () =>
                            typeof avatarAudioService.getCurrentTime === "function"
                                ? avatarAudioService.getCurrentTime()
                                : Date.now() / 1000;
                        const wordStart = getClock();
                        const intensityFor = (v: string) =>
                            v === "aa" ? 0.85 : v === "oh" ? 0.78 : v === "oo" ? 0.74 : v === "mbp" ? 0.8 : 0.65;

                        if (typeof requestAnimationFrame === "function") {
                            const tick = () => {
                                if (requestId !== requestIdRef.current || settled) {
                                    fallbackRafRef.current = null;
                                    return;
                                }
                                const elapsed = Math.max(0, getClock() - wordStart);
                                const idx = Math.floor(elapsed / stepSec);
                                if (idx >= wordVisemes.length) {
                                    live.viseme = "sil";
                                    live.intensity = 0;
                                    live.energy = 0;
                                    live.nextViseme = "sil";
                                    live.nextIntensity = 0;
                                    live.blend = 0;
                                    fallbackRafRef.current = null;
                                    return;
                                }
                                const cur = wordVisemes[idx];
                                const nxt = idx + 1 < wordVisemes.length ? wordVisemes[idx + 1] : "sil";
                                const localProgress = (elapsed - idx * stepSec) / stepSec;
                                live.viseme = cur;
                                live.intensity = intensityFor(cur);
                                live.energy = cur === "mbp" ? 0.25 : 0.75;
                                live.nextViseme = nxt;
                                live.nextIntensity = nxt === "sil" ? 0 : intensityFor(nxt);
                                live.blend = localProgress > 0.65 ? ((localProgress - 0.65) / 0.35) * 0.45 : 0;
                                fallbackRafRef.current = requestAnimationFrame(tick);
                            };
                            fallbackRafRef.current = requestAnimationFrame(tick);
                        } else {
                            const applyNext = () => {
                                if (requestId !== requestIdRef.current || settled || wordVisemeIdx >= wordVisemes.length) {
                                    live.viseme = "sil";
                                    live.intensity = 0;
                                    live.energy = 0;
                                    if (fallbackTimerRef.current) {
                                        clearInterval(fallbackTimerRef.current);
                                        fallbackTimerRef.current = null;
                                    }
                                    return;
                                }
                                const v = wordVisemes[wordVisemeIdx++];
                                live.viseme = v;
                                live.intensity = intensityFor(v);
                                live.energy = v === "mbp" ? 0.25 : 0.75;
                            };
                            applyNext();
                            if (wordVisemes.length > 1) {
                                fallbackTimerRef.current = setInterval(applyNext, Math.max(45, stepMs));
                            }
                        }
                    };

                    utterance.onboundary = (event: SpeechSynthesisEvent) => {
                        if (requestId !== requestIdRef.current || settled) return;
                        if (event.name && event.name !== "word") return;
                        gotBoundaryEvent = true;
                        const charIdx = event.charIndex ?? 0;
                        const rest = cleanText.slice(charIdx);
                        const match = rest.match(/^([A-Za-z0-9']+)/);
                        const spokenWord = match ? match[1] : "";
                        if (!spokenWord) return;
                        const visemesForWord = wordToVisemes(spokenWord);
                        const estimatedWordMs = Math.max(120, (spokenWord.length * 62) / Math.max(0.75, utterance.rate));
                        scheduleWordStep(visemesForWord, estimatedWordMs / Math.max(1, visemesForWord.length));
                    };

                    // Gentle fallback only for browsers/voices that do not emit onboundary events
                    boundaryTimeoutRef.current = setTimeout(() => {
                        if (gotBoundaryEvent || requestId !== requestIdRef.current || settled) return;
                        fallbackTimerRef.current = setInterval(() => {
                            if (gotBoundaryEvent || requestId !== requestIdRef.current || settled || fallbackWordIdx >= fallbackWords.length) {
                                live.viseme = "sil";
                                live.intensity = 0;
                                live.energy = 0;
                                if (fallbackTimerRef.current) {
                                    clearInterval(fallbackTimerRef.current);
                                    fallbackTimerRef.current = null;
                                }
                                return;
                            }
                            const w = fallbackWords[fallbackWordIdx++];
                            const vs = wordToVisemes(w);
                            live.viseme = vs[0] || "aa";
                            live.intensity = 0.7;
                            live.energy = 0.65;
                        }, Math.max(120, 260 / Math.max(0.75, utterance.rate)));
                    }, 220);

                    utterance.onstart = () => notifyStartOnce(requestId);
                    if (events.current.onWord) {
                        stopTracking.current = followBrowserSpeech(utterance, index => {
                            if (requestId === requestIdRef.current) events.current.onWord?.(offset + index);
                        });
                    }
                    utterance.onend = finishPlayback;
                    utterance.onerror = finishPlayback;

                    window.speechSynthesis.speak(utterance);
                } catch {
                    finishPlayback();
                }
            });
        },
        [cleanupFallback, notifyStartOnce, notifyEndOnce]
    );

    const speak = useCallback(
        async (text: string, speed?: number) => {
            const cleanText = text
                .replace(/\[MODE:(?:CHAT|CODE|DRAW)\]/gi, "")
                .replace(/\[TERMINATE\]/gi, "")
                .trim();

            if (!cleanText) return;

            avatarAudioService.unlockAudioContext();

            // Cancel any previous active utterance silently (avoids duplicate onEnd callbacks)
            stopInternal(false);

            const myRequestId = ++requestIdRef.current;
            isActiveRef.current = true;
            hasStartedRef.current = false;
            setState("thinking");

            const abortController = new AbortController();
            abortControllerRef.current = abortController;

            let offset = 0;
            const sentences = splitIntoSentences(cleanText);
            const actualSpeed = speed || defaultSpeed;

            const isStale = () => myRequestId !== requestIdRef.current || abortController.signal.aborted;

            // Tier 1: Client-side WebAssembly Piper Neural Voice
            const fetchWasmAudio = async (sentence: string): Promise<SynthesizedAudioPayload | null> => {
                if (isStale()) return null;
                try {
                    const wasmResult = await piperWasmService.synthesize(sentence);
                    if (isStale()) return null;
                    if (wasmResult && validateAudioBase64(wasmResult.audio_base64).ok) {
                        return {
                            audio_base64: wasmResult.audio_base64,
                            visemes: Array.isArray(wasmResult.visemes) ? wasmResult.visemes : [],
                            source: "wasm",
                        };
                    }
                } catch {
                    // Fall through to Tier 2 server API (ONNX :8001 -> :8000 -> Sarvam)
                }
                return null;
            };

            // Tier 2: Server API routing (Piper ONNX :8001 -> HumanAI :8000 -> Sarvam neural TTS)
            const fetchServerAudio = async (sentence: string): Promise<SynthesizedAudioPayload | null> => {
                if (isStale()) return null;
                try {
                    const res = await fetch(ttsEndpoint, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ text: sentence, speed: actualSpeed }),
                        signal: AbortSignal.any([abortController.signal, AbortSignal.timeout(30000)]),
                    });
                    if (!res.ok || isStale()) return null;
                    const data = await res.json();
                    if (isStale()) return null;
                    if (data && validateAudioBase64(data.audio_base64).ok) {
                        return {
                            audio_base64: data.audio_base64,
                            wordStarts: Array.isArray(data.word_starts) ? data.word_starts : undefined,
                            visemes: Array.isArray(data.visemes) ? data.visemes : [],
                            source: "server",
                        };
                    }
                } catch (fetchErr: unknown) {
                    if (fetchErr instanceof Error && fetchErr.name === "AbortError") {
                        return null;
                    }
                }
                return null;
            };

            // Preserve exact fallback order: Tier 1 WASM -> Tier 2 Server (ONNX -> Sarvam)
            const fetchPreferredAudio = async (sentence: string): Promise<SynthesizedAudioPayload | null> => {
                const wasm = await fetchWasmAudio(sentence);
                if (wasm) return wasm;
                if (isStale()) return null;
                return await fetchServerAudio(sentence);
            };

            const playPayload = async (
                payload: SynthesizedAudioPayload,
                sentence: string
            ): Promise<PlaybackResult> => {
                if (isStale()) return { status: "cancelled" };
                if (!hasStartedRef.current && events.current.onPrepared) {
                    const decoded = await avatarAudioService.predecodeAudio(payload.audio_base64);
                    if (isStale()) return { status: "cancelled" };
                    if (!decoded?.duration) return { status: "error", error: "Audio unavailable" };
                    await events.current.onPrepared("Neural voice");
                    if (isStale()) return { status: "cancelled" };
                }
                return await avatarAudioService.playSpeechWithVisemes(
                    payload.audio_base64,
                    payload.visemes,
                    handleVisemeUpdate,
                    () => {},
                    handleEnergyUpdate,
                    sentence,
                    {
                        start: () => notifyStartOnce(myRequestId),
                        word: index => { if (!isStale()) events.current.onWord?.(offset + index); },
                        times: payload.wordStarts,
                    }
                );
            };

            try {
                let nextPromise: Promise<SynthesizedAudioPayload | null> | null = fetchPreferredAudio(sentences[0]);

                for (let i = 0; i < sentences.length; i++) {
                    if (isStale()) return;

                    const sentence = sentences[i];
                    let payload = nextPromise ? await nextPromise : await fetchPreferredAudio(sentence);
                    nextPromise = null;

                    if (isStale()) return;

                    // If no audio came back from Tier 1 + Tier 2, speak ONLY remaining sentences via emergency fallback
                    if (!payload) {
                        const remaining = sentences.slice(i).join(" ");
                        await speakBrowserFallback(remaining, actualSpeed, myRequestId, offset);
                        return;
                    }

                    // Prefetch AND pre-decode next sentence's AudioBuffer while current sentence plays
                    if (i + 1 < sentences.length) {
                        nextPromise = fetchPreferredAudio(sentences[i + 1]).then((nextPayload) => {
                            if (nextPayload && !isStale() && typeof avatarAudioService.predecodeAudio === "function") {
                                void avatarAudioService.predecodeAudio(nextPayload.audio_base64);
                            }
                            return nextPayload;
                        });
                    }

                    let playback = await playPayload(payload, sentence);
                    if (isStale() || playback.status === "cancelled") return;

                    // If WASM audio failed decode/playback, retry THIS SAME sentence on Tier 2 server (ONNX -> Sarvam)
                    if (playback.status === "error" && payload.source === "wasm") {
                        console.warn("[AvatarSpeech] Client WASM audio failed playback, retrying via server TTS:", playback.error);
                        const serverPayload = await fetchServerAudio(sentence);
                        if (isStale()) return;
                        if (serverPayload) {
                            payload = serverPayload;
                            playback = await playPayload(serverPayload, sentence);
                            if (isStale() || playback.status === "cancelled") return;
                        }
                    }

                    // If playback still failed (never silently skip a sentence, never replay completed sentences 0..i-1)
                    if (playback.status === "error") {
                        console.warn("[AvatarSpeech] Neural audio playback failed, using browser emergency fallback for remaining text:", playback.error);
                        const remaining = sentences.slice(i).join(" ");
                        await speakBrowserFallback(remaining, actualSpeed, myRequestId, offset);
                        return;
                    }
                    offset += words(sentence).length;
                }

                if (!isStale()) {
                    notifyEndOnce(myRequestId);
                }
            } catch (err: unknown) {
                if (isStale() || (err instanceof Error && err.name === "AbortError")) return;
                console.warn("[AvatarSpeech] Error in neural synthesis, activating fallback:", err);
                await speakBrowserFallback(cleanText, actualSpeed, myRequestId);
            }
        },
        [
            ttsEndpoint,
            defaultSpeed,
            stopInternal,
            speakBrowserFallback,
            handleVisemeUpdate,
            handleEnergyUpdate,
            notifyStartOnce,
            notifyEndOnce,
        ]
    );

    return {
        state,
        currentViseme,
        visemeIntensity,
        audioEnergy,
        isSpeaking,
        speak,
        stop,
        setState,
    };
}
