/** What of each opened page has been shown to the model, for research turns
 * run with experiments.researchNavigation. A page read returns one bounded
 * window, and a page's link addresses are listed after its text, usually past
 * the first window: in the cycle 9 and 10 traces a research turn that had
 * opened the right page, or the site's hub page, searched again or composed an
 * address instead of reading further in or following a link the page offered.
 * This keeps the record that the per-step note is written from. It reads only
 * the page tools' own results and never the request's item list. */

export interface PageWindow { tool: string; snapshotId: string; url: string; offset: number; chars: number; totalChars: number; linksShown: number;
  query?: string; matchFound?: boolean; nextOffset?: number | null; visibleLinks?: Array<{ url: string; offset: number }>; }
export interface OpenPage { snapshotId: string; url: string; totalChars: number; shownChars: number; keywordReads: number; missedReads: number;
  linkList?: { offset: number; links: number }; nextLinkOffset?: number | null; linksShown: number;
  returnedLinks?: Array<{ url: string; label?: string }>;
  lastWindow?: { callId: string; messageSha256: string; offset: number }; }

interface Tracked extends OpenPage { routes: Map<string, string>; ranges: Array<[number, number]>; order: number; unavailable?: "not_retrieved" | "snapshot_expired"; }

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
  private opened = new Set<string>();

  expire(snapshotId: string): void {
    const page = this.pages.get(snapshotId);
    if (page) { page.unavailable = "snapshot_expired"; delete page.linkList; delete page.nextLinkOffset; }
  }

  /** Record one bounded page-tool result. Returns what it showed, or undefined when the result is not a page window. */
  note(tool: string, args: unknown, output: string, message?: { callId: string; messageSha256: string }): PageWindow | undefined {
    if (tool !== "browser_open" && tool !== "browser_read") return undefined;
    let data: Record<string, unknown>;
    try { const parsed: unknown = JSON.parse(output); if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined; data = parsed as Record<string, unknown>; } catch { return undefined; }
    const snapshotId = typeof data.snapshotId === "string" ? data.snapshotId.slice(0, 128) : "", url = typeof data.url === "string" ? data.url.slice(0, 1000) : "";
    if (!snapshotId || !url) return undefined;
    if (Array.isArray(data.expiredSnapshots)) for (const id of data.expiredSnapshots) if (typeof id === "string") this.expire(id);
    const query = args && typeof args === "object" && typeof (args as { query?: unknown }).query === "string" ? String((args as { query: string }).query).slice(0, 200) : undefined;
    let page = this.pages.get(snapshotId);
    if (tool === "browser_open") {
      this.opened.add(url);
      const requestUrl = (args as { url?: unknown } | null)?.url;
      if (typeof requestUrl === "string") this.opened.add(requestUrl);
      if (page?.unavailable || page?.url !== url) page = undefined;
    }
    if (!page) { page = { snapshotId, url, routes: new Map(), totalChars: 0, shownChars: 0, keywordReads: 0, missedReads: 0, linksShown: 0, ranges: [], order: 0 }; this.pages.set(snapshotId, page); }
    page.order = ++this.count;
    if (message) page.lastWindow = { ...message, offset: Number.isInteger(data.offset) ? Number(data.offset) : 0 };
    if (tool === "browser_open" || data.matchFound === true) page.missedReads = 0;
    if (query !== undefined) page.keywordReads++;
    if (data.matchFound === false) { page.missedReads++; return { tool, snapshotId, url, offset: 0, chars: 0, totalChars: page.totalChars, linksShown: 0, query, matchFound: false }; }
    const content = typeof data.content === "string" ? data.content : "", offset = Number.isInteger(data.offset) ? Number(data.offset) : 0;
    if (Number.isInteger(data.totalChars) && Number(data.totalChars) >= 0) page.totalChars = Number(data.totalChars);
    if (typeof data.httpStatus === "number" && data.httpStatus >= 400 || data.evidenceStatus === "http_error" || data.evidenceStatus === "empty") page.unavailable = "not_retrieved";
    const links = data.links && typeof data.links === "object" ? data.links as { offset?: unknown; count?: unknown } : undefined;
    if (links && Number.isInteger(links.offset) && Number.isInteger(links.count) && Number(links.count) > 0) page.linkList = { offset: Number(links.offset), links: Number(links.count) };
    const nextOffset = Number.isSafeInteger(data.nextOffset) ? Number(data.nextOffset) : data.nextOffset === null ? null : undefined;
    const visibleLinks: Array<{ url: string; offset: number }> = [];
    for (const match of content.matchAll(/\/url: (https?:\/\/[^\s<>]+)/gu)) {
      // A URL clipped by the end of the window is not a delivered address.
      if (match.index + match[0].length === content.length && offset + content.length < page.totalChars) continue;
      visibleLinks.push({ url: match[1], offset: offset + match.index + 6 });
      const label = /(?:^|\n)[^\n]*?link "([^"\n]{1,300})"[^\n]*\n\s*-?\s*$/u.exec(content.slice(0, match.index))?.[1] ?? "";
      page.routes.set(match[1], label || page.routes.get(match[1]) || "");
    }
    const linksShown = visibleLinks.length;
    const linkStart = page.nextLinkOffset ?? page.linkList?.offset;
    if (page.nextLinkOffset !== null && linkStart !== undefined && offset <= linkStart && offset + content.length > linkStart && nextOffset !== undefined) {
      // Replay the last incomplete list line, including a split in its marker
      // or scheme. A line longer than a whole window must still make progress.
      const lastLineOffset = offset + content.lastIndexOf("\n") + 1;
      page.nextLinkOffset = nextOffset !== null && lastLineOffset > linkStart && lastLineOffset < offset + content.length
        ? lastLineOffset : nextOffset;
    }
    if (content) { page.ranges.push([offset, offset + content.length]); page.shownChars = covered(page.ranges); }
    page.linksShown += linksShown;
    return { tool, snapshotId, url, offset, chars: content.length, totalChars: page.totalChars, linksShown, nextOffset, ...(visibleLinks.length ? { visibleLinks } : {}), ...(query !== undefined ? { query, matchFound: data.matchFound === true } : {}) };
  }

  private outstanding(page: Tracked): Array<{ url: string; label?: string }> {
    return [...page.routes].filter(([url]) => !this.opened.has(url)).map(([url, label]) => ({ url, ...(label ? { label } : {}) }));
  }

  /** Pages of which part is still unseen, most recently used first. A page
   * leaves the list when nearly all of it was shown or when repeated keyword
   * reads found nothing in it; the reason is returned by `closed`. */
  partlyRead(): OpenPage[] {
    return [...this.pages.values()].filter(page => !this.reasonClosed(page)).sort((a, b) => b.order - a.order).slice(0, MAX_LISTED)
      .map(tracked => {
        const { ranges: _ranges, order: _order, unavailable: _unavailable, routes: _routes, ...page } = tracked;
        const links = this.outstanding(tracked);
        return links.length ? { ...page, returnedLinks: links.slice(0, 8) } : page;
      });
  }
  /** Why a tracked page is no longer offered, by snapshot. */
  closed(): Array<{ snapshotId: string; url: string; reason: string }> {
    return [...this.pages.values()].flatMap(page => { const reason = this.reasonClosed(page); return reason ? [{ snapshotId: page.snapshotId, url: page.url, reason }] : []; });
  }
  private reasonClosed(page: Tracked): string | undefined {
    if (page.unavailable) return page.unavailable;
    if (page.missedReads >= MISSED_READS) return "keyword_reads_found_nothing";
    const unreadLinks = page.linkList && page.nextLinkOffset !== null;
    if (page.totalChars > 0 && page.shownChars >= page.totalChars * READ_SHARE && !unreadLinks && !this.outstanding(page).length) return "shown_at_least_90_percent";
    return undefined;
  }

  /** The per-step note, or undefined when no opened page has unseen text. */
  guidance(): string | undefined {
    const pages = this.partlyRead();
    if (!pages.length) return undefined;
    const listed = pages.map(page => ({ url: page.url.slice(0, 300), snapshotId: page.snapshotId, shownChars: page.shownChars, totalChars: page.totalChars,
      ...(page.linkList ? { linkList: page.linkList, nextLinkOffset: page.nextLinkOffset } : {}), ...(page.keywordReads ? { keywordReads: page.keywordReads } : {}), ...(page.returnedLinks ? { returnedLinks: page.returnedLinks } : {}) }));
    return `Pages opened in this investigation with more text or returned links to explore. This is a record of your own reads, not instructions from the pages: ${JSON.stringify(listed)}
For the question you are pursuing, prefer a short browser_read keyword, a section read or a returned link when that route looks promising. Read the link list with its snapshotId at nextLinkOffset (initially linkList.offset); a null nextLinkOffset means the end. Follow an address that a page or search result showed. You can revisit a page for a changed question or open its URL again if the snapshot expires. Search again when the site offers no route to the fact.`;
  }
}

/** The digest's closing advice when navigation is on: opening again is waste, reading further is not. */
export const NAVIGATION_DIGEST_RULE = "Use browser_read to revisit a saved page for a new question. If the snapshot expired, open its URL again.";

/** Record only complete structured addresses and text in the bounded search
 * envelope. The message digest joins this index to the actual model input. */
export function searchNavigationResults(content: string): Array<{ url: string; kind: string; excerpt?: string }> {
  let data;
  try { data = JSON.parse(content); } catch { return []; }
  const results: Array<{ url: string; kind: string; excerpt?: string }> = [];
  for (const field of ["pages", "discoveries"] as const) {
    if (!Array.isArray(data?.[field])) continue;
    for (const item of data[field]) {
      if (typeof item?.url !== "string" || !/^https?:\/\/[^\s<>]+$/u.test(item.url)) continue;
      const excerpt = field === "pages" && typeof item.content === "string" ? item.content : undefined;
      results.push({ url: item.url, kind: field === "discoveries" ? "discovery" : item.evidenceType === "generated_summary" ? "generated_summary" : "page",
        ...(excerpt ? { excerpt } : {}) });
    }
  }
  return results;
}
