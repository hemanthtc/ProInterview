import { describe, it, expect, vi, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/synthetic-data/gemini/route";
import {
  MODE_CONFIGS,
  getModeConfig,
  estimateCostUsd,
} from "../public/synthetic-data-generator/assets/modes.mjs";
import {
  validateChapterCoverage,
  buildRevisionPrompt,
  validateDocumentAssembly,
  validatePdfExport,
  countWords,
} from "../public/synthetic-data-generator/assets/validator.mjs";
import {
  setMode,
} from "../public/synthetic-data-generator/assets/requests.mjs";
import {
  clearBlueprintCache,
  outlinePrompt,
} from "../public/synthetic-data-generator/assets/guides.mjs";
import {
  research,
  generate,
} from "../public/synthetic-data-generator/assets/course.mjs";

afterEach(() => {
  vi.unstubAllGlobals();
  setMode("Balanced");
  clearBlueprintCache();
});

const JAVA_PROMPT =
  "Generate a complete Java Basic to Advanced learning guide, including Java fundamentals, OOP, collections, generics, streams, multithreading, JVM internals, JDBC, networking, testing, and deployment.";

const JAVA_BLUEPRINT = [
  { label: "Java Fundamentals", topics: ["JDK JRE JVM", "Syntax and types"] },
  { label: "OOP Principles", topics: ["Encapsulation", "Polymorphism"] },
  { label: "Java Collections", topics: ["List Set Map", "Concurrent Collections"] },
  { label: "Generics", topics: ["Type erasure", "Bounded wildcards"] },
  { label: "Streams and Lambdas", topics: ["Functional interfaces", "Stream pipelines"] },
  { label: "Multithreading", topics: ["Thread lifecycle", "Executors and locks"] },
  { label: "JVM Internals", topics: ["Memory areas", "Garbage collection"] },
  { label: "JDBC", topics: ["Connection pooling", "PreparedStatement"] },
  { label: "Networking", topics: ["Sockets and HTTP", "Non-blocking IO"] },
  { label: "Testing", topics: ["JUnit assertions", "Mocking dependencies"] },
  { label: "Deployment", topics: ["JAR packaging", "Docker containerization"] },
];

function makeChapterMarkdown(
  label: string,
  topics: string[],
  mode: "Economy" | "Balanced" | "Detailed",
  omitTopic?: string,
) {
  const included = omitTopic
    ? topics.filter((t) => t !== omitTopic)
    : topics;
  const repeat = mode === "Economy" ? 1 : mode === "Balanced" ? 3 : 6;
  const exampleCount = mode === "Economy" ? 1 : mode === "Balanced" ? 2 : 4;
  const topicBlocks = included
    .map(
      (t, i) =>
        `### ${i + 1}. ${t}\n` +
        `${t} is an essential part of ${label}. Understanding how ${t} behaves at runtime helps engineers avoid bugs, reason about trade-offs, and structure maintainable systems.\n\n`.repeat(
          repeat,
        ),
    )
    .join("\n");
  const examples = Array.from({ length: exampleCount }, (_, idx) => {
    const code =
      `\`\`\`java\n// Example ${idx + 1} for ${label}\nclass Demo${idx + 1} {\n  public static void main(String[] args) {\n    System.out.println("${label} ${idx + 1}");\n  }\n}\n\`\`\``;
    return code;
  }).join("\n\n");
  const extras =
    mode === "Economy"
      ? ""
      : mode === "Balanced"
        ? "\n### Common Mistakes\nAvoid unguarded state mutation and missing resource cleanup.\n\n### Knowledge Check\nExplain how these concepts interact in a real service."
        : "\n### Edge Cases and Limitations\nUnder heavy load, lock contention, allocation spikes, and timeout cascades must be measured.\n\n### Common Errors and Debugging\nInspect stack traces, heap dumps, and GC logs to isolate bottlenecks.\n\n### Best Practices\nFavor immutable value objects, bounded pools, and automated regression tests.\n\n### Exercises with Solutions\n1. Compare two designs and explain the trade-offs.\nAnswer: Prefer the design minimizing shared mutable state and tail latency.\n2. Identify one failure mode and how to mitigate it.\nAnswer: Enforce explicit timeouts and clean retry policies.";
  return (
    topicBlocks +
    "\n<!--example-->\n" +
    examples +
    "\n<!--steps-->\nWalk through initialization, execution, boundary handling, and cleanup step by step.\n<!--result-->\nThe program demonstrates expected behavior reliably.\n" +
    extras
  );
}

function mockBlueprintResponse() {
  return Response.json({
    model: "gemini-flash-lite-latest",
    text: JSON.stringify({
      fields: JAVA_BLUEPRINT.map((ch) => ({
        label: ch.label,
        description: `Cover ${ch.label} thoroughly`,
        rules: `Include clear explanations and practical usage for ${ch.label}`,
        search: false,
        guide: {
          level: "beginner to advanced",
          prerequisite: "None",
          topics: ch.topics,
          example: `Demonstrate ${ch.label} with a concise program`,
          approach: "programming",
          visual: "architecture flow table",
          outcome: `Apply ${ch.label} confidently`,
          verify: "",
          exam: false,
        },
      })),
    }),
  });
}

describe("Centralized mode configurations", () => {
  it("defines distinct budgets, word targets, and examples for Economy, Balanced, and Detailed", () => {
    expect(MODE_CONFIGS.Economy.chapterMaxOutputTokens).toBeLessThan(
      MODE_CONFIGS.Balanced.chapterMaxOutputTokens,
    );
    expect(MODE_CONFIGS.Balanced.chapterMaxOutputTokens).toBeLessThan(
      MODE_CONFIGS.Detailed.chapterMaxOutputTokens,
    );
    expect(MODE_CONFIGS.Economy.targetWords.max).toBeLessThan(
      MODE_CONFIGS.Balanced.targetWords.max,
    );
    expect(MODE_CONFIGS.Balanced.targetWords.max).toBeLessThan(
      MODE_CONFIGS.Detailed.targetWords.max,
    );
    expect(MODE_CONFIGS.Economy.exampleCount.min).toBeLessThan(
      MODE_CONFIGS.Balanced.exampleCount.min,
    );
    expect(MODE_CONFIGS.Balanced.exampleCount.min).toBeLessThan(
      MODE_CONFIGS.Detailed.exampleCount.min,
    );
    expect(getModeConfig("UnknownMode").name).toBe("Balanced");
    expect(estimateCostUsd("gemini-flash-latest", 10000, 10000)).toBeGreaterThan(
      estimateCostUsd("gemini-flash-lite-latest", 10000, 10000),
    );
  });

  it("preserves complete topic scope mandate across all three modes", () => {
    for (const m of ["Economy", "Balanced", "Detailed"] as const) {
      setMode(m);
      const p = outlinePrompt(JAVA_PROMPT, JAVA_BLUEPRINT.length);
      expect(p).toContain("COMPLETE for the requested scope regardless of mode");
    }
  });
});

describe("Mode comparison and blueprint caching across Economy, Balanced, Detailed", () => {
  it("reuses verified research blueprint when switching modes", async () => {
    const api = vi.fn().mockResolvedValue(mockBlueprintResponse());
    vi.stubGlobal("fetch", api);

    setMode("Economy");
    const first = await research(
      JAVA_PROMPT,
      "test-key",
      JAVA_BLUEPRINT.length,
      JSON.parse,
      () => {},
    );
    expect(api).toHaveBeenCalledTimes(1);
    expect(first.reusedCache).toBe(false);

    setMode("Detailed");
    const second = await research(
      JAVA_PROMPT,
      "test-key",
      JAVA_BLUEPRINT.length,
      JSON.parse,
      () => {},
    );
    expect(api).toHaveBeenCalledTimes(1);
    expect(second.reusedCache).toBe(true);
    expect(second.fields.map((f: { label: string }) => f.label)).toEqual(
      first.fields.map((f: { label: string }) => f.label),
    );
  });

  it("keeps all 11 Java topics in all 3 modes with Detailed > Balanced > Economy depth and tokens", async () => {
    const wordTotals: Record<string, number> = {};
    const tokenBudgets: Record<string, number> = {};

    for (const m of ["Economy", "Balanced", "Detailed"] as const) {
      setMode(m);
      clearBlueprintCache();
      let chapterIdx = 0;
      const api = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
        const payload = JSON.parse(String(init.body));
        if (payload.stage === "guide") return mockBlueprintResponse();
        tokenBudgets[m] = payload.maxOutputTokens;
        const bp = JAVA_BLUEPRINT[Math.min(chapterIdx++, JAVA_BLUEPRINT.length - 1)];
        return Response.json({
          model: m === "Detailed" ? "gemini-flash-latest" : "gemini-flash-lite-latest",
          text: makeChapterMarkdown(bp.label, bp.topics, m),
          usage: { promptTokenCount: 500, candidatesTokenCount: m === "Economy" ? 400 : m === "Balanced" ? 1000 : 2200 },
        });
      });
      vi.stubGlobal("fetch", api);

      const bp = await research(
        JAVA_PROMPT,
        "test-key",
        JAVA_BLUEPRINT.length,
        JSON.parse,
        () => {},
      );
      const sections = await generate({
        topic: JAVA_PROMPT,
        key: "test-key",
        fields: bp.fields,
        document: true,
        count: JAVA_BLUEPRINT.length,
        prior: [],
        temperature: 0.4,
        parse: JSON.parse,
        cursor: null,
        save: async () => {},
        progress: () => {},
      });

      expect(sections).toHaveLength(JAVA_BLUEPRINT.length);
      for (let i = 0; i < JAVA_BLUEPRINT.length; i++) {
        expect(sections[i].title).toBe(JAVA_BLUEPRINT[i].label);
        expect(sections[i].validation.missing_topics).toEqual([]);
      }
      wordTotals[m] = sections.reduce(
        (sum: number, s: { content: string }) => sum + countWords(s.content),
        0,
      );
    }

    expect(tokenBudgets.Economy).toBe(2048);
    expect(tokenBudgets.Balanced).toBe(4096);
    expect(tokenBudgets.Detailed).toBe(8192);
    expect(wordTotals.Balanced).toBeGreaterThan(wordTotals.Economy);
    expect(wordTotals.Detailed).toBeGreaterThan(wordTotals.Balanced);
  });
});

describe("Content coverage validator and targeted revision", () => {
  it("flags missing subtopics and insufficient depth with structured output", () => {
    const cfg = getModeConfig("Balanced");
    const guide = {
      topics: ["List Set Map", "Concurrent Collections"],
      approach: "programming",
    };
    const shallow = "### List Set Map\nShort explanation about List, Set, and Map only.";
    const result = validateChapterCoverage("Java Collections", shallow, guide, cfg);
    expect(result.chapter).toBe("Java Collections");
    expect(result.required_topics).toBe(2);
    expect(result.covered_topics).toBe(1);
    expect(result.missing_topics).toEqual(["Concurrent Collections"]);
    expect(result.depth_check).toBe("insufficient");
    expect(result.status).toBe("needs_revision");

    const prompt = buildRevisionPrompt(
      JAVA_PROMPT,
      { label: "Java Collections" },
      result,
      cfg,
    );
    expect(prompt).toContain("Concurrent Collections");
    expect(prompt).toContain("Do NOT repeat");
  });

  it("detects abrupt endings and excessive repetition", () => {
    const cfg = getModeConfig("Economy");
    const dupBlock =
      "Repeated architectural explanation detailing how threads coordinate access to shared state with explicit locks and memory barriers. ".repeat(
        2,
      );
    const content = dupBlock + "\n\n" + dupBlock + "\n\n" + dupBlock + "\n\nIncomplete sentence:";
    const res = validateChapterCoverage("Multithreading", content, { topics: [] }, cfg);
    expect(res.abrupt_ending).toBe(true);
    expect(res.duplicate_paragraphs).toBeGreaterThanOrEqual(2);
    expect(res.depth_check).toBe("excessive_repetition");
    expect(res.status).toBe("needs_revision");
  });
});

describe("Assembly and PDF export validation", () => {
  it("detects missing, duplicate, and empty chapters during assembly", () => {
    const expected = [
      { name: "section_1", label: "Intro", isActive: true },
      { name: "section_2", label: "Core", isActive: true },
      { name: "section_3", label: "Deploy", isActive: true },
    ];
    const check = validateDocumentAssembly(
      [
        { section: "section_1", title: "Intro", content: "Valid content." },
        { section: "section_1", title: "Intro", content: "Duplicate." },
        { section: "section_2", title: "Core", content: "   " },
      ],
      expected,
    );
    expect(check.ok).toBe(false);
    expect(check.missingChapters).toContain("Deploy");
    expect(check.issues.some((i: { type: string }) => i.type === "duplicate_chapter")).toBe(true);
    expect(check.issues.some((i: { type: string }) => i.type === "empty_chapter")).toBe(true);
  });

  it("detects PDF chapter mismatch and major content loss", () => {
    const sections = [
      { title: "One", content: "word ".repeat(300) },
      { title: "Two", content: "word ".repeat(300) },
    ];
    const ok = validatePdfExport(sections, {
      chaptersRendered: 2,
      wordsRendered: 580,
      pageCount: 4,
    });
    expect(ok.ok).toBe(true);

    const bad = validatePdfExport(sections, {
      chaptersRendered: 1,
      wordsRendered: 250,
      pageCount: 2,
    });
    expect(bad.ok).toBe(false);
    expect(bad.issues.length).toBeGreaterThanOrEqual(2);
  });
});

describe("Gemini API route token budget clamping and truncation signal", () => {
  it("forwards clamped maxOutputTokens and reports truncated MAX_TOKENS cleanly", async () => {
    const api = vi.fn().mockResolvedValue(
      Response.json({
        candidates: [
          {
            finishReason: "MAX_TOKENS",
            content: { parts: [{ text: "Partial chapter output" }] },
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", api);

    const res = await POST(
      new NextRequest("http://localhost/api/synthetic-data/gemini", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          apiKey: "test-custom-api-key-1234567890",
          stage: "content",
          prompt: "Write chapter",
          maxOutputTokens: 2048,
        }),
      }),
    );
    const sent = JSON.parse(String(api.mock.calls[0][1].body));
    expect(sent.generationConfig.maxOutputTokens).toBe(2048);
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body).toMatchObject({
      code: "incomplete",
      truncated: true,
      finishReason: "MAX_TOKENS",
    });
  });
});
