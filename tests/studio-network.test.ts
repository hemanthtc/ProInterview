import { test, expect, vi, afterEach, beforeEach } from "vitest";
import * as manager from "../public/synthetic-data-generator/assets/requests.mjs";
import {
  research,
  plan,
} from "../public/synthetic-data-generator/assets/course.mjs";

const log = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  log.mockClear();
  manager.begin(log);
});
afterEach(() => {
  manager.end();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
function failed(code: string, retryable: boolean) {
  return Response.json(
    { code, retryable, error: "Connection problem", attempts: 1 },
    { status: 502 },
  );
}
test("temporary network issue retries with the same key and records the stage", async () => {
  const api = vi
    .fn()
    .mockResolvedValueOnce(failed("reset", true))
    .mockResolvedValueOnce(Response.json({ text: "ok" }));
  vi.stubGlobal("fetch", api);
  const result = manager.send("custom", { stage: "outline" });
  await vi.runAllTimersAsync();
  expect(await result).toMatchObject({ text: "ok" });
  expect(api).toHaveBeenCalledTimes(2);
  expect(api.mock.calls[1][1].body).toEqual(api.mock.calls[0][1].body);
  expect(
    log.mock.calls.some(
      ([, message]) =>
        message.includes("outline") &&
        message.includes("reset") &&
        message.includes("Retrying"),
    ),
  ).toBe(true);
});
test("connect retries stop after two retries", async () => {
  const api = vi.fn().mockImplementation(() => failed("connect", true));
  vi.stubGlobal("fetch", api);
  const result = expect(
    manager.send("test", { stage: "research" }),
  ).rejects.toThrow(/research.*connect/);
  await vi.runAllTimersAsync();
  await result;
  expect(api).toHaveBeenCalledTimes(3);
});
test("a lost browser response is distinguished from an upstream failure", async () => {
  const api = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
  vi.stubGlobal("fetch", api);
  const result = expect(
    manager.send("test", { stage: "outline" }),
  ).rejects.toThrow(/Browser lost contact/);
  await vi.runAllTimersAsync();
  await result;
  expect(api).toHaveBeenCalledTimes(1);
});
test("timeout reduces batch size without losing completed summaries", async () => {
  const fields = plan(
    Array.from({ length: 5 }, (_, i) => ({
      label: "Subject " + i,
      description: "scope",
      rules: "outcome",
    })),
    5,
  ).map((f) => ({ ...f, origin: "Subject", notes: "" }));
  const guide = {
    level: "Beginner",
    prerequisite: "None",
    topics: ["One", "Two"],
    example: "Compare two cases",
    outcome: "Identify differences",
  };
  Object.assign(fields[0], {
    notes: "Completed before the interruption",
    guide,
  });
  const calls: string[][] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation((_, init) => {
      const batch = JSON.parse(JSON.parse(init.body).prompt.split("\n").at(-1));
      calls.push(batch.map((x: { id: string }) => x.id));
      if (calls.length === 1) return failed("response_timeout", false);
      return Response.json({
        text: JSON.stringify({
          sections: batch.map((f: { id: string }) => ({
            ...f,
            guide,
          })),
        }),
      });
    }),
  );
  const run = research("Subject", "custom", 5, JSON.parse, () => {}, fields);
  await vi.runAllTimersAsync();
  expect((await run).fields[0].notes).toBe(fields[0].notes);
  expect(calls).toEqual([
    ["section_2", "section_3", "section_4", "section_5"],
    ["section_2", "section_3"],
    ["section_4", "section_5"],
  ]);
});

test("the one-call probe uses the user's choice without retrying", async () => {
  const api = vi.fn().mockResolvedValue(failed("reset", true));
  vi.stubGlobal("fetch", api);
  manager.selectModel("gemini-2.5-flash");
  try {
    const result = expect(manager.probe("test")).rejects.toThrow(
      /probe.*reset/,
    );
    await vi.runAllTimersAsync();
    await result;
    expect(api).toHaveBeenCalledTimes(1);
    expect(JSON.parse(api.mock.calls[0][1].body)).toMatchObject({
      model: "gemini-2.5-flash",
      stage: "probe",
    });
  } finally {
    manager.selectModel("");
  }
});
