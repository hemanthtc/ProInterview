import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/synthetic-data/gemini/route";
import { workerTimeoutMs } from "@/utils/studioJobs";

const mocks = vi.hoisted(() => ({
  pending: [] as (() => Promise<void>)[],
  findOne: vi.fn(),
  updateOne: vi.fn(),
  createIndex: vi.fn().mockResolvedValue("expiresAt_1"),
}));
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: (run: () => Promise<void>) => mocks.pending.push(run),
}));
vi.mock("@/utils/db", () => ({ default: vi.fn() }));
vi.mock("mongoose", () => ({
  default: { connection: { collection: () => mocks } },
}));

const request = {
  jobId: "09bf08ca-3b4e-4f59-a282-01b8a37c57c8",
  apiKey: "fake-test-key",
  stage: "guide",
  topic: "Statistics",
  section: "",
  prompt: "a private request",
};
const poll = { jobId: request.jobId, apiKey: request.apiKey, poll: true };
function post(body: object) {
  return POST(
    new NextRequest("http://localhost/api/synthetic-data/gemini", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );
}
const api = vi.fn();
let saved: Record<string, unknown> | undefined;
beforeEach(() => {
  vi.stubEnv("MONGODB_URI", "mongodb://mock");
  vi.stubGlobal("fetch", api);
  api.mockResolvedValueOnce(
    Response.json({
      candidates: [
        {
          finishReason: "STOP",
          content: { parts: [{ text: "returned guide" }] },
        },
      ],
    }),
  );
  mocks.findOne.mockImplementation(({ _id }) =>
    saved?._id === _id ? saved : null,
  );
  mocks.updateOne.mockImplementation(({ _id }, { $setOnInsert, $set }) => {
    if ($setOnInsert) {
      if (saved) return { upsertedCount: 0 };
      saved = $setOnInsert;
      return { upsertedCount: 1 };
    }
    if (!saved || _id !== saved._id) throw Error("unknown job");
    Object.assign(saved, $set);
    return { modifiedCount: 1 };
  });
});
afterEach(() => {
  saved = undefined;
  mocks.pending.length = 0;
  api.mockReset();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("one background task per matching receipt, private results, and no raw credentials or prompts in MongoDB", async () => {
  expect((await post(request)).status).toBe(202);
  expect((await post(request)).status).toBe(202);
  expect((await post(poll)).status).toBe(202);
  expect(
    (await post({ ...poll, apiKey: "different-test-account" })).status,
  ).toBe(404);
  expect((await post({ ...request, prompt: "a changed request" })).status).toBe(
    409,
  );
  expect(mocks.pending).toHaveLength(1);
  expect(api).not.toHaveBeenCalled();
  await mocks.pending[0]();
  const result = await post(poll);
  expect(result.headers.get("cache-control")).toContain("no-store");
  expect(await result.json()).toMatchObject({ text: "returned guide" });
  expect((await post(request)).status).toBe(200);
  expect(api).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(saved)).not.toContain(request.apiKey);
  expect(JSON.stringify(saved)).not.toContain(request.prompt);
  expect(mocks.createIndex).toHaveBeenCalledWith(
    { expiresAt: 1 },
    { expireAfterSeconds: 0 },
  );
});
test("a host that never starts the worker allows a bounded inline fallback", async () => {
  vi.useFakeTimers();
  await post(request);
  vi.advanceTimersByTime(16_000);
  expect(await (await post(poll)).json()).toMatchObject({
    code: "worker_unavailable",
    attempts: 0,
  });
  expect(api).not.toHaveBeenCalled();
});
test("an interrupted worker returns a structured timeout after its deadline", async () => {
  vi.useFakeTimers();
  await post(request);
  Object.assign(saved!, { deadline: new Date(Date.now() + workerTimeoutMs) });
  vi.advanceTimersByTime(workerTimeoutMs + 1);
  expect(await (await post(poll)).json()).toMatchObject({
    workerExpired: true,
    code: "response_timeout",
  });
  expect(api).not.toHaveBeenCalled();
});
test("a malformed background receipt cannot invoke a model", async () => {
  expect((await post({ ...request, jobId: "bad-id" })).status).toBe(400);
  expect(api).not.toHaveBeenCalled();
});
