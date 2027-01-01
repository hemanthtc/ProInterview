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

test.each([
  ["UND_ERR_CONNECT_TIMEOUT", "connect", true],
  ["EAI_AGAIN", "dns", true],
  ["ENOTFOUND", "dns", false],
  ["SELF_SIGNED_CERT_IN_CHAIN", "tls", false],
  ["ECONNRESET", "reset", true],
  ["UND_ERR_HEADERS_TIMEOUT", "response_timeout", false],
])(
  "reports a safe failure for %s without rotating models",
  async (causeCode, code, retryable) => {
    const error = Object.assign(new Error("sensitive-key"), {
      code: causeCode,
    });
    const upstream = vi
      .fn()
      .mockRejectedValue(new TypeError("fetch failed", { cause: error }));
    vi.stubGlobal("fetch", upstream);
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const response = await request("sensitive-key");
      const result = await response.json();
      expect(response.status).toBe(code === "response_timeout" ? 504 : 502);
      expect(result).toMatchObject({
        code,
        retryable,
        step: "generation",
        attempts: 1,
      });
      expect(JSON.stringify([result, log.mock.calls])).not.toContain(
        "sensitive-key",
      );
      expect(upstream).toHaveBeenCalledTimes(1);
    } finally {
      log.mockRestore();
    }
  },
);
test("generation timeouts during the response body are not classified as an incomplete document", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => {
        throw new DOMException("deadline", "TimeoutError");
      },
    }),
  );
  const response = await request("test");
  expect(response.status).toBe(504);
  expect(await response.json()).toMatchObject({
    step: "response",
    code: "response_timeout",
  });
});
test("non-JSON provider quota and malformed successful response are distinct", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(
        new Response("rate limited", {
          status: 429,
          headers: { "Retry-After": "12" },
        }),
      )
      .mockResolvedValueOnce(new Response("<html>proxy</html>")),
  );
  const quota = await request("test");
  expect(quota.status).toBe(429);
  expect(await quota.json()).toMatchObject({ retryAfter: 12 });
  const invalid = await request("test");
  expect(invalid.status).toBe(502);
  expect(await invalid.json()).toMatchObject({
    code: "invalid_response",
    retryable: false,
  });
});
test("a pasted key with invalid header characters never reaches fetch", async () => {
  const upstream = vi.fn();
  vi.stubGlobal("fetch", upstream);
  expect((await request("test\u200bkey")).status).toBe(400);
  expect(upstream).not.toHaveBeenCalled();
});

test("listing keeps the default alias and a generation probe does not fall back", async () => {
  const upstream = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        models: [
          {
            name: "models/gemini-flash-latest",
            supportedGenerationMethods: ["generateContent"],
          },
        ],
      }),
    )
    .mockResolvedValueOnce(Response.json({}, { status: 404 }));
  vi.stubGlobal("fetch", upstream);
  const call = (params: object) =>
    POST(
      new NextRequest("http://localhost/api/synthetic-data/gemini", {
        method: "POST",
        body: JSON.stringify({ apiKey: "test", ...params }),
      }),
    );
  expect(await (await call({ testKey: true })).json()).toEqual({
    models: ["gemini-flash-latest"],
  });
  expect((await call({ stage: "probe", prompt: "Test" })).status).toBe(404);
  expect(upstream).toHaveBeenCalledTimes(2);
});
