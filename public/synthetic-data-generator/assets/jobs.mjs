// A receipt lets the browser reconnect to the same generation after a pause,
// reload or gateway failure. Never put the request or key in the receipt.
const stages = ["guide", "research", "schema", "rows", "content"];
const receiptName = "studio-pending-generation-v1";
const receiptTTL = 30 * 60_000;
let useInline = false;
async function ticket(payload) {
  if (
    !stages.includes(payload.stage) ||
    !globalThis.crypto?.randomUUID ||
    useInline ||
    typeof window === "undefined"
  )
    return;
  const id = crypto.randomUUID();
  try {
    const hash = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(
        // A pending retry can be running on the alternate model when the
        // page reloads. Manual model changes still invalidate the receipt.
        JSON.stringify({
          ...payload,
          alternate: undefined,
          autoModel: undefined,
        }),
      ),
    );
    const fingerprint = Array.from(new Uint8Array(hash)).join(".");
    const old = JSON.parse(sessionStorage.getItem(receiptName) || "null");
    const resume = old?.fingerprint === fingerprint && old.until > Date.now();
    const jobId = resume ? old.jobId : id;
    sessionStorage.setItem(
      receiptName,
      JSON.stringify({ jobId, fingerprint, until: Date.now() + receiptTTL }),
    );
    return { jobId, resume };
  } catch {
    return { jobId: id, resume: false };
  }
}

function forget(jobId) {
  try {
    if (
      JSON.parse(sessionStorage.getItem(receiptName) || "null")?.jobId === jobId
    )
      sessionStorage.removeItem(receiptName);
  } catch {}
}

function problem(status, data, response) {
  if (status === 504)
    return {
      ...data,
      code: "response_timeout",
      error:
        data?.code === "response_timeout"
          ? data.error
          : "The request timed out while waiting for Gemini.",
      attempts: data?.attempts ?? 1,
      retryable: false,
    };
  if (typeof data?.error === "string" || data?.code === "job_missing")
    return data;
  const retryAfter = response.headers.get("Retry-After");
  const seconds =
    Number(retryAfter) || (Date.parse(retryAfter) - Date.now()) / 1000;
  const retryable =
    [502, 503].includes(status) || (status === 429 && seconds > 0);
  return {
    error:
      status === 429
        ? "The website is rate limited."
        : retryable
          ? "The website is temporarily unavailable."
          : "The Studio server returned an unreadable response. Resume after checking the server.",
    code: "gateway_response",
    retryable,
    retryAfter: Math.max(0, Math.ceil(seconds) || 0),
  };
}

async function post(payload, signal) {
  const response = await fetch("/api/synthetic-data/gemini", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: payload.poll
      ? AbortSignal.any([
          ...(signal ? [signal] : []),
          AbortSignal.timeout(12_000),
        ])
      : signal,
    body: JSON.stringify(payload),
    cache: "no-store",
  });
  const raw = await response.json().catch(() => null);
  signal?.throwIfAborted();
  const data =
    raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
  if (!response.ok || !data) {
    // Distinguish a completed upstream failure from a broken status lookup.
    const lost =
      !data?.code &&
      !data?.model &&
      !data?.attempts &&
      [502, 503, 504].includes(response.status) &&
      (!data?.error || response.status === 504);
    return {
      status: response.ok ? 502 : response.status,
      ok: false,
      lost,
      data: problem(response.status, data, response),
    };
  }
  return { status: response.status, ok: true, data };
}

export async function submit(payload, signal, log, sleep) {
  const receipt = await ticket(payload);
  const jobId = receipt?.jobId;
  let checking = !!receipt?.resume,
    accepted = checking,
    failures = 0;
  let lost;
  const started = Date.now();
  let nextLog = 15_000;
  for (;;) {
    signal?.throwIfAborted();
    let result;
    try {
      result = await post(
        checking
          ? { jobId, poll: true, apiKey: payload.apiKey }
          : { ...payload, jobId },
        signal,
      );
    } catch {
      signal?.throwIfAborted();
      if (!jobId)
        throw Error(
          "Browser lost contact with the Studio server. Check the app is running before resuming.",
        );
      result = {
        ok: false,
        status: 0,
        data: {
          code: "offline",
          error:
            "Browser lost contact with the Studio server. Reconnect before resuming.",
        },
      };
    }
    const { status, data } = result;
    if (!jobId) return result;
    if (status === 202 && data.pending === true) {
      if (!accepted)
        log?.(
          "info",
          payload.stage +
            " is running in the background. Waiting for the result…",
        );
      accepted = true;
      failures = 0;
    } else if (
      checking &&
      status === 429 &&
      !data.model &&
      !(typeof data.code === "string" && data.code.startsWith("quota_"))
    ) {
      // A rate-limited lookup says nothing about the underlying request.
      // Leave the receipt in place so Resume cannot duplicate the work.
      throw Error(
        "The website limited the status check. Wait and resume to check the same job.",
      );
    } else if (status === 404 && data.code === "job_missing" && checking) {
      if (lost) {
        forget(jobId);
        return lost;
      }
      if (receipt.resume) {
        // An expired or unacknowledged receipt. Submit once with the same ID.
        checking = false;
        receipt.resume = false;
        accepted = false;
        continue;
      }
      forget(jobId);
      throw Error(
        "The background job is no longer available. Resume from the last checkpoint.",
      );
    } else if (data.code === "worker_unavailable") {
      // The worker missed its atomic start window and cannot submit this job.
      useInline = true;
      forget(jobId);
      log?.(
        "warn",
        "Background processing is unavailable. Using shorter requests.",
      );
      return submit(payload, signal, log, sleep);
    } else if (data.code === "job_unavailable" || status === 0 || result.lost) {
      if (!checking) lost = result;
      // Retry the receipt lookup only. A failed status check is not a
      // failed generation, and must never start another billable request.
      if (++failures > 3)
        throw Error(
          "Cannot confirm the background result. Resume to check the same job.",
        );
    } else {
      forget(jobId);
      if (data.workerExpired) useInline = true;
      return result;
    }
    if (Date.now() - started > 125_000)
      throw Error(
        "Background processing is still pending. Resume to check the same job.",
      );
    checking = true;
    const elapsed = Date.now() - started;
    if (elapsed >= nextLog) {
      log?.(
        "info",
        payload.stage +
          " · " +
          Math.round(elapsed / 1000) +
          "s elapsed. Checking the existing job without a new generation.",
      );
      nextLog = elapsed + 15_000;
    }
    await sleep(
      failures
        ? failures * 1000
        : Math.min(4500, 1600 + Math.floor(elapsed / 15)),
      signal,
    );
  }
}
