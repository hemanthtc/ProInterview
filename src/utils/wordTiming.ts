export function words(text: string) {
  return Array.from(text.matchAll(/\S+/gu), (m) => ({
    start: m.index,
    end: m.index + m[0].length,
    text: m[0],
  }));
}

// Last cue reached, even after a background tab skips many animation frames.
export function cueAt(starts: number[], time: number) {
  let low = 0,
    high = starts.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (starts[mid] <= time) low = mid + 1;
    else high = mid;
  }
  return low - 1;
}

export function weightedStarts(text: string, seconds?: number, rate = 1) {
  let total = 0;
  const starts = words(text).map((w) => {
    const start = total;
    total +=
      0.14 +
      Math.min(16, w.text.length) * 0.043 +
      (/[.!?]$/.test(w.text) ? 0.24 : /[,;:]$/.test(w.text) ? 0.12 : 0);
    return start;
  });
  return starts.map((t) =>
    seconds === undefined ? t / rate : (t * seconds) / total,
  );
}

// Prefer explicit word start times (seconds). For Piper WAVs without alignment,
// map word weights onto non-silent 20ms frames, so pauses don't advance text.
export function audioStarts(
  text: string,
  audio: AudioBuffer,
  times?: number[],
) {
  const starts = weightedStarts(text, 1);
  if (
    times &&
    times.length === starts.length &&
    times.every(
      (t, i) =>
        Number.isFinite(t) &&
        t >= 0 &&
        t < audio.duration &&
        (!i || t > times[i - 1]),
    )
  )
    return times;
  const samples = audio.getChannelData(0);
  const step = Math.max(1, Math.round(audio.sampleRate / 50));
  const peaks: number[] = [];
  let max = 0;
  for (let i = 0; i < samples.length; i += step) {
    let peak = 0;
    for (let j = i; j < Math.min(samples.length, i + step); j += 4)
      peak = Math.max(peak, Math.abs(samples[j]));
    max = Math.max(max, peak);
    peaks.push(peak);
  }
  const active = peaks.flatMap((v, i) =>
    v > max * 0.025 ? [(i * step) / audio.sampleRate] : [],
  );
  return starts.map((s) =>
    active.length ? active[Math.floor(s * active.length)] : s * audio.duration,
  );
}

export function followBrowserSpeech(
  utterance: SpeechSynthesisUtterance,
  update: (index: number) => void,
) {
  const offsets = words(utterance.text).map((w) => w.start);
  const estimates = weightedStarts(
    utterance.text,
    undefined,
    utterance.rate || 1,
  );
  let started = 0,
    paused: number | null = null,
    native = false,
    last = -1,
    frame = 0;
  const show = (i: number) => {
    if (i >= 0 && i !== last) {
      last = i;
      update(i);
    }
  };
  function tick() {
    if (native || paused !== null) return;
    show(cueAt(estimates, (performance.now() - started) / 1000));
    if (last < estimates.length - 1) frame = requestAnimationFrame(tick);
  }
  const begin = () => {
    started = performance.now();
    tick();
  };
  const boundary = (e: SpeechSynthesisEvent) => {
    if (e.name && e.name !== "word") return;
    native = true;
    cancelAnimationFrame(frame);
    show(cueAt(offsets, e.charIndex));
  };
  const pause = () => {
    paused = performance.now();
    cancelAnimationFrame(frame);
  };
  const resume = () => {
    if (paused !== null) {
      started += performance.now() - paused;
      paused = null;
      tick();
    }
  };
  utterance.addEventListener("start", begin);
  utterance.addEventListener("boundary", boundary);
  utterance.addEventListener("pause", pause);
  utterance.addEventListener("resume", resume);
  return () => {
    cancelAnimationFrame(frame);
    utterance.removeEventListener("start", begin);
    utterance.removeEventListener("boundary", boundary);
    utterance.removeEventListener("pause", pause);
    utterance.removeEventListener("resume", resume);
  };
}
