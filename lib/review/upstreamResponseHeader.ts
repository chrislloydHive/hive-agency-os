/**
 * Read one header from a Drive/gaxios response.
 * gaxios uses the Fetch Headers object, which Object.entries() does not enumerate.
 */
export function readUpstreamHeader(headers: unknown, name: string): string | undefined {
  if (!headers) return undefined;
  if (typeof (headers as { get?: unknown }).get === 'function') {
    const value = (headers as { get: (n: string) => string | null }).get(name);
    if (value != null && value !== '') return value;
  }
  if (typeof headers !== 'object') return undefined;
  const want = name.toLowerCase();
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() !== want || value == null) continue;
    if (Array.isArray(value)) return value[0] != null ? String(value[0]) : undefined;
    return String(value);
  }
  return undefined;
}
