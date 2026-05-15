export function redact(value) {
  return String(value)
    .replace(/Bearer\s+[A-Za-z0-9._-]+/g, "Bearer [REDACTED]")
    .replace(/eyJ[A-Za-z0-9._-]{80,}/g, "[JWT_REDACTED]")
    .replace(/(__Secure-next-auth\.session-token=)[^;\s]+/g, "$1[REDACTED]")
    .replace(/(sessionToken"?\s*[:=]\s*"?)[^"\s,}]+/gi, "$1[REDACTED]")
    .replace(/(accessToken"?\s*[:=]\s*"?)[^"\s,}]+/gi, "$1[REDACTED]")
    .replace(/pk_live_[A-Za-z0-9_-]+/g, "pk_live_[REDACTED]")
    .replace(/apiKey=[^&#]+/g, "apiKey=[REDACTED]")
    .replace(/token%22%3A%22[^%]+/g, "token%22%3A%22[REDACTED]")
    .replace(/controllerId=[^&#]+/g, "controllerId=[REDACTED]")
    .replace(/cs_(live|test)_[A-Za-z0-9_-]+/g, "cs_$1_[REDACTED]")
    .replace(/(checkout\/openai_llc\/)[A-Za-z0-9_-]+/g, "$1[REDACTED]")
    .replace(/#fid[^\s"']+/g, "#fid[REDACTED]")
    .replace(/\b\d{12,19}\b/g, "[CARD_REDACTED]");
}

export function redactObject(value) {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(redactObject);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    /token|secret|session|authorization|cookie/i.test(key) ? "[REDACTED]" : redactObject(item),
  ]));
}

export function redactUrl(value) {
  return redact(value);
}

export function redactFrameUrl(value) {
  const text = String(value || "");
  if (!text) return "";

  try {
    const parsed = new URL(text);
    if (parsed.hostname.includes("stripe.com")) {
      return `${parsed.origin}${parsed.pathname}`;
    }
    return redactUrl(`${parsed.origin}${parsed.pathname}`);
  } catch {
    return redactUrl(text.split(/[?#]/)[0]);
  }
}
