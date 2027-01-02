import { accountFor, paid } from "@/studio/access.mjs";
import { interactiveCapacity } from "@/studio/interactive";
import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getVerifiedSession } from "@/utils/auth";
import { getWorkingGeminiKey, preferTextModels } from "@/utils/gemini";
import { isGroundingTopic, needsChapterSources } from "@/utils/topicClassifier";
import { transportFailure } from "@/utils/studioTransport";
import { studioJob, workerTimeoutMs } from "@/utils/studioJobs";
import { quotaFailure } from "@/utils/studioQuota";

export const dynamic = "force-dynamic";
export const maxDuration = 120;
const base = "https://generativelanguage.googleapis.com/v1beta/models";
const lite = "gemini-flash-lite-latest";
const flash = "gemini-flash-latest";
const json = NextResponse.json;
const modelPoolCache = new Map<string, { at: number; models: string[] }>();
const MODEL_CACHE_TTL_MS = 10 * 60_000;
const keyDigest = (k: string) => createHash("sha256").update(k).digest("hex");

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
  const session = custom ? null : await getVerifiedSession(req);
  if (!custom) {
    if (!session) return json({ error: "Sign in or enter a custom key." }, { status: 401 });
    if (!paid(await accountFor(session)))
      return json({ error: "Integrated generation requires a paid plan. Choose Custom API." }, { status: 403 });
  }
  if (body?.apiKey !== undefined && (!custom || /[^!-~]/.test(custom)))
    return json({ error: "Enter a valid API key." }, { status: 400 });
  const key = custom || getWorkingGeminiKey();
  if (!key) return json({ error: "Gemini key unavailable." }, { status: 400 });
  if (
    !body ||
    (body.poll !== undefined && typeof body.poll !== "boolean") ||
    (!body.testKey &&
      !body.poll &&
      (typeof body.prompt !== "string" || !body.prompt.trim()))
  )
    return json({ error: "Prompt required." }, { status: 400 });
  const supported = ["guide", "research", "schema", "rows", "content"];
  if (
    body.poll ||
    (body.jobId &&
      supported.includes(body.stage) &&
      !body.testKey &&
      process.env.MONGODB_URI)
  ) {
    if (
      typeof body.jobId !== "string" ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(body.jobId)
    )
      return json({ error: "Invalid job ID." }, { status: 400 });
    if (!process.env.MONGODB_URI)
      return json({ code: "job_missing", attempts: 0 }, { status: 404 });
    const owner = custom
      ? "custom:" + custom
      : session
        ? "account:" + session.identifier
        : "guest";
    const {
      stage,
      prompt,
      model,
      topic,
      section,
      temperature,
      search,
      jsonMode,
    } = body;
    return studioJob(
      body.jobId,
      owner,
      JSON.stringify([
        stage,
        prompt,
        model,
        topic,
        section,
        temperature,
        search,
        jsonMode,
        body.maxOutputTokens,
        body.alternate,
        body.autoModel,
      ]),
      body.poll === true,
      () => generate(body, key, !!custom, AbortSignal.timeout(workerTimeoutMs)),
    );
  }
  // Leave time for a structured response ahead of a ~30s gateway deadline.
  const deadline = AbortSignal.timeout(
    body.testKey
      ? 15_000
      : process.env.NODE_ENV === "development"
        ? 100_000
        : 23_000,
  );
  return generate(body, key, !!custom, deadline, req.signal);
}

type RequestBody = {
  stage?: string;
  testKey?: boolean;
  model?: string;
  prompt?: string;
  topic?: string;
  section?: string;
  search?: boolean;
  jsonMode?: boolean;
  temperature?: number;
  maxOutputTokens?: number;
  alternate?: boolean;
  autoModel?: string;
};

async function generate(
  body: RequestBody,
  key: string,
  custom: boolean,
  deadline: AbortSignal,
  client?: AbortSignal,
) {
  const headers = { "x-goog-api-key": key, "Content-Type": "application/json" };
  const started = Date.now();
  const signal = client ? AbortSignal.any([client, deadline]) : deadline;
  let step = "prepare";
  // Prefer fast planning, retain full Flash for detailed writing. A model
  // explicitly chosen by a Custom API user takes precedence over both.
  const light = ["guide", "research", "schema", "rows", "probe"].includes(
    body.stage || "",
  );
  // Keep supporting the old alternate flag for open Studio tabs. Allow any
  // valid Flash text model discovered for this API key.
  const preference =
    typeof body.autoModel === "string" &&
    /^gemini-[\w.-]*flash[\w.-]*$/i.test(body.autoModel)
      ? body.autoModel
      : undefined;
  let model =
    preference ?? (light !== (body.alternate === true) ? lite : flash);
  const automatic = !(custom && body.model) && body.stage !== "probe";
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
      ).filter((m) => /^gemini-.*flash/.test(m));
      modelPoolCache.set(keyDigest(key), { at: Date.now(), models });
      return models.filter((m) => body.testKey || m !== model);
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
        needsChapterSources(body.topic!, body.section!, body.search === true)
      : isGroundingTopic(prompt);
    if (custom && body.model && /^gemini-[\w.-]+$/.test(body.model))
      model = body.model;
    const planning = ["guide", "research", "schema"].includes(body.stage || "");
    const task =
      search && planning
        ? "Use Google Search to check the relevant authoritative sources for this plan. Describe what to cover, without teaching the lesson or generating sample data. Preserve the requested JSON format.\n" +
          prompt
        : prompt;
    const guideObjectSchema = {
      type: "OBJECT",
      properties: {
        level: { type: "STRING" },
        prerequisite: { type: "STRING" },
        topics: { type: "ARRAY", items: { type: "STRING" } },
        example: { type: "STRING" },
        approach: {
          type: "STRING",
          enum: [
            "programming",
            "quantitative",
            "analysis",
            "practical",
            "other",
          ],
        },
        visual: { type: "STRING" },
        outcome: { type: "STRING" },
        verify: { type: "STRING" },
        exam: { type: "BOOLEAN" },
      },
      required: [
        "level",
        "prerequisite",
        "topics",
        "example",
        "approach",
        "outcome",
        "exam",
      ],
    };
    const guideOutlineSchema = {
      type: "OBJECT",
      properties: {
        fields: {
          type: "ARRAY",
          items: {
            type: "OBJECT",
            properties: {
              label: { type: "STRING" },
              description: { type: "STRING" },
              rules: { type: "STRING" },
              search: { type: "BOOLEAN" },
              guide: guideObjectSchema,
            },
            required: ["label", "description", "rules"],
          },
        },
      },
      required: ["fields"],
    };
    const researchSectionsSchema = {
      type: "OBJECT",
      properties: {
        sections: {
          type: "ARRAY",
          items: {
            type: "OBJECT",
            properties: {
              id: { type: "STRING" },
              search: { type: "BOOLEAN" },
              guide: guideObjectSchema,
            },
            required: ["id", "guide"],
          },
        },
      },
      required: ["sections"],
    };
    const activeSchema =
      body.jsonMode && !search
        ? body.stage === "guide"
          ? guideOutlineSchema
          : body.stage === "research"
            ? researchSectionsSchema
            : undefined
        : undefined;
    const requestedTokens =
      typeof body.maxOutputTokens === "number" &&
      Number.isFinite(body.maxOutputTokens)
        ? Math.max(256, Math.min(8192, Math.floor(body.maxOutputTokens)))
        : 8192;
    const payload: Record<string, any> = {
      contents: [{ role: "user", parts: [{ text: task }] }],
      generationConfig: {
        temperature: Number.isFinite(body.temperature) ? body.temperature : 0.5,
        maxOutputTokens: requestedTokens,
        ...(body.jsonMode && !search
          ? { responseMimeType: "application/json" }
          : {}),
        ...(activeSchema ? { responseSchema: activeSchema } : {}),
      },
      ...(search ? { tools: [{ googleSearch: {} }] } : {}),
    };
    if (body.stage === "probe") payload.generationConfig.maxOutputTokens = 256;
    while (attempts < 2) {
      if (!custom) {
        if (!await interactiveCapacity(model,payload,true))
          return json({code:"quota_minute",error:"Shared Studio capacity is busy. Try again later.",retryable:true,retryAfter:60,attempts,model},{status:429});
      }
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
        if (
          attempts === 1 &&
          response.status === 400 &&
          payload.generationConfig.responseSchema &&
          /response.?schema|schema/i.test(data.error?.message || "")
        ) {
          delete payload.generationConfig.responseSchema;
          continue;
        }
        const unsupported =
          response.status === 404 ||
          (response.status === 400 &&
            /search.*not supported|does not support.*search/i.test(
              data.error?.message || "",
            ));
        if (attempts === 1 && unsupported && automatic && !preference) {
          const options = await discover();
          if (!Array.isArray(options)) return options;
          if (options.length) {
            model = options[0];
            continue;
          }
        }
        const failure = quotaFailure(
          response.status,
          data.error,
          response.headers.get("retry-after"),
          search,
        );
        // The browser schedules the retry after the provider's wait. Never
        // start a second generation inside a quota-limited HTTP request.
        const switchable =
          response.status === 503 ||
          ("canSwitch" in failure && failure.canSwitch);
        let fallbackModel: string | undefined;
        if (automatic && switchable) {
          const cached = modelPoolCache.get(keyDigest(key));
          const pool =
            cached && Date.now() - cached.at < MODEL_CACHE_TTL_MS
              ? cached.models
              : [];
          fallbackModel =
            model === lite || model === flash
              ? model === lite
                ? flash
                : lite
              : pool.find((m) => m !== model);
        }
        return json(
          {
            ...failure,
            fallbackModel,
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
      if (!text || candidate.finishReason !== "STOP") {
        const truncated = candidate?.finishReason === "MAX_TOKENS";
        return json(
          {
            error: truncated
              ? "Response hit the output token limit (truncated). Retrying with a smaller or split section."
              : "Incomplete response. Retry with a smaller batch.",
            code: "incomplete",
            truncated,
            finishReason: candidate?.finishReason || null,
            model,
            attempts,
          },
          { status: 422 },
        );
      }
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
      client?.aborted ?? false,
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
