import { afterEach, expect, test, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/synthetic-data/gemini/route";
import { quotaFailure } from "@/utils/studioQuota";
import * as manager from "../public/synthetic-data-generator/assets/requests.mjs";

vi.mock("@/utils/auth", () => ({ getVerifiedSession: async () => ({identifier:"subscriber",role:"user"}) }));
const lite = "gemini-flash-lite-latest";
const flash = "gemini-flash-latest";
const company = "unit-test-company-api-value";
vi.mock("@/studio/access.mjs", () => ({ accountFor: async () => ({subscriptionPlan: "Pro Plan"}), paid: () => true }));
const integrated = "__INTEGRATED__";
const custom = "unit-test-custom-api-value";
const quota = (error: object = {}, wait = "0") =>
  Response.json({ error }, { status: 429, headers: { "Retry-After": wait } });
const success = () =>
  Response.json({
    candidates: [
      {
        finishReason: "STOP",
        content: { parts: [{ text: "ready" }] },
      },
    ],
  });
const guide = {
  stage: "guide",
  prompt: "Plan statistics",
  topic: "Statistics",
  section: "",
  jsonMode: true,
};
const minute = {
  quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier",
  quotaValue: "15",
};
const daily = {
  quotaId: "GenerateRequestsPerDayPerProjectPerModel",
  quotaValue: "100",
};
const shared = { quotaId: "RequestsPerDayPerProject" };

afterEach(() => {
  manager.end();
  manager.selectModel("");
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

// Exercise the actual scheduler and the Next route together. Intercept every
// provider request and check both the outbound model and the chosen key.
function setup(...replies: Response[]) {
  vi.useFakeTimers();
  vi.stubEnv("GEMINI_API_KEY", company);
  const log = vi.fn();
  manager.begin(log);
  const calls: { model: string; key: string; payload: string; at: number }[] =
    [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url === "/api/synthetic-data/gemini") {
      return POST(
        new NextRequest("http://localhost" + url, {
          method: "POST",
          headers: { "x-guest-access": "true" },
          body: init.body,
        }),
      );
    }
    const model = url.split("/").at(-1)!.split(":")[0];
    const key = new Headers(init.headers).get("x-goog-api-key")!;
    calls.push({ model, key, payload: String(init.body), at: Date.now() });
    const response = replies.shift();
    if (!response) throw Error("Unexpected request");
    return response;
  });
  return { calls, log };
}

test.each([integrated, custom])(
  "automatic research switches once on an unspecified 429 for %s",
  async (key) => {
    const { calls, log } = setup(
      quota({ message: "Quota exceeded" }),
      success(),
      success(),
    );
    const result = manager.send(key, guide);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ model: flash, text: "ready" });
    expect(calls[1].at - calls[0].at).toBeGreaterThanOrEqual(30000);
    expect(calls[1].payload).toBe(calls[0].payload);
    const next = manager.send(key, { ...guide, stage: "research" });
    await vi.runAllTimersAsync();
    await next;
    expect(calls.map((c) => c.model)).toEqual([lite, flash, flash]);
    expect(
      calls.every((c) => c.key === (key === integrated ? company : custom)),
    ).toBe(true);
    expect(JSON.stringify(log.mock.calls)).toContain("Switching to " + flash);
    expect(JSON.stringify(log.mock.calls)).not.toContain("unit-test-");
  },
);

test("a busy writing model falls back to Lite, with the same web source requirement", async () => {
  const { calls } = setup(Response.json({}, { status: 503 }), success());
  const result = expect(
    manager.send(custom, { ...guide, stage: "content", search: true }),
  ).rejects.toThrow(/No web sources/);
  await vi.runAllTimersAsync();
  await result;
  expect(calls.map((c) => c.model)).toEqual([flash, lite]);
  expect(calls[0].payload).toBe(calls[1].payload);
  expect(JSON.parse(calls[1].payload).tools).toEqual([{ googleSearch: {} }]);
});

test.each([integrated, custom])(
  "both automatic models fail, no loop on %s",
  async (key) => {
    const { calls } = setup(
      quota(
        { details: [{ violations: [minute] }, { retryDelay: "44.2s" }] },
        "32",
      ),
      quota(),
    );
    const result = expect(
      manager.send(key, { ...guide, stage: "schema" }),
    ).rejects.toThrow(
      key === integrated
        ? /Both automatic models failed.*administrator/
        : /Both automatic models failed.*Google AI Studio/,
    );
    await vi.runAllTimersAsync();
    await result;
    expect(calls.map((c) => c.model)).toEqual([lite, flash]);
    expect(calls[1].at - calls[0].at).toBeGreaterThanOrEqual(45000);
  },
);

test("fixed per-model quota only tries the other model and never returns to the exhausted one", async () => {
  const { calls } = setup(quota(daily), success(), quota(minute), success());
  const result = manager.send(custom, guide);
  await vi.runAllTimersAsync();
  await result;
  const next = manager.send(custom, guide);
  await vi.runAllTimersAsync();
  await next;
  expect(calls.map((c) => c.model)).toEqual([lite, flash, flash, flash]);
  expect(calls[3].at - calls[2].at).toBeGreaterThanOrEqual(60000);
});

test.each([
  shared,
  { reason: "BILLING_DISABLED" },
  { message: "limit: 0" },
  { quotaId: "GroundingRequestsPerDayPerModel" },
])(
  "fixed or shared restriction stops without another request %j",
  async (error) => {
    const { calls } = setup(quota(error, "20"));
    const result = expect(manager.send(custom, guide)).rejects.toThrow(
      /HTTP 429/,
    );
    await vi.runAllTimersAsync();
    await result;
    expect(calls).toHaveLength(1);
  },
);

test("manual model stays pinned and the one-call probe uses the initial research model", async () => {
  const { calls } = setup(quota(), quota(minute), quota());
  const probe = expect(manager.probe(custom)).rejects.toThrow(/HTTP 429/);
  await vi.runAllTimersAsync();
  await probe;
  manager.selectModel("gemini-2.5-flash");
  const result = expect(manager.send(custom, guide)).rejects.toThrow(
    /HTTP 429/,
  );
  await vi.runAllTimersAsync();
  await result;
  expect(calls.map((c) => c.model)).toEqual([
    lite,
    "gemini-2.5-flash",
    "gemini-2.5-flash",
  ]);
});

test("safe quota details distinguish project-wide token caps, requests and unknown windows", () => {
  const info = quotaFailure(
    429,
    {
      message: "private-project-name",
      details: [
        {
          metadata: {
            quota_limit: "InputTokensPerMinutePerProject",
            quota_limit_value: "42000",
            consumer: "private-project-name",
          },
        },
        { violations: [minute] },
        { retryDelay: "17s" },
      ],
    },
    "125",
  );
  expect(info).toMatchObject({
    code: "quota_minute",
    canSwitch: false,
    retryable: false,
    retryAfter: 125,
    limits: [
      { unit: "tokens", period: "minute", value: 42000, scope: "shared" },
      { unit: "requests", period: "minute", value: 15, scope: "model" },
    ],
  });
  expect(JSON.stringify(info)).not.toContain("private-project-name");
  expect(quotaFailure(429, {}, null)).toMatchObject({
    code: "quota_unknown",
    canSwitch: true,
    retryable: false,
    retryAfter: 0,
  });
  expect(
    quotaFailure(429, { details: [{ violations: [daily, shared] }] }, null),
  ).toMatchObject({
    code: "quota_daily",
    canSwitch: false,
    retryable: false,
  });
});

test("a smaller batch stays on the alternate after an exhausted model and a timeout", async () => {
  const { calls } = setup(
    quota(daily),
    Response.json({}, { status: 504 }),
    success(),
  );
  const result = expect(manager.send(custom, guide)).rejects.toMatchObject({
    code: "response_timeout",
  });
  await vi.runAllTimersAsync();
  await result;
  const next = manager.send(custom, { ...guide, prompt: "Use short phrases" });
  await vi.runAllTimersAsync();
  await next;
  expect(calls.map((c) => c.model)).toEqual([lite, flash, flash]);
});

test("an identified shared per-minute limit waits on the same model", async () => {
  const { calls } = setup(
    quota({ quotaId: "RequestsPerMinutePerProject" }, "65"),
    success(),
  );
  const result = manager.send(integrated, guide);
  await vi.runAllTimersAsync();
  await result;
  expect(calls.map((c) => c.model)).toEqual([lite, lite]);
  expect(calls[1].at - calls[0].at).toBeGreaterThanOrEqual(65_000);
});

test("pause during a pending automatic switch cancels the second call", async () => {
  const { calls, log } = setup(quota());
  log.mockImplementation((_, msg) => {
    if (msg.includes("Switching to")) manager.stop();
  });
  const result = expect(manager.send(custom, guide)).rejects.toThrow(/Paused/);
  await vi.runAllTimersAsync();
  await result;
  expect(calls).toHaveLength(1);
});
