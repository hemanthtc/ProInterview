import { describe, expect, it, vi, afterEach } from "vitest";
import { initial, advance, progress, task } from "../src/studio/engine.mjs";
import { paid } from "../src/studio/access.mjs";
import { renderPdf } from "../src/studio/export.mjs";
import { view } from "../src/studio/queue.mjs";
import { run } from "../src/studio/worker.mjs";
import { generate, resetAt, reserve } from "../src/studio/providers.mjs";
import { NextRequest } from "next/server";
import { POST } from "../src/app/api/synthetic-data/gemini/route";

const spec = {
  topic: "Java course",
  kind: "document",
  mode: "Detailed",
  count: 5,
  provider: "gemini",
  access: "custom",
};
const topics = ["Collections", "Streams", "JDBC", "Testing", "Deployment"];
const response = (d: unknown) => ({ text: JSON.stringify(d), tokens: 100 });
const chapters = topics.map((title) => ({
  title,
  topics: [title],
  programming: false,
}));
const brief =
  "Review implementation details and limitations with worked examples.";
const source = "https://example.org/docs";
const writing = () =>
  topics
    .map(
      (t, i) =>
        "### Example " +
        i +
        " " +
        t +
        "\n" +
        Array.from({ length: 260 }, (_, n) => "sample" + i + n).join(" ") +
        ".",
    )
    .join("\n\n");
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
describe("Background Studio", () => {
  it("requires evidence even with a full initial outline", async () => {
    const plan = advance(initial(spec), response({ topics }));
    expect(() =>
      advance(
        plan,
        response({
          chapters: chapters.map((c) => ({ ...c, topics: ["Streams"] })),
        }),
      ),
    ).toThrow();
    let s = advance(plan, response({ chapters }));
    expect(task(s).search).toBe(true);
    expect(() =>
      advance(s, response({ briefs: [brief, brief, brief] })),
    ).toThrow(/sources/);
    for (const n of [3, 2])
      s = advance(s, {
        ...response({ briefs: Array(n).fill(brief) }),
        sources: [source],
      });
    expect(s.stage).toBe("writing");
    const deficient = advance(s, { text: "Too short." });
    expect(deficient.feedback.length).toBeGreaterThan(0);
    expect(deficient.records).toHaveLength(0);
    for (let i = 0; i < 5; i++) s = advance(s, { text: writing(), tokens: 50 });
    expect(s.stage).toBe("export");
    expect(progress(s).percent).toBe(95);
    expect(s.records[0].content).toContain(source);
    const pdf = (await renderPdf(s)) as Buffer;
    expect(pdf.toString("ascii", 0, 5)).toBe("%PDF-");
    expect(
      JSON.stringify(
        view({
          state: s,
          sealed: "hidden",
          selector: "hidden",
          status: "paused",
        }),
      ),
    ).not.toContain("hidden");
  });
  it("restricts plans, counts and provider capabilities", () => {
    expect(() => initial({ ...spec, count: 21 })).toThrow();
    expect(() => initial({ ...spec, provider: "openai" })).toThrow();
    expect(paid({ subscriptionPlan: "Free Tier" })).toBe(false);
    expect(
      paid({
        subscriptionPlan: "Pro Plan",
        subscriptionExpiresAt: "2021-01-01",
      }),
    ).toBe(false);
    expect(paid({ subscriptionPlan: "Pro Plan" })).toBe(true);
  });
  it("rejects guest Integrated requests before contacting Gemini", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const res = await POST(
      new NextRequest("https://example.org/api/synthetic-data/gemini", {
        method: "POST",
        headers: { "x-guest-access": "true" },
        body: JSON.stringify({ prompt: "hello" }),
      }),
    );
    expect(res.status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("validates synthetic IDs across batches", () => {
    let s = advance(
      initial({ ...spec, count: 20, kind: "tabular" }),
      response({ fields: [{ name: "id", type: "id", rule: "unique" }] }),
    );
    s = advance(s, { ...response({ briefs: [brief] }), sources: [source] });
    const rows = Array.from({ length: 10 }, (_, id) => ({ id }));
    s = advance(s, response({ rows }));
    expect(() => advance(s, response({ rows }))).toThrow();
    expect(
      advance(s, response({ rows: rows.map(({ id }) => ({ id: id + 10 })) }))
        .stage,
    ).toBe("export");
  });
  it("skips duplicate deliveries while another worker holds the lease", async () => {
    const findOneAndUpdate = vi.fn().mockResolvedValue(null);
    await run({ collection: () => ({ findOneAndUpdate }) }, "job");
    expect(findOneAndUpdate.mock.calls[0][0]).toMatchObject({
      _id: "job",
      status: "active",
      leaseUntil: { $lte: expect.any(Number) },
    });
  });
  it("observes Pacific daily resets in summer and winter", () => {
    for (const [d, h] of [
      ["2027-01-01", 8],
      ["2027-07-01", 7],
    ] as const) {
      expect(
        new Date(resetAt(Date.parse(d + "T00:00:00Z"))).getUTCHours(),
      ).toBe(h);
    }
  });
  it("stops duplicate starts inside the rolling minute", async () => {
    const now = Date.now();
    const db = {
      collection: () => ({
        findOne: async () => ({ minute: [{ at: now, size: 100 }] }),
      }),
    };
    expect(
      await reserve(
        db,
        "gemini",
        "gemini-3.5-flash-lite",
        "integrated",
        "example",
        now,
      ),
    ).toMatchObject({ until: now + 5000 });
  });
  it("never sends a truncated response to validation", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json({
        candidates: [
          {
            finishReason: "MAX_TOKENS",
            content: { parts: [{ text: "partial" }] },
          },
        ],
      }),
    );
    expect(
      await generate(
        "gemini",
        "dummy",
        "gemini-3.5-flash-lite",
        task(initial(spec)),
      ),
    ).toMatchObject({ failure: "incomplete" });
  });
});
