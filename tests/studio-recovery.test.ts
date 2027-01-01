import { afterEach, expect, test, vi } from "vitest";
import {
  research,
  plan,
  generate,
} from "../public/synthetic-data-generator/assets/course.mjs";
import { submit } from "../public/synthetic-data-generator/assets/jobs.mjs";
import * as manager from "../public/synthetic-data-generator/assets/requests.mjs";
import { POST } from "@/app/api/synthetic-data/gemini/route";
import { NextRequest } from "next/server";

afterEach(() => {
  manager.end();
  manager.selectModel("");
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const guide = {
  level: "Beginner",
  prerequisite: "None",
  topics: ["Sampling", "Inference"],
  example: "Compare samples",
  outcome: "Compare groups",
  approach: "quantitative",
};
const field = (n: number) => ({
  label: "Chapter " + n,
  rules: "Cover the scope",
  description: "Science",
  guide,
});
const json = (data: unknown) => Response.json({ text: JSON.stringify(data) });
const timeout = () =>
  new Response("<html>Gateway Timeout</html>", { status: 504 });

test.each(["test", "__INTEGRATED__"])(
  "gateway 504 while planning uses a compact outline on %s",
  async (key) => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(timeout())
      .mockResolvedValueOnce(json({ fields: [field(1), field(2)] }));
    vi.stubGlobal("fetch", fetch);
    const result = await research("Statistics", key, 2, JSON.parse, () => {});
    expect(result.fields).toHaveLength(2);
    expect(fetch).toHaveBeenCalledTimes(2);
    const second = JSON.parse(fetch.mock.calls[1][1].body);
    expect(second.prompt).toContain("Short phrases");
    expect(second.apiKey).toBe(key === "test" ? key : undefined);
  },
);
test("resume 3/14 preserves completed chapters, shrinks failed research, and retains required sources", async () => {
  const previous = plan(
    Array.from({ length: 14 }, (_, i) => field(i)),
    14,
  ).map((f, i) => ({
    ...f,
    origin: "Statistics",
    ...(i < 3 ? { guide, notes: guide.example } : { search: true }),
  }));
  const batches: string[][] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_, init) => {
      const payload = JSON.parse(init.body);
      expect(payload.search).toBe(true);
      const batch = JSON.parse(payload.prompt.split("\n").at(-1));
      batches.push(batch.map((f: { id: string }) => f.id));
      if (batches.length === 1) return new Response("", { status: 504 });
      return Response.json({
        text: JSON.stringify({
          sections: batch.map((f: { id: string }) => ({ id: f.id, guide })),
        }),
        sources: [{ uri: "https://example.org/source" }],
      });
    }),
  );
  const result = await research(
    "Statistics",
    "test",
    14,
    JSON.parse,
    () => {},
    previous,
  );
  expect(batches.map((b) => b.length)).toEqual([3, 2, 2, 2, 2, 2, 1]);
  expect(batches.slice(1).flat()).toEqual(previous.slice(3).map((f) => f.id));
  expect(result.fields.every((f: { guide: unknown }) => f.guide)).toBe(true);
});
function browser() {
  const store = new Map<string, string>();
  vi.stubGlobal("window", {});
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => store.get(k),
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  });
  return store;
}
const payload = {
  stage: "guide",
  apiKey: "fake-user-key",
  prompt: "private topic",
};
const pending = () => Response.json({ pending: true }, { status: 202 });
const run = () => submit(payload, undefined, vi.fn(), async () => {});
test("a throttled status lookup preserves the alternate-model job on reload", async () => {
  const store = browser();
  const api = vi
    .fn()
    .mockResolvedValueOnce(pending())
    .mockResolvedValueOnce(new Response("Slow down", { status: 429 }))
    .mockResolvedValueOnce(Response.json({ text: "ready" }));
  vi.stubGlobal("fetch", api);
  await expect(
    submit(
      { ...payload, autoModel: "gemini-flash-latest" },
      undefined,
      vi.fn(),
      async () => {},
    ),
  ).rejects.toThrow(/same job/);
  expect(store.size).toBe(1);
  expect((await run()).data.text).toBe("ready");
  const calls = api.mock.calls.map(([, init]) => JSON.parse(init.body));
  expect(calls.map((c) => !!c.poll)).toEqual([false, true, true]);
  expect(new Set(calls.map((c) => c.jobId)).size).toBe(1);
  expect(store.size).toBe(0);
});

test("a stored Gemini 429 completes the job and releases its receipt", async () => {
  const store = browser();
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(pending())
      .mockResolvedValueOnce(
        Response.json(
          {
            error: "Quota",
            model: "gemini-flash-lite-latest",
            code: "quota_unknown",
            fallbackModel: "gemini-flash-latest",
          },
          { status: 429 },
        ),
      ),
  );
  expect(await run()).toMatchObject({
    status: 429,
    data: { fallbackModel: "gemini-flash-latest" },
  });
  expect(store.size).toBe(0);
});

test("a lost acknowledgement and a broken poll only repeat the lookup", async () => {
  const store = browser();
  const api = vi
    .fn()
    .mockResolvedValueOnce(timeout())
    .mockResolvedValueOnce(pending())
    .mockResolvedValueOnce(timeout())
    .mockResolvedValueOnce(Response.json({ text: "ready" }));
  vi.stubGlobal("fetch", api);
  expect((await run()).data.text).toBe("ready");
  const calls = api.mock.calls.map(([, init]) => JSON.parse(init.body));
  expect(calls.map((c) => !!c.poll)).toEqual([false, true, true, true]);
  expect(new Set(calls.map((c) => c.jobId)).size).toBe(1);
  expect(store.size).toBe(0);
});
test("pause and restore reconnect to the same receipt without storing a prompt or API key", async () => {
  const store = browser();
  const api = vi
    .fn()
    .mockResolvedValueOnce(pending())
    .mockResolvedValueOnce(Response.json({ text: "done" }));
  vi.stubGlobal("fetch", api);
  await expect(
    submit(payload, undefined, vi.fn(), async () => {
      throw Error("paused");
    }),
  ).rejects.toThrow("paused");
  const saved = JSON.stringify([...store]);
  expect(saved).not.toContain(payload.prompt);
  expect(saved).not.toContain(payload.apiKey);
  expect((await run()).data.text).toBe("done");
  const [first, last] = api.mock.calls.map(([, init]) => JSON.parse(init.body));
  expect(last).toMatchObject({ poll: true, jobId: first.jobId });
  expect(last.prompt).toBeUndefined();
});
test("a gateway failure with no server receipt reaches batch recovery", async () => {
  browser();
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(timeout())
      .mockResolvedValueOnce(
        Response.json({ code: "job_missing" }, { status: 404 }),
      ),
  );
  expect((await run()).data.code).toBe("response_timeout");
});
const config = {
  cursor: null,
  topic: "Statistics",
  key: "test",
  temperature: 0.3,
  parse: JSON.parse,
  prior: [],
  progress: () => {},
};
test("table batches shrink and a partial final batch does not lose records", async () => {
  const sizes: number[] = [];
  let generated = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_, init) => {
      const size = Number(
        JSON.parse(init.body).prompt.match(/exactly (\d+) fictional/)[1],
      );
      sizes.push(size);
      if (sizes.length === 1) return timeout();
      return json(Array.from({ length: size }, () => ({ id: ++generated })));
    }),
  );
  const saved: number[] = [];
  const out = await generate({
    ...config,
    fields: [{ name: "id", type: "id" }],
    document: false,
    count: 30,
    save: (items: unknown[]) => saved.push(items.length),
  });
  expect(sizes).toEqual([25, 13, 13, 4]);
  expect(saved).toEqual([0, 0, 13, 26, 30]);
  expect(out).toHaveLength(30);
});
test("split a timed-out chapter, checkpoint its explanation, resume just the example", async () => {
  const intro = "The group consists of observations. ".repeat(10);
  const api = vi
    .fn()
    .mockResolvedValueOnce(timeout())
    .mockResolvedValueOnce(Response.json({ text: intro }))
    .mockResolvedValueOnce(
      Response.json({ error: "Daily quota" }, { status: 429 }),
    )
    .mockResolvedValueOnce(
      Response.json({
        text: "<!--example-->Sample<!--steps-->Reasoning<!--result-->Result",
      }),
    );
  vi.stubGlobal("fetch", api);
  let cursor: unknown;
  const opt = {
    ...config,
    document: true,
    count: 1,
    fields: [{ ...field(1), name: "chapter1" }],
    save: (_: unknown, c: unknown) => {
      cursor = c;
    },
  };
  await expect(generate(opt)).rejects.toThrow("Daily quota");
  expect(cursor).toMatchObject({
    part: { section: "chapter1", text: intro.trim() },
  });
  const out = await generate({ ...opt, cursor });
  expect(out[0].content).toContain(intro.trim());
  expect(out[0].content).toContain("Result");
  // Calls 1-4: timeout -> split intro -> daily quota -> resume example; call 5: targeted coverage/depth revision
  expect(api).toHaveBeenCalledTimes(5);
  expect(JSON.parse(api.mock.calls[4][1].body).prompt).toContain(
    "Targeted revision",
  );
  expect(cursor).toBeNull();
});
test("provider timeout, 503 and a fixed quota produce different retry decisions", async () => {
  vi.useFakeTimers();
  manager.begin(vi.fn());
  const api = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json(
        {
          error: "Busy",
          retryable: true,
          model: "gemini-flash-lite-latest",
          fallbackModel: "gemini-flash-latest",
        },
        { status: 503 },
      ),
    )
    .mockResolvedValueOnce(Response.json({ text: "done" }))
    .mockResolvedValueOnce(
      Response.json(
        { error: "Daily quota", retryable: false },
        { status: 429 },
      ),
    )
    .mockResolvedValueOnce(timeout());
  vi.stubGlobal("fetch", api);
  const request = () => manager.send("test", { stage: "guide" });
  const success = request();
  await vi.runAllTimersAsync();
  expect((await success).text).toBe("done");
  expect(JSON.parse(api.mock.calls[1][1].body).autoModel).toBe(
    "gemini-flash-latest",
  );
  const quota = expect(request()).rejects.toThrow("Daily quota");
  await vi.runAllTimersAsync();
  await quota;
  const timed = expect(request()).rejects.toMatchObject({
    code: "response_timeout",
  });
  await vi.runAllTimersAsync();
  await timed;
  expect(api).toHaveBeenCalledTimes(4);
});
test("fast plans, full chapters and explicit model choice retain the same generation controls", async () => {
  const api = vi.fn(async () =>
    Response.json({
      candidates: [
        { finishReason: "STOP", content: { parts: [{ text: "content" }] } },
      ],
    }),
  );
  vi.stubGlobal("fetch", api);
  for (const [stage, model] of [
    ["guide", null],
    ["content", null],
    ["research", "gemini-2.5-flash"],
  ]) {
    const response = await POST(
      new NextRequest("http://localhost/api/synthetic-data/gemini", {
        method: "POST",
        body: JSON.stringify({ apiKey: "mock", prompt: "topic", stage, model }),
      }),
    );
    expect(response.status).toBe(200);
  }
  expect(
    api.mock.calls.map((args) =>
      String((args as unknown[])[0])
        .split("/")
        .at(-1),
    ),
  ).toEqual([
    "gemini-flash-lite-latest:generateContent",
    "gemini-flash-latest:generateContent",
    "gemini-2.5-flash:generateContent",
  ]);
});

test("restoring after a smaller batch pauses keeps the same IDs and prompt", async () => {
  vi.useFakeTimers();
  const initial = plan(
    Array.from({ length: 4 }, (_, i) => field(i)),
    4,
  ).map((f) => ({ ...f, origin: "Statistics" }));
  let saved = initial;
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_, init) => {
      const { prompt } = JSON.parse(init.body);
      calls.push(prompt);
      if (calls.length === 1) return timeout();
      if (calls.length === 2)
        return Response.json({ error: "Stopped" }, { status: 403 });
      const batch = JSON.parse(prompt.split("\n").at(-1));
      return json({
        sections: batch.map(({ id }: { id: string }) => ({ id, guide })),
      });
    }),
  );
  const run = () =>
    research(
      "Statistics",
      "test",
      4,
      JSON.parse,
      (fields: typeof saved) => {
        saved = fields;
      },
      saved,
    );
  const interrupted = expect(run()).rejects.toThrow("Stopped");
  await vi.runAllTimersAsync();
  await interrupted;
  const resumed = run();
  await vi.runAllTimersAsync();
  const result = await resumed;
  expect(calls).toHaveLength(4);
  expect(calls[2]).toBe(calls[1]);
  expect(JSON.stringify(result.fields)).not.toContain("retryPlan");
});
