import { describe, expect, it, vi } from "vitest";
import {
  words,
  weightedStarts,
  cueAt,
  audioStarts,
  followBrowserSpeech,
} from "@/utils/wordTiming";

describe("Interview question playback", () => {
  it("preserves source offsets and technical punctuation", () => {
    const text = "  Explain C++\n  and  C#.";
    expect(words(text).map((w) => text.slice(w.start, w.end))).toEqual([
      "Explain",
      "C++",
      "and",
      "C#.",
    ]);
    expect(weightedStarts(text, 3)[0]).toBe(0);
  });
  it("doesn't reveal a word before playback and catches up after a dropped frame", () => {
    expect(cueAt([0.25, 0.5, 1], 0)).toBe(-1);
    expect(cueAt([0.25, 0.5, 1], 0.5)).toBe(1);
    expect(cueAt([0.25, 0.5, 1], 2)).toBe(2);
  });
  it("honors valid word times, otherwise avoids silence in the waveform", () => {
    const data = new Float32Array(1000);
    data.fill(0.5, 200, 400);
    data.fill(0.5, 700, 900);
    const audio = {
      getChannelData: () => data,
      sampleRate: 1000,
      duration: 1,
    } as unknown as AudioBuffer;
    expect(audioStarts("one two", audio, [0.3, 0.8])).toEqual([0.3, 0.8]);
    expect(audioStarts("one two", audio, [0.8, 0.1])).toEqual([0.2, 0.7]);
    expect(audioStarts("one two", audio, [0.3])).toEqual([0.2, 0.7]);
  });
  it("tracks browser word boundaries and releases event listeners on cancellation", () => {
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    try {
      const u = Object.assign(new EventTarget(), {
        text: "What is Java?",
        rate: 1,
      }) as SpeechSynthesisUtterance;
      const update = vi.fn();
      const stop = followBrowserSpeech(u, update);
      const boundary = (charIndex: number) =>
        u.dispatchEvent(
          Object.assign(new Event("boundary"), { name: "word", charIndex }),
        );
      boundary(5);
      boundary(5);
      boundary(8);
      stop();
      boundary(0);
      expect(update.mock.calls).toEqual([[1], [2]]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
