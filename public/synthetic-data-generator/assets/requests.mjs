import { submit } from "./jobs.mjs";
let job,
  tail = Promise.resolve(),
  next = 0;
// Model choice is scoped to this page and reset when the key changes.
export let selectedModel = "";
export function selectModel(model) {
  selectedModel = model;
}
export let mode = "Balanced";
export function setMode(value) {
  mode = value;
}
export function begin(log) {
  if (job) return false;
  job = {
    log,
    controller: new AbortController(),
    requests: 0,
    interval: 1500,
    retries: 0,
    exhausted: new Set(),
    tokens: 0,
  };
  return true;
}
export function stop(reason = "Paused") {
  job?.controller.abort(new Error(reason + ". Completed batches retained."));
}
export function end() {
  job = null;
}
export function ensureActive() {
  job?.controller.signal.throwIfAborted();
}
function sleep(ms, signal) {
  signal?.throwIfAborted();
  if (ms <= 0) return;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    function cancel() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal?.addEventListener("abort", cancel, { once: true });
  });
}
export function note(message) {
  job?.log("warn", message);
}
export function canShrink(error) {
  return ["response_timeout", "incomplete"].includes(error?.code);
}

export function send(key, params) {
  const current = job;
  const execute = async () => {
    const signal = current?.controller.signal;
    const log = current?.log;
    const integrated = key === "__INTEGRATED__";
    const model = integrated ? undefined : selectedModel || params.model;
    const diagnostic = params.testKey || params.stage === "probe";
    const automatic = !model && !diagnostic;
    let switched = false;
    for (let retry = 0; ; retry++) {
      signal?.throwIfAborted();
      await sleep(next - Date.now(), signal);
      signal?.throwIfAborted();
      const started = Date.now();
      const response = await submit(
        {
          ...params,
          model,
          autoModel: automatic ? current?.autoModel : undefined,
          apiKey: integrated ? undefined : key.trim(),
        },
        signal,
        log,
        sleep,
      );
      signal?.throwIfAborted();
      const { data } = response;
      const step = params.testKey
        ? "model listing"
        : params.stage || "generation";
      const elapsed = ((Date.now() - started) / 1000).toFixed(1);
      const detail = [
        step,
        elapsed + "s",
        !response.ok && "HTTP " + response.status,
        data.code,
        response.status === 429 &&
          (integrated ? "Integrated API" : "Custom API"),
        response.status === 429 && data.model,
      ]
        .filter(Boolean)
        .join(" · ");
      if (current) {
        current.requests += data.attempts ?? 1;
        current.tokens += data.usage?.totalTokenCount || 0;
        current.interval =
          response.status === 429
            ? Math.min(15000, current.interval * 2)
            : Math.max(1500, current.interval - 250);
        next = Date.now() + current.interval;
        log(
          response.ok ? "info" : "warn",
          detail +
            " • " +
            (response.status === 429 ? "" : (data.model || "Gemini") + " • ") +
            current.requests +
            (current.requests === 1 ? " request • " : " requests • ") +
            current.retries +
            (current.retries === 1 ? " retry • " : " retries • ") +
            current.tokens +
            " reported tokens",
        );
      }
      if (response.ok) return data;
      const failure = Object.assign(
        Error("[" + detail + "] " + (data.error || "Generation failed")),
        {
          code: data.code,
          status: response.status,
        },
      );
      const transientConnection = [
        "network",
        "connect",
        "dns",
        "reset",
      ].includes(data.code);
      const quota = response.status === 429;
      const fixed = ["quota_daily", "quota_zero", "quota_billing"].includes(
        data.code,
      );
      if (fixed && current && data.model) current.exhausted.add(data.model);
      const fallback =
        automatic &&
        !switched &&
        current &&
        (quota || response.status === 503) &&
        data.fallbackModel &&
        data.fallbackModel !== data.model &&
        !current.exhausted.has(data.fallbackModel)
          ? data.fallbackModel
          : undefined;
      const limit = diagnostic ? 0 : quota ? 1 : 2;
      const quotaDelay =
        data.code === "quota_minute" && !data.retryAfter ? 60 : 30;
      const base = transientConnection ? 2 : quota ? quotaDelay : 5;
      const delay = Math.max(
        Number(data.retryAfter) || 0,
        base * 2 ** retry + Math.random() * 2,
      );
      const bothFailed = switched && (quota || response.status === 503);
      if (
        !current ||
        (!data.retryable && !fallback) ||
        retry >= limit ||
        bothFailed ||
        delay > 120
      ) {
        if (bothFailed)
          failure.message +=
            " Both automatic models failed. No further automatic attempts.";
        if (data.retryAfter > 0 && !fixed)
          failure.message +=
            " Wait at least " + data.retryAfter + " seconds before resuming.";
        if (
          quota &&
          typeof data.code === "string" &&
          data.code.startsWith("quota_")
        ) {
          if (data.code === "quota_daily")
            failure.message += " Resume after the daily quota resets.";
          failure.message += integrated
            ? " Contact the ProInterview administrator to check the company project's limits."
            : " Check this key's project and model limits in Google AI Studio.";
        }
        throw failure;
      }
      if (fallback) {
        // A timed-out alternative may need a smaller batch. Keep its model
        // for that recovery too, so we do not re-send to an exhausted model.
        current.autoModel = fallback;
        switched = true;
      }
      current.retries++;
      log(
        "warn",
        failure.message +
          (fallback ? " Switching to " + fallback + " in " : " Retrying in ") +
          Math.ceil(delay) +
          "s" +
          (fallback ? "." : " (" + (retry + 1) + "/" + limit + ")."),
      );
      await sleep(delay * 1000, signal);
    }
  };
  const task = tail.then(execute);
  tail = task.catch(() => {});
  return task;
}
export async function legacy(prompt, jsonMode, key, temperature, model) {
  return (
    await send(key, {
      prompt,
      jsonMode,
      temperature,
      model: model === "gemini-3-flash-preview" ? undefined : model,
    })
  ).text;
}

export async function probe(key) {
  const data = await send(key, {
    stage: "probe",
    topic: "Connection test",
    section: "",
    jsonMode: true,
    temperature: 0,
    prompt: 'Respond with only this JSON object: {"ok":true}',
  });
  return data.model;
}
