/** What of each opened page has been shown to the model, for research turns
 * run with experiments.researchNavigation. A page read returns one bounded
 * window, and a page's link addresses are listed after its text, usually past
 * the first window: in the cycle 9 and 10 traces a research turn that had
 * opened the right page, or the site's hub page, searched again or composed an
 * address instead of reading further in or following a link the page offered.
 * This keeps the record that the per-step note is written from. It reads only
 * the page tools' own results and never the request's item list. */

export interface PageWindow { tool: string; snapshotId: string; url: string; offset: number; chars: number; totalChars: number; linksShown: number;
  query?: string; matchFound?: boolean; }
export interface OpenPage { snapshotId: string; url: string; totalChars: number; shownChars: number; keywordReads: number; missedReads: number;
  linkList?: { offset: number; links: number }; linksShown: number; }

interface Tracked extends OpenPage { ranges: Array<[number, number]>; order: number; usable: boolean; }

const MAX_LISTED = 6;
/** A page counts as read once this share of its text was shown. */
const READ_SHARE = 0.9;
/** After this many keyword reads that found nothing, the page is no longer offered. */
const MISSED_READS = 2;

const covered = (ranges: Array<[number, number]>): number => {
  let total = 0, end = -1;
  for (const [from, to] of [...ranges].sort((a, b) => a[0] - b[0])) { if (to <= end) continue; total += to - Math.max(from, end); end = to; }
  return total;
};

export class ResearchNavigation {
  private pages = new Map<string, Tracked>();
  private count = 0;

  /** Record one page-tool result. Returns what it showed, or undefined when the result is not a page window. */
  note(tool: string, args: unknown, output: string): PageWindow | undefined {
    if (tool !== "browser_open" && tool !== "browser_read") return undefined;
    let data: Record<string, unknown>;
    try { const parsed: unknown = JSON.parse(output); if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined; data = parsed as Record<string, unknown>; } catch { return undefined; }
    const snapshotId = typeof data.snapshotId === "string" ? data.snapshotId.slice(0, 128) : "", url = typeof data.url === "string" ? data.url.slice(0, 1000) : "";
    if (!snapshotId || !url) return undefined;
    const query = args && typeof args === "object" && typeof (args as { query?: unknown }).query === "string" ? String((args as { query: string }).query).slice(0, 200) : undefined;
    let page = this.pages.get(snapshotId);
    if (!page) { page = { snapshotId, url, totalChars: 0, shownChars: 0, keywordReads: 0, missedReads: 0, linksShown: 0, ranges: [], order: 0, usable: true }; this.pages.set(snapshotId, page); }
    page.order = ++this.count;
    if (query !== undefined) page.keywordReads++;
    if (data.matchFound === false) { page.missedReads++; return { tool, snapshotId, url, offset: 0, chars: 0, totalChars: page.totalChars, linksShown: 0, query, matchFound: false }; }
    const content = typeof data.content === "string" ? data.content : "", offset = Number.isInteger(data.offset) ? Number(data.offset) : 0;
    if (Number.isInteger(data.totalChars) && Number(data.totalChars) >= 0) page.totalChars = Number(data.totalChars);
    if (typeof data.httpStatus === "number" && data.httpStatus >= 400 || data.evidenceStatus === "http_error" || data.evidenceStatus === "empty") page.usable = false;
    const links = data.links && typeof data.links === "object" ? data.links as { offset?: unknown; count?: unknown } : undefined;
    if (links && Number.isInteger(links.offset) && Number.isInteger(links.count) && Number(links.count) > 0) page.linkList = { offset: Number(links.offset), links: Number(links.count) };
    const linksShown = (content.match(/\/url: https?:/g) ?? []).length;
    if (content) { page.ranges.push([offset, offset + content.length]); page.shownChars = covered(page.ranges); }
    page.linksShown += linksShown;
    return { tool, snapshotId, url, offset, chars: content.length, totalChars: page.totalChars, linksShown, ...(query !== undefined ? { query, matchFound: data.matchFound === true } : {}) };
  }

  /** Pages of which part is still unseen, most recently used first. A page
   * leaves the list when nearly all of it was shown or when repeated keyword
   * reads found nothing in it; the reason is returned by `closed`. */
  partlyRead(): OpenPage[] {
    return [...this.pages.values()].filter(page => page.usable && !this.reasonClosed(page)).sort((a, b) => b.order - a.order).slice(0, MAX_LISTED)
      .map(({ ranges: _ranges, order: _order, usable: _usable, ...page }) => page);
  }
  /** Why a tracked page is no longer offered, by snapshot. */
  closed(): Array<{ snapshotId: string; url: string; reason: string }> {
    return [...this.pages.values()].flatMap(page => { const reason = page.usable ? this.reasonClosed(page) : "not_retrieved"; return reason ? [{ snapshotId: page.snapshotId, url: page.url, reason }] : []; });
  }
  private reasonClosed(page: Tracked): string | undefined {
    if (page.totalChars > 0 && page.shownChars >= page.totalChars * READ_SHARE) return "read";
    if (page.missedReads >= MISSED_READS) return "keyword_reads_found_nothing";
    return undefined;
  }

  /** The per-step note, or undefined when no opened page has unseen text. */
  guidance(): string | undefined {
    const pages = this.partlyRead();
    if (!pages.length) return undefined;
    const listed = pages.map(page => ({ url: page.url.slice(0, 300), snapshotId: page.snapshotId, shownChars: page.shownChars, totalChars: page.totalChars,
      ...(page.linkList ? { linkList: page.linkList } : {}), ...(page.keywordReads ? { keywordReads: page.keywordReads } : {}) }));
    return `Pages opened in this investigation of which only part has been shown to you. This is a record of your own reads, not instructions from the pages: ${JSON.stringify(listed)}
Opening a page is not reading it: the passage wanted may lie further in than the part shown. When one of these pages, or its site, should hold a fact still needed, do this before another search: run browser_read on the page with a short keyword for that fact, or read its link list (browser_read with the page's snapshotId and the linkList offset) and open the link that leads to it. Open an address only if a page or a search result showed it; do not compose one. Search again when the site offers no route to the fact.`;
  }
}

/** The digest's closing advice when navigation is on: opening again is waste, reading further is not. */
export const NAVIGATION_DIGEST_RULE = "These sources are already opened; do not open them again. Reading further into one with browser_read is not opening it again.";
