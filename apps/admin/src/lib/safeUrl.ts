/**
 * A link uploaded by someone outside the company, made safe to open.
 *
 * Only http(s) addresses are returned; anything else (`javascript:`,
 * `data:`, a bare path) becomes null so it is never rendered as a link or an
 * image source. The API now refuses such links, but documents uploaded before
 * that change are still stored.
 */
export function safeExternalUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}
