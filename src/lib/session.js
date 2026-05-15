export function extractAccessToken(session) {
  if (session?.accessToken) return String(session.accessToken).trim();
  return "";
}

export function extractSessionToken(session) {
  if (typeof session === "string") return session.trim();
  if (session?.sessionToken) return String(session.sessionToken).trim();

  const cookies = Array.isArray(session)
    ? session
    : Array.isArray(session?.cookies)
      ? session.cookies
      : Array.isArray(session?.storageState?.cookies)
        ? session.storageState.cookies
        : [];

  const cookie = cookies.find(item => [
    "__Secure-next-auth.session-token",
    "__Host-next-auth.session-token",
    "next-auth.session-token",
  ].includes(item?.name));

  return cookie?.value ? String(cookie.value).trim() : "";
}

export function extractCookieExpires(session) {
  const expiresAt = session?.expires ? Date.parse(session.expires) : Number.NaN;
  if (Number.isFinite(expiresAt)) return Math.floor(expiresAt / 1000);
  return Math.floor((Date.now() + 7 * 24 * 60 * 60 * 1000) / 1000);
}
