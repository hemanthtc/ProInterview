let job,
  tail = Promise.resolve(),
  next = 0;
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
export function send(key, params) {
  const current = job;
  const execute = async () => {
    const signal = current?.controller.signal;
    const log = current?.log;
    for (let retry = 0; ; retry++) {
      signal?.throwIfAborted();
      await sleep(next - Date.now(), signal);
      signal?.throwIfAborted();
      const response = await fetch("/api/synthetic-data/gemini", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal,
        body: JSON.stringify({
          ...params,
          model: current?.model || params.model,
          apiKey: key === "__INTEGRATED__" ? undefined : key.trim(),
        }),
      });
      signal?.throwIfAborted();
      const data = await response
        .json()
        .catch(() => ({ error: "Invalid API response." }));
      signal?.throwIfAborted();
      if (current) {
        current.requests += data.attempts ?? 1;
        current.tokens += data.usage?.totalTokenCount || 0;
        if (response.ok && data.model) current.model = data.model;
        current.interval =
          response.status === 429
            ? Math.min(15000, current.interval * 2)
            : Math.max(1500, current.interval - 250);
        next = Date.now() + current.interval;
        log(
          response.ok ? "info" : "warn",
          (data.model || "Gemini") +
            " • " +
            current.requests +
            " requests • " +
            current.retries +
            " retries • " +
            current.tokens +
            " reported tokens",
        );
      }
      if (response.ok) return data;
      const failure = Object.assign(Error(data.error || "Generation failed"), {
        code: data.code,
        status: response.status,
      });
      const delay = Math.max(
        Number(data.retryAfter) || 0,
        15 * 2 ** retry + Math.random() * 2,
      );
      if (data.retryAfter > 120)
        failure.message +=
          " Retry in at least " + data.retryAfter + " seconds.";
      if (!current || !data.retryable || retry >= 3 || delay > 120)
        throw failure;
      current.retries++;
      log(
        "warn",
        failure.message +
          " Retrying in " +
          Math.ceil(delay) +
          "s (" +
          (retry + 1) +
          "/3).",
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
