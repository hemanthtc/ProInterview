export function quotaFailure(
  status: number,
  error: any,
  retryHeader: string | null,
) {
  const details = JSON.stringify(error || {});
  const daily = /per[ _-]?day|daily|requestsperday|\brpd\b/i.test(details);
  const billing =
    /billing disabled|enable billing|limit:\s*0\b|quotaValue":"0"/i.test(
      details,
    );
  const delay = Array.isArray(error?.details)
    ? error.details.find((d: any) => d?.retryDelay)?.retryDelay
    : undefined;
  const seconds = retryHeader
    ? Number(retryHeader) || (Date.parse(retryHeader) - Date.now()) / 1000
    : 0;
  const retryAfter = Math.ceil(
    Math.max(
      seconds || 0,
      parseFloat(delay) || 0,
      Number(details.match(/retry in ([\d.]+)s/i)?.[1]) || 0,
    ),
  );
  if (status === 429)
    return {
      retryAfter,
      retryable: !daily && !billing,
      error: daily
        ? "Daily Gemini quota exhausted. Resume after the project quota resets."
        : billing
          ? "No available quota for this model. Check project billing and access."
          : "Gemini quota or rate limit reached. Check the project limits in AI Studio.",
    };
  if (
    [401, 403].includes(status) ||
    /API_KEY_INVALID|API key not valid/i.test(details)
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
