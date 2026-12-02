const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);

/**
 * Returns true only if the input is a valid absolute URL using http: or https:.
 * Rejects javascript:, data:, vbscript:, file:, relative paths, and malformed URLs.
 */
export function isSafeHttpUrl(rawUrl: string | undefined | null): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return ALLOWED_PROTOCOLS.has(parsed.protocol);
  } catch {
    return false;
  }
}

/**
 * Returns a trimmed http:// or https:// URL string when valid, or null otherwise.
 */
export function sanitizeHttpUrl(
  rawUrl: string | undefined | null
): string | null {
  if (!isSafeHttpUrl(rawUrl)) return null;
  return rawUrl!.trim();
}
