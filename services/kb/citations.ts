/**
 * The pages grounded searches cite, read from the grounding metadata of Gemini's answers as the
 * server sees them: its own searches (`runGroundedSearch` on the server) and the browser's, which
 * pass through `/gemini-api-proxy`. No search is ever added for this, and only the server records.
 * Pure parsing.
 *
 * A cited link is Google's grounding redirect, whose robots.txt disallows it, with the publisher's
 * domain as its title. So no cited page is fetched: the domains are tallied, and they only decide
 * which allowlisted feeds the observations job reads first.
 */

export interface CitedLink {
  uri: string;
  /** The chunk's title: usually the publisher's domain, sometimes the page title. */
  title: string | null;
}

/** The cited web links in one Gemini response object (a whole answer or one streamed chunk). */
export function citedLinksOf(response: unknown): CitedLink[] {
  const out: CitedLink[] = [];
  const candidates = (response as any)?.candidates;
  if (!Array.isArray(candidates)) return out;
  for (const candidate of candidates) {
    const chunks = candidate?.groundingMetadata?.groundingChunks;
    if (!Array.isArray(chunks)) continue;
    for (const chunk of chunks) {
      const uri = chunk?.web?.uri;
      if (typeof uri !== 'string' || !/^https?:\/\//i.test(uri) || uri.length > 2_000) continue;
      const title = typeof chunk.web.title === 'string' ? chunk.web.title.trim().slice(0, 200) : null;
      out.push({ uri, title: title || null });
    }
  }
  return out;
}

/**
 * The cited links in a Gemini response body as text: one JSON answer, a JSON array of streamed
 * chunks, or server-sent events (`data: {...}` lines). Anything unreadable gives none.
 */
export function citedLinksFromBody(body: string): CitedLink[] {
  const text = body.trim();
  if (!text) return [];
  const parsed: unknown[] = [];
  try {
    const whole = JSON.parse(text);
    parsed.push(...(Array.isArray(whole) ? whole : [whole]));
  } catch {
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^data:\s*(\{.*\})\s*$/);
      if (!m) continue;
      try {
        parsed.push(JSON.parse(m[1]));
      } catch {
        // A cut-off event is skipped.
      }
    }
  }
  const seen = new Set<string>();
  return parsed.flatMap(citedLinksOf).filter((l) => (seen.has(l.uri) ? false : (seen.add(l.uri), true)));
}

/** Whether a Gemini request body asks for Google Search grounding, so its answer may cite pages. */
export function requestsGrounding(body: unknown): boolean {
  const tools = (body as any)?.tools;
  return Array.isArray(tools) && tools.some((t: any) => t && typeof t === 'object' && ('googleSearch' in t || 'google_search' in t || 'googleSearchRetrieval' in t));
}

/** The publisher domain a link names: its title when that is a bare domain, else the link's own host. */
export function publisherDomain(link: CitedLink): string | null {
  const title = (link.title ?? '').toLowerCase();
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(title)) return title.replace(/^www\./, '');
  try {
    const host = new URL(link.uri).hostname.toLowerCase();
    return /(^|\.)vertexaisearch\.cloud\.google\.com$/.test(host) ? null : host.replace(/^www\./, '');
  } catch {
    return null;
  }
}
