export function normalizeSpace(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

export function timestampForPath(date) {
  return date.toISOString().replace(/[:.]/g, "-");
}

export function safePathPart(value) {
  return String(value || "screenshot")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    || "screenshot";
}
