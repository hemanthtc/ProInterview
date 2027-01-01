// Only send known codes to the client. Fetch exceptions can contain headers,
// prompt fragments or request URLs. Do not log the raw error object.
function transportCodes(error: unknown, depth = 0): string[] {
  if (!error || typeof error !== "object" || depth > 3) return [];
  const { code, cause, errors } = error as {
    code?: unknown;
    cause?: unknown;
    errors?: unknown;
  };
  return [
    ...(typeof code === "string" ? [code] : []),
    ...transportCodes(cause, depth + 1),
    ...(Array.isArray(errors)
      ? errors.slice(0, 8).flatMap((e) => transportCodes(e, depth + 1))
      : []),
  ];
}

export function transportFailure(
  error: unknown,
  timeout: boolean,
  cancelled: boolean,
) {
  const problem = (
    code: string,
    message: string,
    status = 502,
    retryable = false,
  ) => ({
    code,
    error: message,
    status,
    retryable,
  });
  if (cancelled) return problem("cancelled", "Request cancelled.", 499);
  const codes = transportCodes(error);
  const has = (...values: string[]) => values.some((v) => codes.includes(v));
  if (
    timeout ||
    (error instanceof Error && error.name === "TimeoutError") ||
    has("UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT")
  )
    return problem(
      "response_timeout",
      "Gemini did not finish before the server deadline.",
      504,
    );
  if (has("ENOTFOUND", "EAI_AGAIN"))
    return problem(
      "dns",
      "The server could not resolve generativelanguage.googleapis.com. Check the server’s DNS or VPN settings.",
      502,
      has("EAI_AGAIN"),
    );
  if (
    codes.some((c) =>
      /^(?:CERT_|ERR_TLS_|ERR_SSL_|UNABLE_TO_VERIFY_|UNABLE_TO_GET_ISSUER|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT)/.test(
        c,
      ),
    )
  )
    return problem(
      "tls",
      "The server could not establish a trusted HTTPS connection to Gemini. Check the system clock, proxy and trusted certificates.",
    );
  if (
    has(
      "ETIMEDOUT",
      "UND_ERR_CONNECT_TIMEOUT",
      "ENETUNREACH",
      "EHOSTUNREACH",
      "ECONNREFUSED",
    )
  )
    return problem(
      "connect",
      "The server could not connect to generativelanguage.googleapis.com over HTTPS. Check its network, firewall or proxy.",
      502,
      true,
    );
  if (has("ECONNRESET", "UND_ERR_SOCKET", "EPIPE"))
    return problem(
      "reset",
      "The connection to Gemini closed unexpectedly.",
      502,
      true,
    );
  if (error instanceof SyntaxError)
    return problem(
      "invalid_response",
      "Gemini returned an unreadable response. Check for an intervening network proxy.",
    );
  if (error instanceof TypeError && error.message === "fetch failed")
    return problem(
      "network",
      "The app server could not reach Gemini. Check Test API connection.",
      502,
      true,
    );
  return problem(
    "studio_error",
    "Studio could not process the Gemini response. Check the server console for the failed step.",
    500,
  );
}
