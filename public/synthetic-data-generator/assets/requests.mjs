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
      let response;
      try {
        response = await fetch("/api/synthetic-data/gemini", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal,
          body: JSON.stringify({
            ...params,
            model:
              key === "__INTEGRATED__"
                ? undefined
                : current?.model || selectedModel || params.model,
            apiKey: key === "__INTEGRATED__" ? undefined : key.trim(),
          }),
        });
      } catch {
        signal?.throwIfAborted();
        // A lost browser response may still have consumed a generation. Don't
        // automatically replay it without confirmation from the server.
        throw Error(
          "Browser lost contact with the Studio server. Check that the app is running and reconnect before resuming.",
        );
      }
      signal?.throwIfAborted();
      const data = await response.json().catch(() => null);
      signal?.throwIfAborted();
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw Error(
          "Studio server returned HTTP " +
            response.status +
            " without a usable API response. Check the app server or proxy logs.",
        );
      }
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
        if (response.ok && data.model) current.model = data.model;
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
            " retries • " +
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
          : transientConnection
            ? 2
            : 3;
      const delay = Math.max(
        Number(data.retryAfter) || 0,
        (transientConnection ? 2 : 15) * 2 ** retry + Math.random() * 2,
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
