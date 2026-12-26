"use client";

import { useState, useCallback, useRef, useEffect } from "react";
import { avatarAudioService } from "@/services/avatarAudioService";
import { piperWasmService } from "@/services/piperWasmService";
import { wordToVisemes } from "@/utils/lipSync";
import { type AvatarState } from "@/components/Avatar/RealisticHumanRenderer";

export interface UseAvatarSpeechOptions {
    ttsEndpoint?: string;
    defaultSpeed?: number;
    onStart?: () => void;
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
    const lastVisemeUpdateRef = useRef(0);
    const lastVisemeValueRef = useRef("sil");
    const lastEnergyUpdateRef = useRef(0);
    const lastEnergyValueRef = useRef(0);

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

    // Background pre-warm probe on mount so client neural model is loaded and ready
    useEffect(() => {
        if (typeof window !== "undefined") {
            piperWasmService.init().catch(() => {});
            fetch(ttsEndpoint, { method: "GET" }).catch(() => {});
        }
    }, [ttsEndpoint]);

    const fallbackTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

    const cleanupFallback = useCallback(() => {
        if (fallbackTimerRef.current) {
            clearInterval(fallbackTimerRef.current);
            fallbackTimerRef.current = null;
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
    }, []);

    const speakBrowserFallback = useCallback(
        async (cleanText: string, speed: number) => {
            if (typeof window === "undefined" || !("speechSynthesis" in window)) {
                setState("idle");
                onEnd?.();
                return;
            }

            cleanupFallback();
            setState("speaking");
            onStart?.();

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
            utterance.rate = Math.max(0.75, Math.min(1.35, speed * 0.90));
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
                if (fallbackTimerRef.current) {
                    clearInterval(fallbackTimerRef.current);
                    fallbackTimerRef.current = null;
                }
                wordVisemes = visemesForWord;
                wordVisemeIdx = 0;

                const applyNext = () => {
                    if (wordVisemeIdx >= wordVisemes.length) {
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
                    live.intensity = v === "aa" ? 0.85 : v === "oh" ? 0.78 : v === "oo" ? 0.74 : v === "mbp" ? 0.8 : 0.65;
                    live.energy = v === "mbp" ? 0.25 : 0.75;
                };

                applyNext();
                if (wordVisemes.length > 1) {
                    fallbackTimerRef.current = setInterval(applyNext, Math.max(45, stepMs));
                }
            };

            utterance.onboundary = (event: SpeechSynthesisEvent) => {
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
            const boundaryCheckTimeout = setTimeout(() => {
                if (gotBoundaryEvent) return;
                fallbackTimerRef.current = setInterval(() => {
                    if (gotBoundaryEvent || fallbackWordIdx >= fallbackWords.length) {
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

            const finishPlayback = () => {
                clearTimeout(boundaryCheckTimeout);
                cleanupFallback();
                setState("idle");
                setCurrentViseme("sil");
                setVisemeIntensity(0);
                setAudioEnergy(0);
                onEnd?.();
            };

            utterance.onend = finishPlayback;
            utterance.onerror = finishPlayback;

            window.speechSynthesis.speak(utterance);
        },
        [cleanupFallback, onStart, onEnd]
    );

    const stop = useCallback(() => {
        cleanupFallback();
        if (abortControllerRef.current) {
            try {
                abortControllerRef.current.abort();
            } catch {}
            abortControllerRef.current = null;
        }
        avatarAudioService.stopPlayback();
        setState("idle");
        setCurrentViseme("sil");
        setVisemeIntensity(0);
        setAudioEnergy(0);
        onEnd?.();
    }, [cleanupFallback, onEnd]);

    const speak = useCallback(
        async (text: string, speed?: number) => {
            const cleanText = text
                .replace(/\[MODE:(?:CHAT|CODE|DRAW)\]/gi, "")
                .replace(/\[TERMINATE\]/gi, "")
                .trim();

            if (!cleanText) return;

            avatarAudioService.unlockAudioContext();
            stop();
            setState("thinking");

            const abortController = new AbortController();
            abortControllerRef.current = abortController;

            const sentences = splitIntoSentences(cleanText);
            const actualSpeed = speed || defaultSpeed;

            const fetchSentenceAudio = async (sentence: string) => {
                if (abortController.signal.aborted) return { audio_base64: null };

                // 1. Client-Side WebAssembly Piper Neural Voice (Serverless, 0 extra ports, works on AWS Amplify)
                try {
                    const wasmResult = await piperWasmService.synthesize(sentence);
                    if (wasmResult && wasmResult.audio_base64) {
                        return wasmResult;
                    }
                } catch {
                    // Fall through to server API or browser fallback
                }

                if (abortController.signal.aborted) return { audio_base64: null };

                // 2. Server API fallback (if backend endpoint available)
                try {
                    const res = await fetch(ttsEndpoint, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ text: sentence, speed: actualSpeed }),
                        signal: abortController.signal,
                    });
                    if (!res.ok) {
                        return { audio_base64: null };
                    }
                    return await res.json();
                } catch (fetchErr: unknown) {
                    if (fetchErr instanceof Error && fetchErr.name === "AbortError") {
                        return { audio_base64: null };
                    }
                    return { audio_base64: null };
                }
            };

            try {
                if (sentences.length === 1) {
                    const data = await fetchSentenceAudio(sentences[0]);
                    if (abortController.signal.aborted) return;
                    if (!data || !data.audio_base64) {
                        // Local daemon offline / AWS Amplify serverless mode -> activate high-clarity browser voice
                        console.info("[AvatarSpeech] Piper daemon offline on Amplify. Falling back to browser speech synthesis.");
                        await speakBrowserFallback(cleanText, actualSpeed);
                        return;
                    }
                    setState("speaking");
                    onStart?.();
                    await new Promise<void>((resolve) => {
                        avatarAudioService.playSpeechWithVisemes(
                            data.audio_base64,
                            data.visemes || [],
                            handleVisemeUpdate,
                            () => { resolve(); },
                            handleEnergyUpdate,
                            sentences[0]
                        );
                    });
                    setState("idle");
                    setCurrentViseme("sil");
                    setVisemeIntensity(0);
                    setAudioEnergy(0);
                    onEnd?.();
                    return;
                }

                // Pipelined multi-sentence streaming
                let nextPromise = fetchSentenceAudio(sentences[0]);
                let isFirst = true;

                for (let i = 0; i < sentences.length; i++) {
                    if (abortController.signal.aborted) return;

                    const currentData = await nextPromise;
                    if (abortController.signal.aborted) return;

                    if (!currentData || !currentData.audio_base64) {
                        if (isFirst) {
                            // If primary sentence has no neural audio, fallback for entire utterance
                            console.info("[AvatarSpeech] Piper daemon offline on Amplify. Falling back to browser speech synthesis.");
                            await speakBrowserFallback(cleanText, actualSpeed);
                            return;
                        }
                        continue;
                    }

                    // Prefetch next sentence only after confirming current TTS synthesis returned audio
                    if (i + 1 < sentences.length) {
                        nextPromise = fetchSentenceAudio(sentences[i + 1]);
                    }

                    if (isFirst) {
                        setState("speaking");
                        onStart?.();
                        isFirst = false;
                    }

                    await new Promise<void>((resolve) => {
                        avatarAudioService.playSpeechWithVisemes(
                            currentData.audio_base64,
                            currentData.visemes || [],
                            handleVisemeUpdate,
                            () => { resolve(); },
                            handleEnergyUpdate,
                            sentences[i]
                        );
                    });
                }

                if (!abortController.signal.aborted) {
                    setState("idle");
                    setCurrentViseme("sil");
                    setVisemeIntensity(0);
                    setAudioEnergy(0);
                    onEnd?.();
                }
            } catch (err: unknown) {
                if (err instanceof Error && err.name === "AbortError") return;
                console.warn("[AvatarSpeech] Error in neural synthesis, activating fallback:", err);
                await speakBrowserFallback(cleanText, actualSpeed);
            }
        },
        [ttsEndpoint, defaultSpeed, stop, onStart, onEnd, speakBrowserFallback, handleVisemeUpdate, handleEnergyUpdate]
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
