import { test, expect, vi, afterEach } from "vitest";
import { POST } from "@/app/api/synthetic-data/gemini/route";
import { needsChapterSources } from "@/utils/topicClassifier";
import { NextRequest } from "next/server";
import {
  research,
  chapter,
  validateExample,
  validateRows,
  refreshSources,
} from "../public/synthetic-data-generator/assets/course.mjs";
import {
  buttonLabel,
  canResearch,
  editFields,
  normalizeGuide,
  pending,
  report,
  schema,
  rows,
} from "../public/synthetic-data-generator/assets/guides.mjs";

afterEach(() => {
  vi.unstubAllGlobals();
});
const guide = {
  level: "Introductory",
  prerequisite: "None",
  topics: ["Observation", "Interpretation"],
  example: "Compare two groups",
  approach: "quantitative",
  outcome: "Explain the result",
  exam: false,
};
const section = (i: number) => ({
  label: "Topic " + i,
  description: "Identify essential concepts",
  rules: "Compare relevant methods",
  guide: { ...guide, topics: ["Subject " + i, "Application " + i] },
});
const respond = (fields: unknown[]) =>
  Response.json({ text: JSON.stringify({ fields }) });
const body = "A detailed explanation with context and terminology. ".repeat(6);
test.each([5, 10, 14, 20])(
  "one complete guide for %i chapters",
  async (count) => {
    const api = vi
      .fn()
      .mockResolvedValue(
        respond(Array.from({ length: count }, (_, i) => section(i))),
      );
    vi.stubGlobal("fetch", api);
    const result = await research(
      "Statistics",
      "test",
      count,
      JSON.parse,
      () => {},
    );
    expect(api).toHaveBeenCalledTimes(1);
    expect(result.fields).toHaveLength(count);
    expect(result.researchNotes).toContain("Application " + (count - 1));
    expect(JSON.parse(api.mock.calls[0][1].body).prompt).toContain(
      "THIS subject",
    );
  },
);
test.each([
  'System.out.println("Hello");',
  "```python\nprint(x)\n```",
  "12 + 6 = 18",
  "Correct answer: A",
])("rejects lesson material %s", (example) => {
  expect(() => normalizeGuide({ ...guide, example })).toThrow();
});
test("edited chapters only are re-planned and prior lesson notes are not displayed", async () => {
  const api = vi.fn().mockResolvedValueOnce(respond([section(1), section(2)]));
  vi.stubGlobal("fetch", api);
  const { fields } = await research("Algebra", "test", 2, JSON.parse, () => {});
  const changed = editFields(
    [{ ...fields[0], label: "New title" }, fields[1]],
    fields,
    "Algebra",
    true,
  );
  expect(pending(changed, true)).toBe(true);
  expect(buttonLabel(changed, true, "IDLE", false)).toBe("Update Research");
  expect(
    report([{ ...changed[0], notes: "Old lesson material" }]),
  ).not.toContain("Old lesson material");
  api.mockResolvedValueOnce(
    Response.json({
      text: JSON.stringify({ sections: [{ id: fields[0].id, guide }] }),
    }),
  );
  const updated = await research(
    "Algebra",
    "test",
    2,
    JSON.parse,
    () => {},
    changed,
  );
  expect(updated.fields[1]).toEqual(fields[1]);
  expect(JSON.parse(api.mock.calls[1][1].body).prompt).not.toContain("Topic 2");
});
test("only sourced entries are refreshed and there is no separate refresh action in Integrated mode", () => {
  const fields = [{ ...section(1), search: true }, section(2)];
  expect(buttonLabel(fields, true, "IDLE", false)).toMatch(/complete/);
  expect(canResearch(fields, true, false)).toBe(false);
  expect(canResearch(fields, true, true)).toBe(true);
  expect(buttonLabel(fields, true, "IDLE", true)).toBe("Update Research");
  const refreshed = refreshSources(fields);
  expect(refreshed[0].guide).toBeUndefined();
  expect(refreshed[1]).toBe(fields[1]);
  expect(buttonLabel(refreshed, true, "ERROR", false)).toBe("Resume Research");
});
test.each([
  ["Java programming", "programming", "meaningful line"],
  ["History of Java Island", "analysis", "competing interpretations"],
  ["Statistics", "quantitative", "intermediate calculations"],
  ["Spring gardening", "practical", "practical case"],
])(
  "topic %s uses only the planned teaching approach",
  async (topic, approach, expected) => {
    const text =
      body +
      "\n<!--example-->\n" +
      (approach === "programming"
        ? "```java\nclass Demo {}\n```"
        : "A pair of cases") +
      "\n<!--steps-->\nCompare details.\n<!--result-->\nExplain the result.";
    const api = vi.fn().mockResolvedValue(Response.json({ text }));
    vi.stubGlobal("fetch", api);
    const [result] = await chapter(
      topic,
      "test",
      { ...section(1), guide: { ...guide, approach } },
      [],
      0.4,
    );
    const prompt = JSON.parse(api.mock.calls[0][1].body).prompt;
    expect(prompt).toContain(expected);
    if (approach !== "programming")
      expect(prompt).not.toContain("runnable program");
    expect(result.content).not.toContain("<!--");
    expect(result.content).toContain("Explain the result");
  },
);
test("requires explained practice answers for exams and code in programming examples", () => {
  const lesson =
    body + "<!--example-->Case<!--steps-->Reasoning<!--result-->Outcome";
  expect(() =>
    validateExample(lesson, { ...guide, approach: "programming" }),
  ).toThrow();
  expect(() =>
    validateExample(lesson + "<!--practice-->Question", {
      ...guide,
      exam: true,
    }),
  ).toThrow();
  expect(
    validateExample(
      lesson + "<!--practice-->Question<!--answer-->Reasoned answer",
      { ...guide, exam: true },
    ),
  ).toContain("Reasoned answer");
});
test("500 rows does not request 500 fields, record generation is separate", async () => {
  const definition = {
    purpose: "Weather",
    relationships: "None",
    distribution: "Daily",
    validation: "Check units",
    fields: [
      {
        name: "temperature",
        label: "Temperature",
        description: "Outdoor air temperature",
        rules: "Celsius",
        type: "number",
      },
    ],
    records: [{ temperature: 999 }],
  };
  const api = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ text: JSON.stringify(definition) }))
    .mockResolvedValueOnce(Response.json({ text: '[{"temperature":25}]' }));
  vi.stubGlobal("fetch", api);
  const result = await schema("Weather", "test", 500, JSON.parse);
  expect(result.fields).toHaveLength(1);
  expect(result.researchNotes).not.toContain("999");
  expect(JSON.parse(api.mock.calls[0][1].body).prompt).toContain("500 ROWS");
  const records = await rows(
    "Weather",
    "test",
    result.fields,
    1,
    0,
    1,
    [],
    0.5,
    JSON.parse,
  );
  expect(records).toEqual([{ temperature: 25 }]);
});
test.each([{ testKey: true }, { stage: "probe", prompt: "test" }])(
  "company key cannot be used by diagnostic action %j",
  async (params) => {
    const api = vi.fn();
    vi.stubGlobal("fetch", api);
    const res = await POST(
      new NextRequest("http://localhost/api/synthetic-data/gemini", {
        method: "POST",
        headers: { "x-guest-access": "true" },
        body: JSON.stringify(params),
      }),
    );
    expect(res.status).toBe(403);
    expect(api).not.toHaveBeenCalled();
  },
);

test("a mixed guide only requests evidence for the chapter that requires it", async () => {
  const api = vi
    .fn()
    .mockResolvedValueOnce(
      respond([section(1), { ...section(2), search: true }]),
    )
    .mockResolvedValueOnce(
      Response.json({
        text: JSON.stringify({ sections: [{ id: "section_2", guide }] }),
        sources: [{ uri: "https://example.org/data" }],
        searchRequired: true,
      }),
    );
  vi.stubGlobal("fetch", api);
  const result = await research("Statistics", "test", 2, JSON.parse, () => {});
  expect(api).toHaveBeenCalledTimes(2);
  const followUp = JSON.parse(api.mock.calls[1][1].body);
  expect(followUp).toMatchObject({ stage: "research", search: true });
  expect(followUp.prompt).not.toContain("section_1");
  expect(result.fields[0].urls).toEqual([]);
  expect(result.fields[1].urls).toEqual(["https://example.org/data"]);
});

test("keep usable guide chapters and repair an answer that leaked into research", async () => {
  const api = vi
    .fn()
    .mockResolvedValueOnce(
      respond([
        { ...section(1), guide: { ...guide, example: "Correct answer: 5" } },
        section(2),
      ]),
    )
    .mockResolvedValueOnce(
      Response.json({
        text: JSON.stringify({ sections: [{ id: "section_1", guide }] }),
      }),
    );
  vi.stubGlobal("fetch", api);
  const snapshots: string[] = [];
  const result = await research(
    "Statistics",
    "test",
    2,
    JSON.parse,
    (fields: unknown[]) => snapshots.push(report(fields)),
  );
  expect(snapshots[0]).toContain("Research pending");
  expect(snapshots.join("")).not.toContain("Correct answer");
  expect(result.researchNotes).toContain(guide.example);
  expect(JSON.parse(api.mock.calls[1][1].body).prompt).not.toContain("Topic 2");
});

test("a truncated guide falls back to compact planning, quota errors do not", async () => {
  const api = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json(
        { code: "incomplete", error: "Truncated" },
        { status: 422 },
      ),
    )
    .mockResolvedValueOnce(respond([section(1)]))
    .mockResolvedValueOnce(
      Response.json({ error: "Daily quota" }, { status: 429 }),
    );
  vi.stubGlobal("fetch", api);
  const run = () => research("History", "test", 1, JSON.parse, () => {});
  expect((await run()).fields).toHaveLength(1);
  expect(JSON.parse(api.mock.calls[1][1].body).prompt).toContain(
    "Short phrases",
  );
  await expect(run()).rejects.toThrow(/Daily quota/);
  expect(api).toHaveBeenCalledTimes(3);
});

test("a missing exam answer is repaired before the chapter is published", async () => {
  const incomplete =
    body +
    "<!--example-->Context<!--steps-->Step<!--result-->Result<!--practice-->Practice question";
  const api = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ text: incomplete }))
    .mockResolvedValueOnce(
      Response.json({ text: incomplete + "<!--answer-->Answer and reasoning" }),
    );
  vi.stubGlobal("fetch", api);
  const [lesson] = await chapter(
    "Statistics exam preparation",
    "test",
    { ...section(1), guide: { ...guide, exam: true } },
    [],
    0.2,
  );
  // Calls 1-2: initial draft + exam-answer repair; call 3: targeted coverage/depth revision for short fixture
  expect(api).toHaveBeenCalledTimes(3);
  expect(JSON.parse(api.mock.calls[0][1].body).prompt).toContain(
    "original question",
  );
  expect(JSON.parse(api.mock.calls[2][1].body).prompt).toContain(
    "Targeted revision",
  );
  expect(lesson.content).toContain("Answer and reasoning");
  expect(lesson.content).not.toContain("<!--");
});

test("generated rows cannot add unplanned columns", () => {
  expect(() =>
    validateRows(
      [{ sample: 2, extra: "x" }],
      [],
      [{ type: "number", name: "sample" }],
      1,
    ),
  ).toThrow(/columns/);
});
test.each([
  ["Statistics", "Normal distribution", false],
  ["Statistics", "Law of large numbers", false],
  ["Statistics", "Current distribution of wages", true],
  ["Linux distribution", "Installation", true],
  ["Statistics", "Official syllabus", true],
  ["Statistics", "Basic probability", false],
])("source rules for %s, %s", (topic, section, expected) => {
  expect(needsChapterSources(topic, section, false)).toBe(expected);
  expect(needsChapterSources(topic, section, true)).toBe(true);
});
