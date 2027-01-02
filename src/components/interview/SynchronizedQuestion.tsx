"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { words, weightedStarts, cueAt } from "@/utils/wordTiming";

export function useQuestionCaption() {
  const [active, setActive] = useState<{ text: string; index: number } | null>(
    null,
  );
  const timer = useRef(0);
  const finish = useCallback(() => {
    cancelAnimationFrame(timer.current);
    setActive(null);
  }, []);
  const begin = useCallback((text: string) => {
    cancelAnimationFrame(timer.current);
    setActive({ text, index: -1 });
  }, []);
  const word = useCallback(
    (index: number) =>
      setActive((a) => (a && a.index !== index ? { ...a, index } : a)),
    [],
  );
  // Remote live video supplies start/stop events but no word offsets.
  const estimate = useCallback(
    (text: string) => {
      const starts = weightedStarts(text),
        start = performance.now();
      let last = -1;
      function tick() {
        const i = cueAt(starts, (performance.now() - start) / 1000);
        if (last !== i) {
          word(i);
          last = i;
        }
        if (i < starts.length - 1) timer.current = requestAnimationFrame(tick);
      }
      cancelAnimationFrame(timer.current);
      tick();
    },
    [word],
  );
  useEffect(() => () => cancelAnimationFrame(timer.current), []);
  return { active, begin, word, finish, estimate };
}

export function SynchronizedQuestion({
  text,
  caption,
}: {
  text: string;
  caption: ReturnType<typeof useQuestionCaption>;
}) {
  const active = caption.active;
  const mark = useRef<HTMLElement>(null);
  useEffect(() => {
    const node = mark.current;
    if (node && typeof node.scrollIntoView === "function")
      node.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active?.index]);
  if (!active || active.text !== text) return <>{text}</>;
  const token = words(text)[active.index];
  return (
    <>
      {token && (
        <>
          {text.slice(0, token.start)}
          <mark
            ref={mark}
            className="rounded px-0.5 bg-cyan-200 text-slate-950 font-semibold"
          >
            {token.text}
          </mark>
        </>
      )}
      <button
        type="button"
        className="block mt-2 text-xs underline underline-offset-4 opacity-80 hover:opacity-100"
        onClick={caption.finish}
      >
        Show full question
      </button>
    </>
  );
}
