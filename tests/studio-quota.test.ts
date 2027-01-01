import { test, expect, vi, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/synthetic-data/gemini/route";
afterEach(() => {
  vi.unstubAllGlobals();
});
function request(apiKey: string) {
  return POST(
    new NextRequest("http://localhost/api/synthetic-data/gemini", {
      method: "POST",
      body: JSON.stringify({
        topic: "current statistics",
        section: "latest figures",
        prompt: "Write equations",
        apiKey,
      }),
    }),
  );
}
test("quota remains 429 with provider delay and no server-key or model rotation", async () => {
  const upstream = vi
    .fn()
    .mockImplementation(async () =>
      Response.json(
        { error: { message: "quota" } },
        { status: 429, headers: { "Retry-After": "37" } },
      ),
    );
  vi.stubGlobal("fetch", upstream);
  const response = await request("first-test");
  expect(response.status).toBe(429);
  expect(await response.json()).toMatchObject({
    retryAfter: 37,
    retryable: true,
  });
  expect(upstream).toHaveBeenCalledTimes(1);
  await request("second-test");
  expect(
    upstream.mock.calls.map((c) => c[1].headers["x-goog-api-key"]),
  ).toEqual(["first-test", "second-test"]);
});
test("unsupported model fallback preserves search and fails without sources", async () => {
  const upstream = vi
    .fn()
    .mockResolvedValueOnce(Response.json({}, { status: 404 }))
    .mockResolvedValueOnce(
      Response.json({
        models: [
          {
            name: "models/gemini-2.5-flash",
            supportedGenerationMethods: ["generateContent"],
          },
        ],
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        candidates: [
          {
            finishReason: "STOP",
            content: { parts: [{ text: "no sources" }] },
          },
        ],
      }),
    );
  vi.stubGlobal("fetch", upstream);
  expect((await request("test")).status).toBe(424);
  expect(upstream).toHaveBeenCalledTimes(3);
  for (const i of [0, 2])
    expect(JSON.parse(upstream.mock.calls[i][1].body).tools).toEqual([
      { googleSearch: {} },
    ]);
});
