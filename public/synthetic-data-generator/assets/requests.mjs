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
    for (let retry = 0; ; retry++) {
      signal?.throwIfAborted();
      await sleep(next - Date.now(), signal);
      signal?.throwIfAborted();
      const started = Date.now();
      const model =
        key === "__INTEGRATED__" ? undefined : selectedModel || params.model;
      const response = await submit(
        {
          ...params,
          model,
          ...(current?.alternate &&
          !model &&
          !params.testKey &&
          params.stage !== "probe"
            ? { alternate: true }
            : {}),
          apiKey: key === "__INTEGRATED__" ? undefined : key.trim(),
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
      ]
        .filter(Boolean)
        .join(" · ");
      if (current) {
        current.requests += data.attempts ?? 1;
        current.tokens += data.usage?.totalTokenCount || 0;
        if (
          !model &&
          response.status === 503 &&
          retry === 0 &&
          !params.testKey &&
          params.stage !== "probe"
        )
          current.alternate = true;
        current.interval =
          response.status === 429
            ? Math.min(15000, current.interval * 2)
            : Math.max(1500, current.interval - 250);
        next = Date.now() + current.interval;
        log(
          response.ok ? "info" : "warn",
          detail +
            " • " +
            (data.model || "Gemini") +
            " • " +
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
      const limit =
        params.stage === "probe" || params.testKey
          ? 0
          : response.status === 429
            ? 1
            : 2;
      const delay = Math.max(
        Number(data.retryAfter) || 0,
        (transientConnection ? 2 : response.status === 429 ? 30 : 5) *
          2 ** retry +
          Math.random() * 2,
      );
      if (data.retryAfter > 120)
        failure.message +=
          " Retry in at least " + data.retryAfter + " seconds.";
      if (!current || !data.retryable || retry >= limit || delay > 120)
        throw failure;
      current.retries++;
      log(
        "warn",
        failure.message +
          " Retrying in " +
          Math.ceil(delay) +
          "s (" +
          (retry + 1) +
          "/" +
          limit +
          ").",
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
