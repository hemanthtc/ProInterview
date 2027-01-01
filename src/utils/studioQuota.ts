// Return only derived categories and numeric limits. Provider errors can
// include private project identifiers, request URLs and other metadata.
type Detail = {
  quotaId?: string;
  quotaMetric?: string;
  quotaValue?: number | string;
  quotaDimensions?: { model?: string };
  reason?: string;
  retryDelay?: string;
  metadata?: Record<string, string>;
  violations?: Detail[];
};
type ProviderError = Detail & { message?: string; details?: Detail[] };

function limitInfo(detail: Detail) {
  const meta = detail.metadata;
  const name = [
    detail.quotaId,
    detail.quotaMetric,
    meta?.quota_limit,
    meta?.quota_metric,
  ].join(" ");
  const raw = detail.quotaValue ?? meta?.quota_limit_value;
  const value =
    /^\d+$/.test(String(raw)) && Number.isSafeInteger(Number(raw))
      ? Number(raw)
      : undefined;
  const period = /per[ _-]?day|daily|\brpd\b/i.test(name)
    ? "day"
    : /per[ _-]?min(?:ute)?|\b[rt]pm\b/i.test(name)
      ? "minute"
      : undefined;
  const unit = /grounding|google[ _-]?search/i.test(name)
    ? "searches"
    : /token|\btpm\b/i.test(name)
      ? "tokens"
      : /request|\brp[dm]\b/i.test(name)
        ? "requests"
        : undefined;
  const scope =
    unit === "searches" || /across (?:all )?models|project[ -]wide/i.test(name)
      ? "shared"
      : detail.quotaDimensions?.model || /per[ _-]?model/i.test(name)
        ? "model"
        : /per[ _-]?project|per[ _-]?user|per[ _-]?region/i.test(name)
          ? "shared"
          : undefined;
  return { period, unit, value, scope };
}

function describe429(
  error: ProviderError,
  details: Detail[],
  retryAfter: number,
  searchUsed = false,
) {
  const violations = [error, ...details].flatMap((d) =>
    Array.isArray(d.violations) ? d.violations : [],
  );
  const limits = [error, ...details, ...violations]
    .filter(Boolean)
    .map(limitInfo)
    .filter((l) => l.period || l.unit || l.scope || l.value !== undefined);
  const message = typeof error.message === "string" ? error.message : "";
  const hints = limitInfo({ quotaId: message });
  const daily =
    limits.some((l) => l.period === "day") || hints.period === "day";
  const zero =
    limits.some((l) => l.value === 0) ||
    /\blimit\s*[:=]\s*0\b(?!\.\d)/i.test(message);
  const billing = /billing[ _-]?(disabled|required)|enable billing/i.test(
    [message, error.reason, ...details.map((d) => d.reason)].join(" "),
  );
  const minute =
    limits.some((l) => l.period === "minute") || hints.period === "minute";
  const fixed = billing || zero || daily;
  // Never resend a fixed-limit request to the same model. A switch for a
  // daily/zero limit needs explicit evidence that every limit is per model.
  const modelOnly =
    limits.length > 0 && limits.every((l) => l.scope === "model");
  const unknownSearchQuota =
    searchUsed && !modelOnly && !minute && retryAfter === 0;
  const shared =
    limits.some((l) => l.scope === "shared") ||
    hints.scope === "shared" ||
    unknownSearchQuota;
  const canSwitch =
    !billing && !shared && (!fixed || modelOnly) && retryAfter <= 120;
  const retryable =
    !fixed &&
    !unknownSearchQuota &&
    (minute || retryAfter > 0) &&
    retryAfter <= 120;
  const code = billing
    ? "quota_billing"
    : zero
      ? "quota_zero"
      : daily
        ? "quota_daily"
        : minute
          ? "quota_minute"
          : retryAfter
            ? "quota_temporary"
            : "quota_unknown";
  const reasons = {
    quota_billing: "Gemini reports a billing restriction.",
    quota_zero: "Google reports a zero allowance for this quota.",
    quota_daily: "The daily Gemini limit was reached.",
    quota_minute: "Gemini's per-minute limit was reached.",
    quota_temporary:
      "Google requested a wait without specifying the quota window.",
    quota_unknown:
      searchUsed || /grounding|google[ _-]?search/i.test(message)
        ? "Google Search grounding quota reached or unavailable on this API key. Free-tier keys often have limited or zero Search grounding quota."
        : /tokens? per min|\btpm\b/i.test(message)
          ? "Gemini's per-minute token limit was reached."
          : /requests? per min|\brpm\b/i.test(message)
            ? "Gemini's per-minute request limit was reached."
            : "Google did not specify a quota window or retry time.",
  };
  const summary = limits
    .filter((l) => l.unit && (l.period || l.value !== undefined))
    .map((l) =>
      [l.value, l.unit, l.period && "per " + l.period]
        .filter((v) => v !== undefined)
        .join(" "),
    );
  const suffix = summary.length
    ? " Reported quota — " + [...new Set(summary)].join(", ") + "."
    : "";
  return {
    code,
    retryAfter,
    retryable,
    canSwitch,
    error: reasons[code] + suffix,
    limits,
  };
}

export function quotaFailure(
  status: number,
  provider: ProviderError | null | undefined,
  retryHeader: string | null,
  searchUsed = false,
) {
  const error = provider || {};
  const details = Array.isArray(error.details)
    ? error.details.filter(Boolean)
    : [];
  const message = typeof error.message === "string" ? error.message : "";
  const seconds =
    retryHeader && !/^\d+(?:\.\d+)?$/.test(retryHeader)
      ? (Date.parse(retryHeader) - Date.now()) / 1000
      : Number(retryHeader);
  const retryAfter = Math.ceil(
    Math.max(
      Number.isFinite(seconds) ? seconds : 0,
      ...details.map(
        (d) =>
          Number(/^(\d+(?:\.\d+)?)s$/.exec(String(d.retryDelay))?.[1]) || 0,
      ),
      Number(message.match(/retry in\s+(\d+(?:\.\d+)?)s/i)?.[1]) || 0,
      0,
    ),
  );
  if (status === 429) return describe429(error, details, retryAfter, searchUsed);
  if (
    [401, 403].includes(status) ||
    /API_KEY_INVALID|API key not valid/i.test(
      [message, error.reason, ...details.map((d) => d.reason)].join(" "),
    )
  )
    return {
      error:
        "Gemini rejected the key or its permissions. Check the selected project.",
      retryable: false,
    };
  return {
    retryAfter,
    retryable: [500, 502, 503, 504].includes(status),
    error:
      status >= 500
        ? "Gemini temporarily unavailable."
        : "Gemini rejected this request. Check model access and input.",
  };
}
