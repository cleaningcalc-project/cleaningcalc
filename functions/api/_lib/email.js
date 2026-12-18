/**
 * Resolve the trusted public origin used in authentication emails.
 *
 * APP_ORIGIN is deployment configuration, not request input: require it to be
 * a canonical HTTPS origin with no credentials, path, query, or fragment.
 * When it is absent, use the HTTPS origin supplied by the platform Request.
 * Reject oversized values before parsing to keep configuration handling bounded.
 */
export function getEmailOrigin(request, env = {}) {
  const configured = typeof env.APP_ORIGIN === "string" && env.APP_ORIGIN.length
    ? env.APP_ORIGIN
    : null;
  const candidate = configured || (() => {
    try { return new URL(request.url).origin; } catch { return null; }
  })();
  if (!candidate || candidate.length > 2048 || candidate !== candidate.trim()) return null;

  try {
    const url = new URL(candidate);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash ||
      url.origin !== candidate
    ) return null;
    return url.origin;
  } catch {
    return null;
  }
}
