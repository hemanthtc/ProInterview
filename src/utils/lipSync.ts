/**
 * Word-accurate English viseme timing & audio-waveform alignment helper.
 * Maps words (with digraph awareness and punctuation pauses) to ARKit viseme cues
 * and optionally aligns them against the real decoded PCM audio envelope so mouth
 * movement matches actual spoken words, syllables, and pauses.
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

        // Common English digraphs & vowel teams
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
        if (pair === "oo" || pair === "ou" || pair === "ue" || pair === "ew") {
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
        if (pair === "wh") {
            out.push("oo");
            i += 2;
            continue;
        }

        // Skip trailing silent 'e' only when another vowel precedes it (e.g. "make", "time", not "she"/"the")
        if (ch === "e" && i === word.length - 1 && word.length > 2 && /[aeiouy]/.test(word.slice(0, -1))) {
            i++;
            continue;
        }

        // Single-character mapping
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
            // c, d, j, l, n, s, t, x, z
            v = "ch";
        }

        // Collapse duplicate consecutive non-mbp visemes for cleaner articulation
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
    // Add pause weight after punctuation
    if (/[.!?]$/.test(rawWord)) weight += 2.2;
    else if (/[,;:—-]$/.test(rawWord)) weight += 1.2;
    return weight;
}

/**
 * Generates weighted, digraph-aware viseme cues for text across [startTime, endTime].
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
 * Aligns text visemes directly to a decoded AudioBuffer's real RMS energy envelope.
 * Detects leading/trailing silence and modulates/gates every cue against real amplitude
 * so the avatar's mouth opens on actual speech and closes on real pauses.
 */
export function buildAudioSyncedVisemes(
    text: string,
    samples: Float32Array,
    sampleRate: number,
    fallbackCues: LipSyncCue[] = []
): LipSyncCue[] {
    const durationSec = samples.length / Math.max(1, sampleRate);
    if (durationSec <= 0 || samples.length === 0) return fallbackCues;

    // 1. Measure 15ms RMS envelope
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

    if (peakRms < 0.004) {
        return [{ viseme: "sil", time: 0, intensity: 0 }];
    }

    // 2. Trim leading & trailing silence so first/last word line up accurately
    const silenceThreshold = Math.max(0.012, peakRms * 0.14);
    let firstActiveFrame = 0;
    while (firstActiveFrame < frameCount && rmsFrames[firstActiveFrame] < silenceThreshold) {
        firstActiveFrame++;
    }
    let lastActiveFrame = frameCount - 1;
    while (lastActiveFrame > firstActiveFrame && rmsFrames[lastActiveFrame] < silenceThreshold) {
        lastActiveFrame--;
    }

    const speechStart = (firstActiveFrame * frameSize) / sampleRate;
    const speechEnd = Math.min(durationSec, ((lastActiveFrame + 1) * frameSize) / sampleRate);
    const activeDuration = Math.max(0.08, speechEnd - speechStart);

    // 3. Build weighted word/digraph cues across the actual active speech span
    const baseCues = text.trim()
        ? buildWeightedVisemes(text, activeDuration, speechStart)
        : fallbackCues;

    // 4. Sample real RMS envelope at each cue and inject real silence gates
    const windowFrames = 2; // ±30ms smoothing window
    const aligned: LipSyncCue[] = [];
    for (let i = 0; i < baseCues.length; i++) {
        const cue = baseCues[i];
        const centerFrame = Math.min(frameCount - 1, Math.max(0, Math.floor((cue.time * sampleRate) / frameSize)));
        let localRms = 0;
        let count = 0;
        for (let f = Math.max(0, centerFrame - windowFrames); f <= Math.min(frameCount - 1, centerFrame + windowFrames); f++) {
            localRms += rmsFrames[f];
            count++;
        }
        const avgRms = count > 0 ? localRms / count : 0;
        const norm = Math.min(1.0, avgRms / Math.max(0.02, peakRms * 0.72));

        if (cue.viseme === "sil" || norm < 0.12) {
            // Preserve mbp closure briefly even on low energy (lips visibly press together)
            if (cue.viseme === "mbp") {
                aligned.push({ viseme: "mbp", time: cue.time, intensity: Math.max(0.45, cue.intensity * 0.7) });
            } else {
                aligned.push({ viseme: "sil", time: cue.time, intensity: 0 });
            }
        } else {
            aligned.push({
                viseme: cue.viseme,
                time: cue.time,
                intensity: Math.round(Math.min(1.0, cue.intensity * (0.42 + norm * 0.68)) * 100) / 100,
            });
        }
    }

    // 5. Ensure mouth closes cleanly at speech end
    if (aligned.length === 0 || aligned[aligned.length - 1].viseme !== "sil") {
        aligned.push({ viseme: "sil", time: Math.round(speechEnd * 1000) / 1000, intensity: 0 });
    }
    return aligned;
}
