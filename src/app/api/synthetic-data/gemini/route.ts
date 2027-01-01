import { NextRequest, NextResponse } from "next/server";
import { getVerifiedSession } from "@/utils/auth";
import { getWorkingGeminiKey, preferTextModels } from "@/utils/gemini";
import { isGroundingTopic, needsChapterSources } from "@/utils/topicClassifier";
import { transportFailure } from "@/utils/studioTransport";
import { quotaFailure } from "@/utils/studioQuota";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
const base = "https://generativelanguage.googleapis.com/v1beta/models";
const json = NextResponse.json;

async function readResponse(response: Response) {
  try {
    const data = await response.json();
    if (!data || typeof data !== "object" || Array.isArray(data))
      throw new SyntaxError();
    return data;
  } catch (error) {
    // An HTML error page must not hide a real provider status (e.g. 429).
    if (!response.ok) return {};
    throw error;
  }
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const custom =
    typeof body?.apiKey === "string"
      ? body.apiKey.trim().replace(/^(['"])(.+)\1$/, "$2")
      : "";
  if (!custom && (body?.testKey || body?.stage === "probe")) {
    return json(
      { error: "Diagnostics require a custom API key." },
      { status: 403 },
    );
  }
  if (
    !custom &&
    !(await getVerifiedSession(req)) &&
    req.cookies.get("userLoggedIn")?.value !== "guest" &&
    req.headers.get("x-guest-access") !== "true"
  )
    return json({ error: "Sign in or enter a custom key." }, { status: 401 });
  if (body?.apiKey !== undefined && (!custom || /[^!-~]/.test(custom)))
    return json({ error: "Enter a valid API key." }, { status: 400 });
  const key = custom || getWorkingGeminiKey();
  if (!key) return json({ error: "Gemini key unavailable." }, { status: 400 });
  const headers = { "x-goog-api-key": key, "Content-Type": "application/json" };
  const started = Date.now();
  // Allow local development extra time for longer outlines. Production must
  // still respond within the hosting function's 60 second deadline.
  const deadline = AbortSignal.timeout(
    body?.testKey
      ? 15000
      : process.env.NODE_ENV === "development"
        ? 100000
        : 50000,
  );
  const signal = AbortSignal.any([req.signal, deadline]);
  let step = "prepare";
  let model = "gemini-flash-latest";
  let attempts = 0;
  try {
    const discover = async () => {
      step = "model listing";
      const response = await fetch(base + "?pageSize=100", {
        headers,
        signal,
        cache: "no-store",
      });
      const data = await readResponse(response);
      if (!response.ok)
        return json(
          quotaFailure(
            response.status,
            data.error,
            response.headers.get("retry-after"),
          ),
          { status: response.status },
        );
      const models = preferTextModels(
        (data.models || [])
          .filter((m: any) =>
            m.supportedGenerationMethods?.includes("generateContent"),
          )
          .map((m: any) => m.name.replace(/^models\//, "")),
      ).filter(
        (m) => /^gemini-.*flash/.test(m) && (body.testKey || m !== model),
      );
      return models;
    };
    if (body?.testKey) {
      const result = await discover();
      return Array.isArray(result) ? json({ models: result }) : result;
    }
    const prompt = body?.prompt;
    if (typeof prompt !== "string" || !prompt.trim())
      return json({ error: "Prompt required." }, { status: 400 });
    const structured =
      typeof body.topic === "string" && typeof body.section === "string";
    const search = structured
      ? body.stage !== "outline" &&
        needsChapterSources(body.topic, body.section, body.search === true)
      : isGroundingTopic(prompt);
    if (custom && /^gemini-[\w.-]+$/.test(String(body.model)))
      model = body.model;
    const planning = ["guide", "research", "schema"].includes(body.stage);
    const task =
      search && planning
        ? "Use Google Search to check the relevant authoritative sources for this plan. Describe what to cover, without teaching the lesson or generating sample data. Preserve the requested JSON format.\n" +
          prompt
        : prompt;
    const payload = {
      contents: [{ role: "user", parts: [{ text: task }] }],
      generationConfig: {
        temperature: Number.isFinite(body.temperature) ? body.temperature : 0.5,
        maxOutputTokens: 8192,
        ...(body.jsonMode && !search
          ? { responseMimeType: "application/json" }
          : {}),
      },
      ...(search ? { tools: [{ googleSearch: {} }] } : {}),
    };
    while (attempts < 2) {
      attempts++;
      step = "generation";
      const response = await fetch(base + "/" + model + ":generateContent", {
        method: "POST",
        cache: "no-store",
        headers,
        signal,
        body: JSON.stringify(payload),
      });
      step = "response";
      const data = await readResponse(response);
      if (!response.ok) {
        const unsupported =
          response.status === 404 ||
          (response.status === 400 &&
            /search.*not supported|does not support.*search/i.test(
              data.error?.message || "",
            ));
        if (attempts === 1 && unsupported && body.stage !== "probe") {
          const options = await discover();
          if (!Array.isArray(options)) return options;
          if (options.length) {
            model = options[0];
            continue;
          }
        }
        return json(
          {
            ...quotaFailure(
              response.status,
              data.error,
              response.headers.get("retry-after"),
            ),
            model,
            attempts,
          },
          { status: response.status },
        );
      }
      const candidate = data.candidates?.[0];
      const text = candidate?.content?.parts
        ?.filter((p: any) => !p.thought)
        .map((p: any) => p.text || "")
        .join("");
      const sources = (candidate?.groundingMetadata?.groundingChunks || [])
        .map((c: any) => c.web)
        .filter((w: any) => w?.uri?.startsWith("https://"));
      if (!text || candidate.finishReason !== "STOP")
        return json(
          {
            error: "Incomplete response. Retry with a smaller batch.",
            code: "incomplete",
            model,
            attempts,
          },
          { status: 422 },
        );
      if (search && !sources.length)
        return json(
          {
            error: "No web sources returned. Retry the pending research.",
            model,
            attempts,
          },
          { status: 424 },
        );
      return json(
        {
          model,
          attempts,
          text,
          sources,
          searchRequired: search,
          grounded: sources.length > 0,
          usage: data.usageMetadata,
        },
        { headers: { "X-Grounded": String(sources.length > 0) } },
      );
    }
  } catch (error) {
    const { status, ...failure } = transportFailure(
      error,
      deadline.aborted,
      req.signal.aborted,
    );
    const elapsedMs = Date.now() - started;
    console.warn("[Studio Gemini]", {
      step,
      model,
      attempts,
      elapsedMs,
      code: failure.code,
    });
    return json({ ...failure, step, elapsedMs, model, attempts }, { status });
  }
  return json({ error: "Model unavailable." }, { status: 503 });
}
