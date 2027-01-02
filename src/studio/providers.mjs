import { createHash } from "node:crypto";
import { quotaFailure } from "../utils/studioQuota";

export function settings(provider, search) {
  const model = {
    gemini: search
      ? process.env.STUDIO_SEARCH_MODEL || "gemini-2.5-flash-lite"
      : process.env.STUDIO_MODEL || "gemini-3.5-flash-lite",
    perplexity: process.env.STUDIO_SONAR || "sonar",
    openai: process.env.STUDIO_OPENAI || "gpt-4.1-mini",
    anthropic: process.env.STUDIO_ANTHROPIC || "claude-sonnet-4-6",
  }[provider];
  if (
    !model ||
    !/^[\w.-]+$/.test(model) ||
    (search && !["gemini", "perplexity"].includes(provider))
  )
    throw Error("Unsupported provider capability");
  return model;
}

const pacific = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Los_Angeles",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
export function resetAt(t) {
  let lo = t,
    hi = t + 26 * 3600000;
  while (hi - lo > 1000) {
    const mid = Math.floor((lo + hi) / 2);
    if (pacific.format(mid) === pacific.format(t)) lo = mid;
    else hi = mid;
  }
  return hi;
}

// Atomic rolling minute across workers. Keep quota for interactive work.
// Same-project keys must use the same group. Unknown custom keys are independent estimates.
export async function reserve(
  db,
  provider,
  model,
  group,
  prompt,
  now = Date.now(),
  studio = true,
) {
  if (provider === "gemini") {
    model =
      {
        "gemini-flash-lite-latest":
          process.env.STUDIO_MODEL || "gemini-3.5-flash-lite",
        "gemini-flash-latest":
          process.env.STUDIO_FLASH_ALIAS || "gemini-3.8-flash",
      }[model] || model;
  }
  const id = createHash("sha256")
    .update(JSON.stringify([provider, model, group]))
    .digest("hex");
  const coll = db.collection("studio_limits");
  const [rpm, rpd, tpm] =
    JSON.parse(process.env.STUDIO_LIMITS || "{}")[model] ||
    (provider !== "gemini"
      ? [4, 100, 100000]
      : /^gemini-3\.[15]-flash-lite$/.test(model)
        ? [12, 500, 200000]
        : model === "gemini-2.5-flash-lite"
          ? [8, 20, 200000]
          : [4, 20, 200000]);
  const cap = group === "integrated" ? Math.floor(rpd * 0.35) : rpd;
  const size = Buffer.byteLength(prompt) + 256;
  if (!cap || !rpm || size > tpm) return { blocked: true };
  for (let i = 0; i < 5; i++) {
    const old = await coll.findOne({ _id: id });
    const minute = (old?.minute || []).filter((x) => x.at > now - 60000);
    const day = pacific.format(now);
    const count = old?.day === day ? old.count : 0;
    const used = old?.day === day ? old.studioCalls || 0 : 0;
    if (count >= rpd || (studio && used >= cap)) return { until: resetAt(now) };
    if (minute.length >= rpm || minute.reduce((n, x) => n + x.size, size) > tpm)
      return { until: minute[0].at + 60001 };
    const next = (minute.at(-1)?.at || 0) + Math.ceil(60000 / rpm);
    if (next > now) return { until: next };
    try {
      const result = await coll.updateOne(
        { _id: id, rev: old?.rev ?? 0 },
        {
          $inc: { rev: 1 },
          $set: {
            minute: [...minute, { at: now, size }],
            day,
            count: count + 1,
            studioCalls: used + (studio ? 1 : 0),
          },
        },
        { upsert: !old },
      );
      if (result.matchedCount || result.upsertedCount) return {};
    } catch (e) {
      if (e.code !== 11000) throw e;
    }
  }
  return { until: now + 5000 };
}

export async function generate(
  provider,
  key,
  model,
  { prompt, search, json, tokens },
) {
  const messages = [{ role: "user", content: prompt }];
  let url, body;
  const headers = { "Content-Type": "application/json" };
  if (provider === "gemini") {
    url =
      "https://generativelanguage.googleapis.com/v1beta/models/" +
      model +
      ":generateContent";
    headers["x-goog-api-key"] = key;
    body = {
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: json ? 0.25 : 0.6,
        maxOutputTokens: tokens,
        ...(json && !search ? { responseMimeType: "application/json" } : {}),
      },
      ...(search ? { tools: [{ googleSearch: {} }] } : {}),
    };
  } else if (provider === "anthropic") {
    url = "https://api.anthropic.com/v1/messages";
    headers["x-api-key"] = key;
    headers["anthropic-version"] = "2023-06-01";
    body = { model, messages, max_tokens: tokens };
  } else if (provider === "openai" || provider === "perplexity") {
    url =
      provider === "openai"
        ? "https://api.openai.com/v1/chat/completions"
        : "https://api.perplexity.ai/chat/completions";
    headers.Authorization = "Bearer " + key;
    body = { model, messages, max_tokens: tokens };
  } else throw Error("Unsupported provider");
  const r = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(105000),
    redirect: "error",
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    const info = quotaFailure(
      r.status,
      d.error,
      r.headers.get("retry-after"),
      search,
    );
    return {
      failure: info.code || "provider_" + r.status,
      delay: Math.max(0, info.retryAfter || 0),
      retry: r.status === 429 || r.status >= 500,
    };
  }
  const c = d.candidates?.[0],
    choice = d.choices?.[0];
  const text =
    c?.content?.parts
      ?.filter((p) => !p.thought)
      .map((p) => p.text)
      .join("") ??
    choice?.message?.content ??
    d.content?.map((p) => p.text).join("");
  const finish = c?.finishReason ?? choice?.finish_reason ?? d.stop_reason;
  if (!["STOP", "stop", "end_turn"].includes(finish) || !text)
    return { failure: "incomplete", retry: true };
  const sources =
    c?.groundingMetadata?.groundingChunks
      ?.map((x) => x.web?.uri)
      .filter(Boolean) ??
    d.citations ??
    [];
  return {
    text,
    sources,
    tokens:
      d.usageMetadata?.totalTokenCount ??
      d.usage?.total_tokens ??
      (d.usage?.input_tokens || 0) + (d.usage?.output_tokens || 0),
  };
}
