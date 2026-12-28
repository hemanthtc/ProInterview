/**
 * Word-accurate English viseme timing, engine-cue validation, & audio-waveform alignment helper.
 *
 * Strategy:
 * 1. Prefer valid engine-provided phoneme/viseme timestamps whenever available.
 * 2. Normalize and validate all incoming viseme cues against actual decoded audio duration.
 * 3. Fall back to weighted, digraph-aware text estimates only when reliable engine timestamps are absent.
 * 4. Always modulate & gate mouth activity using real 15ms PCM RMS energy so genuine silence closes the mouth.
 */

export interface LipSyncCue {
    viseme: string;
    time: number;
    intensity: number;
}

export interface LiveLipSyncState {
    active: boolean;
    viseme: string;
    intensity: number;
    energy: number;
    nextViseme?: string;
    nextIntensity?: number;
    blend?: number;
}

const VISEME_ALIASES: Record<string, string> = {
    sil: "sil",
    silence: "sil",
    pause: "sil",
    pau: "sil",
    _: "sil",
    rest: "sil",
    aa: "aa",
    ah: "aa",
    ae: "aa",
    ay: "aa",
    aw: "aa",
    a: "aa",
    ar: "aa",
    ee: "ee",
    ey: "ee",
    ih: "ee",
    iy: "ee",
    eh: "ee",
    y: "ee",
    i: "ee",
    e: "ee",
    oo: "oo",
    uw: "oo",
    uh: "oo",
    w: "oo",
    u: "oo",
    oh: "oh",
    ao: "oh",
    ow: "oh",
    oy: "oh",
    o: "oh",
    ch: "ch",
    sh: "ch",
    jh: "ch",
    zh: "ch",
    s: "ch",
    z: "ch",
    th: "ch",
    dh: "ch",
    t: "ch",
    d: "ch",
    n: "ch",
    l: "ch",
    r: "oh",
    k: "aa",
    g: "aa",
    fv: "fv",
    f: "fv",
    v: "fv",
    mbp: "mbp",
    m: "mbp",
    b: "mbp",
    p: "mbp",
};

/**
 * Normalizes an incoming viseme/phoneme label into the canonical ARKit viseme group.
 */
export function normalizeVisemeName(raw: unknown): string | null {
    if (typeof raw !== "string") return null;
    const key = raw.trim().toLowerCase();
    if (!key) return null;
    return VISEME_ALIASES[key] ?? null;
}

/**
 * Validates, normalizes, clamps, and sorts engine-provided viseme timestamps.
 * Returns an empty array if the input is missing, malformed, or lacks usable cues.
 */
export function validateAndNormalizeVisemes(
    rawCues: unknown,
    durationSec: number
): LipSyncCue[] {
    if (!Array.isArray(rawCues) || rawCues.length === 0) return [];
    const maxTime = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : Number.POSITIVE_INFINITY;

    const valid: LipSyncCue[] = [];
    for (let i = 0; i < rawCues.length; i++) {
        const entry = rawCues[i] as Record<string, unknown> | null | undefined;
        if (!entry || typeof entry !== "object") continue;

        const viseme = normalizeVisemeName(entry.viseme);
        const time = typeof entry.time === "number" ? entry.time : Number.NaN;
        if (!viseme || !Number.isFinite(time) || time < 0) continue;
        if (time > maxTime + 0.25) continue;

        const clampedTime = Math.min(time, maxTime);
        const rawIntensity = typeof entry.intensity === "number" && Number.isFinite(entry.intensity)
            ? entry.intensity
            : (viseme === "sil" ? 0 : 0.7);
        const intensity = viseme === "sil" ? 0 : Math.max(0, Math.min(1, rawIntensity));

        valid.push({
            viseme,
            time: Math.round(clampedTime * 1000) / 1000,
            intensity: Math.round(intensity * 100) / 100,
        });
    }

    if (valid.length === 0) return [];

    // Ensure at least one valid non-silence cue exists; otherwise treat as unreliable unless purely silent
    const hasSpokenCue = valid.some((c) => c.viseme !== "sil" && c.intensity > 0);
    if (!hasSpokenCue) return [];

    valid.sort((a, b) => a.time - b.time);

    // Ensure neutral closing cue at start/end
    if (valid[0].time > 0.05) {
        valid.unshift({ viseme: "sil", time: 0, intensity: 0 });
    }
    if (Number.isFinite(maxTime) && valid[valid.length - 1].viseme !== "sil") {
        valid.push({ viseme: "sil", time: Math.round(maxTime * 1000) / 1000, intensity: 0 });
    }

    return valid;
}

/**
 * Converts a single English word into an ordered sequence of visemes,
 * recognizing common digraphs and vowel clusters instead of naive 1-char splits.
 */
export function wordToVisemes(rawWord: string): string[] {
    const word = rawWord.toLowerCase().replace(/[^a-z']/g, "").replace(/'/g, "");
    if (!word) return [];

    const out: string[] = [];
    let i = 0;

    while (i < word.length) {
        const pair = word.slice(i, i + 2);
        const ch = word[i];

        if (pair === "th" || pair === "sh" || pair === "ch" || pair === "zh" || pair === "ng") {
            out.push("ch");
            i += 2;
            continue;
        }
        if (pair === "ph") {
            out.push("fv");
            i += 2;
            continue;
        }
        if (pair === "oo" || pair === "ou" || pair === "ue" || pair === "ew" || pair === "wh") {
            out.push("oo");
            i += 2;
            continue;
        }
        if (pair === "ee" || pair === "ea" || pair === "ie" || pair === "ei" || pair === "ey") {
            out.push("ee");
            i += 2;
            continue;
        }
        if (pair === "oa" || pair === "ow" || pair === "aw" || pair === "au" || pair === "oi" || pair === "oy") {
            out.push("oh");
            i += 2;
            continue;
        }
        if (pair === "ai" || pair === "ay" || pair === "ar") {
            out.push("aa");
            i += 2;
            continue;
        }

        // Skip trailing silent 'e' only when another vowel precedes it (e.g. "make", "time", not "she"/"the")
        if (ch === "e" && i === word.length - 1 && word.length > 2 && /[aeiouy]/.test(word.slice(0, -1))) {
            i++;
            continue;
        }

        let v: string;
        if (ch === "a" || ch === "h" || ch === "k" || ch === "g") {
            v = "aa";
        } else if (ch === "e" || ch === "i" || ch === "y") {
            v = "ee";
        } else if (ch === "o" || ch === "r") {
            v = "oh";
        } else if (ch === "u" || ch === "w" || ch === "q") {
            v = "oo";
        } else if (ch === "f" || ch === "v") {
            v = "fv";
        } else if (ch === "m" || ch === "b" || ch === "p") {
            v = "mbp";
        } else {
            v = "ch";
        }

        if (out[out.length - 1] !== v || v === "mbp") {
            out.push(v);
        }
        i++;
    }

    return out.length > 0 ? out : ["aa"];
}

function wordWeight(rawWord: string): number {
    const clean = rawWord.toLowerCase().replace(/[^a-z]/g, "");
    if (!clean) return 0.5;
    const vowels = (clean.match(/[aeiouy]+/g) || []).length;
    let weight = Math.max(1.0, vowels * 1.15 + clean.length * 0.28);
    if (/[.!?]$/.test(rawWord)) weight += 2.2;
    else if (/[,;:—-]$/.test(rawWord)) weight += 1.2;
    return weight;
}

/**
 * Generates weighted, digraph-aware viseme cues for text across [startOffset, startOffset + durationSec].
 */
export function buildWeightedVisemes(
    text: string,
    durationSec: number,
    startOffset = 0,
    pauseSecBetweenWords = 0.028
): LipSyncCue[] {
    const tokens = text.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0 || durationSec <= 0) {
        return [{ viseme: "sil", time: 0, intensity: 0 }];
    }

    const totalPause = Math.min(durationSec * 0.25, pauseSecBetweenWords * Math.max(0, tokens.length - 1));
    const usableSpeech = Math.max(0.1, durationSec - totalPause);
    const weights = tokens.map(wordWeight);
    const totalWeight = weights.reduce((acc, w) => acc + w, 0) || 1;

    const cues: LipSyncCue[] = [{ viseme: "sil", time: Math.max(0, startOffset), intensity: 0 }];
    let t = startOffset;

    for (let wIdx = 0; wIdx < tokens.length; wIdx++) {
        const token = tokens[wIdx];
        const cleanWord = token.replace(/[^a-zA-Z']/g, "");
        const hasLongPause = /[.!?]$/.test(token);
        const hasShortPause = /[,;:—-]$/.test(token);

        const rawSlot = (weights[wIdx] / totalWeight) * usableSpeech;
        const punctuationTail = hasLongPause ? Math.min(rawSlot * 0.35, 0.14) : hasShortPause ? Math.min(rawSlot * 0.25, 0.09) : 0;
        const speakDuration = Math.max(0.05, rawSlot - punctuationTail);

        const visemes = wordToVisemes(cleanWord);
        const step = speakDuration / Math.max(1, visemes.length);

        for (let vi = 0; vi < visemes.length; vi++) {
            const v = visemes[vi];
            const baseIntensity =
                v === "aa" ? 0.85 :
                v === "oh" ? 0.78 :
                v === "oo" ? 0.75 :
                v === "ee" ? 0.68 :
                v === "mbp" ? 0.82 :
                v === "fv" ? 0.62 : 0.56;

            cues.push({
                viseme: v,
                time: Math.round(t * 1000) / 1000,
                intensity: baseIntensity,
            });
            t += step;
        }

        if (punctuationTail > 0.02 || wIdx < tokens.length - 1) {
            cues.push({
                viseme: "sil",
                time: Math.round(t * 1000) / 1000,
                intensity: 0,
            });
            t += punctuationTail + (wIdx < tokens.length - 1 ? totalPause / Math.max(1, tokens.length - 1) : 0);
        }
    }

    cues.push({ viseme: "sil", time: Math.round((startOffset + durationSec) * 1000) / 1000, intensity: 0 });
    return cues;
}

/**
 * Computes a 15ms RMS amplitude envelope and detects active speech boundaries.
 */
function computeRmsEnvelope(samples: Float32Array, sampleRate: number) {
    const frameSize = Math.max(1, Math.floor(sampleRate * 0.015));
    const frameCount = Math.ceil(samples.length / frameSize);
    const rmsFrames = new Float32Array(frameCount);
    let peakRms = 0;

    for (let f = 0; f < frameCount; f++) {
        const start = f * frameSize;
        const end = Math.min(samples.length, start + frameSize);
        let sumSq = 0;
        for (let i = start; i < end; i++) {
            const s = samples[i];
            sumSq += s * s;
        }
        const rms = Math.sqrt(sumSq / Math.max(1, end - start));
        rmsFrames[f] = rms;
        if (rms > peakRms) peakRms = rms;
    }

    const silenceThreshold = Math.max(0.012, peakRms * 0.14);
    let firstActiveFrame = 0;
    while (firstActiveFrame < frameCount && rmsFrames[firstActiveFrame] < silenceThreshold) {
        firstActiveFrame++;
    }
    let lastActiveFrame = frameCount - 1;
    while (lastActiveFrame > firstActiveFrame && rmsFrames[lastActiveFrame] < silenceThreshold) {
        lastActiveFrame--;
    }

    const durationSec = samples.length / Math.max(1, sampleRate);
    return {
        frameSize,
        frameCount,
        rmsFrames,
        peakRms,
        speechStart: (firstActiveFrame * frameSize) / sampleRate,
        speechEnd: Math.min(durationSec, ((lastActiveFrame + 1) * frameSize) / sampleRate),
        durationSec,
    };
}

/**
 * Modulates and silence-gates existing viseme cues against real PCM RMS energy
 * while preserving the cues' exact timestamps (never overwrites engine timing).
 */
export function gateVisemesWithAudioEnergy(
    cues: LipSyncCue[],
    samples: Float32Array,
    sampleRate: number
): LipSyncCue[] {
    if (cues.length === 0) return [{ viseme: "sil", time: 0, intensity: 0 }];
    if (samples.length === 0 || sampleRate <= 0) return cues;

    const env = computeRmsEnvelope(samples, sampleRate);
    if (env.peakRms < 0.004) {
        return [{ viseme: "sil", time: 0, intensity: 0 }];
    }

    const windowFrames = 2; // ±30ms smoothing window
    const out: LipSyncCue[] = [];

    for (let i = 0; i < cues.length; i++) {
        const cue = cues[i];
        const centerFrame = Math.min(
            env.frameCount - 1,
            Math.max(0, Math.floor((cue.time * sampleRate) / env.frameSize))
        );
        let localRms = 0;
        let count = 0;
        for (
            let f = Math.max(0, centerFrame - windowFrames);
            f <= Math.min(env.frameCount - 1, centerFrame + windowFrames);
            f++
        ) {
            localRms += env.rmsFrames[f];
            count++;
        }
        const avgRms = count > 0 ? localRms / count : 0;
        const norm = Math.min(1.0, avgRms / Math.max(0.02, env.peakRms * 0.72));

        if (cue.viseme === "sil" || norm < 0.12) {
            if (cue.viseme === "mbp") {
                out.push({ viseme: "mbp", time: cue.time, intensity: Math.max(0.45, cue.intensity * 0.7) });
            } else {
                out.push({ viseme: "sil", time: cue.time, intensity: 0 });
            }
        } else {
            out.push({
                viseme: cue.viseme,
                time: cue.time,
                intensity: Math.round(Math.min(1.0, cue.intensity * (0.42 + norm * 0.68)) * 100) / 100,
            });
        }
    }

    if (out.length === 0 || out[out.length - 1].viseme !== "sil") {
        out.push({ viseme: "sil", time: Math.round(env.speechEnd * 1000) / 1000, intensity: 0 });
    }
    return out;
}

/**
 * Aligns text-estimated visemes to a decoded AudioBuffer's real RMS energy envelope.
 * Used as a fallback only when reliable engine-provided timestamps are unavailable.
 */
export function buildAudioSyncedVisemes(
    text: string,
    samples: Float32Array,
    sampleRate: number,
    fallbackCues: LipSyncCue[] = []
): LipSyncCue[] {
    const durationSec = samples.length / Math.max(1, sampleRate);
    if (durationSec <= 0 || samples.length === 0) return fallbackCues;

    const env = computeRmsEnvelope(samples, sampleRate);
    if (env.peakRms < 0.004) {
        return [{ viseme: "sil", time: 0, intensity: 0 }];
    }

    const activeDuration = Math.max(0.08, env.speechEnd - env.speechStart);
    const baseCues = text.trim()
        ? buildWeightedVisemes(text, activeDuration, env.speechStart)
        : fallbackCues;

    return gateVisemesWithAudioEnergy(baseCues, samples, sampleRate);
}

/**
 * Resolves the best viseme timeline for decoded audio:
 * 1. Valid engine-provided timestamps (preserved verbatim, modulated/gated by real RMS energy).
 * 2. Text-derived weighted visemes aligned to real RMS envelope (fallback only).
 */
export function resolveSyncedVisemes(options: {
    text?: string;
    engineVisemes?: unknown;
    samples: Float32Array;
    sampleRate: number;
}): { cues: LipSyncCue[]; source: "engine" | "text_fallback" | "silence" } {
    const durationSec = options.samples.length / Math.max(1, options.sampleRate);
    if (durationSec <= 0 || options.samples.length === 0) {
        return { cues: [{ viseme: "sil", time: 0, intensity: 0 }], source: "silence" };
    }

    const env = computeRmsEnvelope(options.samples, options.sampleRate);
    if (env.peakRms < 0.004) {
        return { cues: [{ viseme: "sil", time: 0, intensity: 0 }], source: "silence" };
    }

    const validatedEngine = validateAndNormalizeVisemes(options.engineVisemes, durationSec);
    if (validatedEngine.length > 0) {
        return {
            cues: gateVisemesWithAudioEnergy(validatedEngine, options.samples, options.sampleRate),
            source: "engine",
        };
    }

    const text = (options.text || "").trim();
    if (!text) {
        return { cues: [{ viseme: "sil", time: 0, intensity: 0 }], source: "silence" };
    }

    return {
        cues: buildAudioSyncedVisemes(text, options.samples, options.sampleRate),
        source: "text_fallback",
    };
}

/**
 * Computes anticipatory coarticulation state for the current playback time:
 * returns the active cue plus an upcoming cue and blend weight (0..0.45) during
 * the final 35% of the active cue so mouth shapes overlap smoothly without snapping.
 */
export function computeCoarticulatedCue(
    cues: LipSyncCue[],
    elapsedSec: number
): {
    viseme: string;
    intensity: number;
    nextViseme: string;
    nextIntensity: number;
    blend: number;
} {
    if (!Array.isArray(cues) || cues.length === 0) {
        return { viseme: "sil", intensity: 0, nextViseme: "sil", nextIntensity: 0, blend: 0 };
    }

    let lo = 0;
    let hi = cues.length - 1;
    let activeIdx = 0;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (cues[mid].time <= elapsedSec) {
            activeIdx = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }

    const active = cues[activeIdx];
    const next = activeIdx + 1 < cues.length ? cues[activeIdx + 1] : null;
    if (!next) {
        return {
            viseme: active.viseme,
            intensity: active.intensity,
            nextViseme: "sil",
            nextIntensity: 0,
            blend: 0,
        };
    }

    const segDuration = Math.max(0.04, next.time - active.time);
    const localProgress = Math.max(0, Math.min(1, (elapsedSec - active.time) / segDuration));
    let blend = 0;
    // Start subtle anticipatory overlap during the final 35% of the current phoneme
    if (next.time - active.time <= 0.35 && localProgress > 0.65) {
        blend = ((localProgress - 0.65) / 0.35) * 0.45;
    }

    return {
        viseme: active.viseme,
        intensity: active.intensity,
        nextViseme: next.viseme,
        nextIntensity: next.intensity,
        blend: Math.round(blend * 1000) / 1000,
    };
}

/**
 * Estimates real-time viseme shape from Web Audio AnalyserNode FFT frequency bands
 * when raw audio has no phoneme/word timestamps:
 *   - Low  (100–400 Hz): voicing / rounded vowels (O, U, W)
 *   - Mid  (400–2000 Hz): open & spread vowel formants (A, E, I)
 *   - High (2000–6000 Hz): sibilants / fricatives (S, Z, T, D, F, V)
 */
export function estimateVisemeFromFrequencyBands(options: {
    frequencyData: Uint8Array;
    sampleRate: number;
    fftSize: number;
    rmsEnergy: number;
    silenceThreshold?: number;
}): {
    viseme: string;
    intensity: number;
    bands: { low: number; mid: number; high: number };
} {
    const silenceThreshold = options.silenceThreshold ?? 0.055;
    const { frequencyData, sampleRate, fftSize, rmsEnergy } = options;

    if (!frequencyData || frequencyData.length === 0 || sampleRate <= 0 || fftSize <= 0 || rmsEnergy < silenceThreshold) {
        return {
            viseme: "sil",
            intensity: 0,
            bands: { low: 0, mid: 0, high: 0 },
        };
    }

    const hzPerBin = sampleRate / fftSize;
    const avgBand = (minHz: number, maxHz: number): number => {
        const start = Math.max(0, Math.floor(minHz / hzPerBin));
        const end = Math.min(frequencyData.length - 1, Math.ceil(maxHz / hzPerBin));
        if (end < start) return 0;
        let sum = 0;
        let count = 0;
        for (let i = start; i <= end; i++) {
            sum += frequencyData[i];
            count += 1;
        }
        return count > 0 ? sum / (count * 255) : 0;
    };

    const low = avgBand(100, 400);
    const mid = avgBand(400, 2000);
    const high = avgBand(2000, 6000);
    const total = low + mid + high;

    if (total < 0.04) {
        return {
            viseme: "sil",
            intensity: 0,
            bands: { low, mid, high },
        };
    }

    const intensity = Math.max(0.25, Math.min(1.0, rmsEnergy * 1.15));
    const lowRatio = low / total;
    const midRatio = mid / total;
    const highRatio = high / total;

    // Prioritize high-frequency fricatives/sibilants, then rounded vs open/spread vowels
    let viseme = "aa";
    if (highRatio > 0.36 && high > 0.08) {
        viseme = high > mid * 1.15 ? "ch" : "fv";
    } else if (lowRatio > 0.50 && midRatio < 0.36) {
        viseme = low > 0.42 ? "oo" : "oh";
    } else if (midRatio > 0.42 && highRatio > 0.18) {
        viseme = "ee";
    } else if (midRatio >= lowRatio) {
        viseme = "aa";
    } else {
        viseme = "oh";
    }

    return {
        viseme,
        intensity: Math.round(intensity * 100) / 100,
        bands: { low, mid, high },
    };
}
