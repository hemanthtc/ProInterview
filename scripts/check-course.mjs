import assert from "node:assert/strict";
import { test } from "node:test";
import {
  research,
  plan,
  chapter,
  validate,
} from "../public/synthetic-data-generator/assets/course.mjs";
import { needsChapterSources } from "../src/utils/topicClassifier.ts";

const guide = {
  level: "Intermediate",
  prerequisite: "Samples",
  topics: ["Observation", "Summary"],
  example: "Compare two sample groups",
  outcome: "Summarize the differences",
  approach: "quantitative",
};
const field = (i) => ({
  label: "Concept " + i,
  description: "Explain a principle",
  rules: "Illustrate it",
});
test("scope and freshness are independent", () => {
  assert.equal(
    needsChapterSources(
      "Statistics basic to advanced",
      "Probability equations",
      false,
    ),
    false,
  );
  assert.equal(
    needsChapterSources("Current tax law", "Calculate equations", false),
    true,
  );
  assert.equal(
    needsChapterSources("Calculus", "latest measurements", false),
    true,
  );
});
test("invalid chapter data", () => {
  assert.throws(() => plan([field(1)], 20));
  assert.throws(() => plan([field(1), field(1)], 2));
  assert.throws(() => validate("a".repeat(260) + "\n```"));
});
for (const count of [5, 14, 20])
  test("resume " + count + " sections", async (t) => {
    let calls = 0,
      snapshot;
    t.mock.method(globalThis, "fetch", async (_, opts) => {
      const req = JSON.parse(opts.body);
      assert.equal(req.topic, "Statistics");
      calls++;
      if (calls === 2)
        return Response.json({ error: "Retry" }, { status: 424 });
      if (req.stage === "research")
        return Response.json({
          text: JSON.stringify({
            sections: JSON.parse(req.prompt.split("\n").at(-1)).map((f) => ({
              id: f.id,
              guide,
            })),
          }),
        });
      return Response.json({
        text: req.jsonMode
          ? JSON.stringify({
              fields: Array.from({ length: count }, (_, i) => field(i)),
            })
          : "Detailed explanation. ".repeat(18),
      });
    });
    const run = () =>
      research(
        "Statistics",
        "test",
        count,
        JSON.parse,
        (x) => (snapshot = x),
        snapshot,
      );
    await assert.rejects(run, /Retry/);
    assert.equal(snapshot.filter((x) => x.notes).length, 0);
    const result = await run();
    assert.equal(result.researchNotes.match(/^## /gm).length, count);
    assert.equal(calls, Math.ceil(count / 5) + 2);
    await assert.rejects(
      () =>
        chapter("Statistics", "test", { ...snapshot[0], search: true }, [], 0),
      /evidence/,
    );
  });
import {
  checkArithmetic,
  validateRows,
} from "../public/synthetic-data-generator/assets/course.mjs";
test("decimal arithmetic and IDs across batches", () => {
  checkArithmetic("0.1 + 0.2 = 0.3");
  assert.throws(() => checkArithmetic("6 * 9 = 41"));
  assert.throws(() =>
    validateRows([{ id: 1 }], [{ id: 1 }], [{ name: "id", type: "id" }], 1),
  );
});
import { quotaFailure } from "../src/utils/studioQuota.ts";
import * as manager from "../public/synthetic-data-generator/assets/requests.mjs";
test("rate limit classifications and retry information", () => {
  assert.equal(
    quotaFailure(429, { quotaId: "RequestsPerDay" }, null).retryable,
    false,
  );
  assert.equal(
    quotaFailure(429, { message: "limit: 0" }, null).retryable,
    false,
  );
  assert.equal(
    quotaFailure(429, { details: [{ retryDelay: "37s" }] }, "4").retryAfter,
    37,
  );
  assert.equal(quotaFailure(403, {}, null).retryable, false);
});
test("keep good sections when a batch is incomplete", async (t) => {
  const sizes = [];
  t.mock.method(globalThis, "fetch", async (_, opts) => {
    const req = JSON.parse(opts.body);
    const sections = JSON.parse(req.prompt.split("\n").at(-1));
    sizes.push(sections.length);
    return Response.json({
      text: JSON.stringify({
        sections: sections.slice(0, 4).map((f) => ({ id: f.id, guide })),
      }),
    });
  });
  const previous = plan(
    Array.from({ length: 5 }, (_, i) => field(i)),
    5,
  ).map((f) => ({ ...f, origin: "Statistics" }));
  await research("Statistics", "test", 5, JSON.parse, () => {}, previous);
  assert.deepEqual(sizes, [5, 1]);
});
test("pause cancels backoff and daily limits never retry", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_, options) => {
    assert.equal(JSON.parse(options.body).apiKey, "new-value");
    return Response.json(
      { error: "quota", retryable: ++calls === 1 },
      { status: 429 },
    );
  });
  manager.begin((_, msg) => {
    if (msg.includes("Retrying")) queueMicrotask(() => manager.stop());
  });
  assert.equal(
    manager.begin(() => {}),
    false,
  );
  await assert.rejects(manager.send("new-value", {}), /Paused/);
  manager.end();
  manager.begin(() => {});
  await assert.rejects(manager.send("new-value", {}), /quota/);
  manager.end();
  assert.equal(calls, 2);
});
