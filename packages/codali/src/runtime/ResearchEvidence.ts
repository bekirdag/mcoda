import { linkKey } from "./CitationCheck.js";
export interface ResearchPacket { source: string; passage: string; tool: string; query?: string; httpStatus?: number; sectionContext?: string[];
  snapshotId?: string; offset?: number; nextOffset?: number | null; totalChars?: number; }

/** Strip repeated transport metadata, not supporting passages. Missing search
 * matches aren't source evidence and must not evict actual retrieved text. */
export function researchPacket(tool: string, input: unknown, output: string): ResearchPacket | undefined {
  const query = input && typeof input === "object" && "query" in input ? String(input.query).slice(0, 200) : undefined;
  try {
    const data = JSON.parse(output);
    if (data.matchFound === false || data.httpStatus >= 400) return;
    if (typeof data.url === "string" && typeof data.content === "string") {
      if (!data.content.trim()) return;
      const recovery: Pick<ResearchPacket, "snapshotId" | "offset" | "nextOffset" | "totalChars"> = {};
      if (typeof data.snapshotId === "string" && data.snapshotId.length > 0 && data.snapshotId.length <= 128) recovery.snapshotId = data.snapshotId;
      for (const key of ["offset", "nextOffset", "totalChars"] as const) {
        if (Number.isSafeInteger(data[key]) && data[key] >= 0 && data[key] <= 1000000) recovery[key] = data[key];
      }
      if (data.nextOffset === null) recovery.nextOffset = null;
      return { source: data.url.slice(0, 1000), passage: data.content.slice(0, 3000), tool, query, httpStatus: data.httpStatus,
        ...recovery,
        ...(Array.isArray(data.sectionContext) ? { sectionContext: data.sectionContext.filter((item: unknown) => typeof item === "string").slice(-4) } : {}) };
    }
  } catch { /* Docdex may return source-labelled text instead of JSON. */ }
  return output.trim() ? { source: tool, passage: output.slice(0, 4000), tool, query } : undefined;
}

/** Use the citation checker's document identity for passages and coverage. */
const sourceKey = linkKey;
const squash = (text: string): string => text.toLowerCase().replace(/[‘’]/gu, "'").replace(/[“”]/gu, '"').replace(/[‐-―−]/gu, "-").replace(/\s+/gu, " ");

/** Exact quotes and specific figures/identifiers in a draft: the claims an
 * audit must be able to check against the passage they came from. */
export function draftAnchors(draft: string): string[] {
  const text = squash(draft), anchors = new Set<string>();
  for (const match of text.matchAll(/"([^"]{12,200})"/gu)) anchors.add(match[1].trim());
  for (const match of text.matchAll(/(?<![\p{L}\p{N}])(?:\p{L}*\d[\p{L}\p{N}]*(?:[.,/:-]\p{N}+)*)(?![\p{L}\p{N}])/gu)) {
    const token = match[0];
    // Skip bare small numbers and single years: they match almost any page.
    if (token.length < 4 || /^(?:19|20)\d\d$/u.test(token)) continue;
    anchors.add(token);
  }
  return [...anchors].slice(0, 200);
}

/** Bound audit input while retaining source diversity and relevant earlier
 * passages. FIFO eviction made late failed searches erase valid citations.
 * Passages that carry the draft's own quotes and figures come first: in cycle 5
 * the audit saw 9 of 67 passages, missed the one with "Civil penalty: 30,000
 * penalty units", and relabelled that verbatim quote as unverified. */
export function selectResearchEvidence(packets: ResearchPacket[], request: string, draft: string, maxChars = 48000): ResearchPacket[] {
  const words = new Set((request + " " + draft).toLowerCase().match(/[\p{L}\p{N}_]{4,}/gu) ?? []);
  const unique = [...new Map(packets.map(packet => [packet.source + "\n" + packet.passage, packet])).values()];
  const ranked = unique.map((packet, index) => {
    const terms = new Set(packet.passage.toLowerCase().match(/[\p{L}\p{N}_]{4,}/gu) ?? []);
    const overlap = [...terms].filter(term => words.has(term)).length;
    return { packet, index, score: overlap / Math.sqrt(Math.max(1, terms.size)) + (packet.query ? 1 : 0) };
  }).sort((a, b) => b.score - a.score || a.index - b.index);
  // The pages the draft cites come first: for each, its passages that share
  // most with the lines citing it. In cycle 7 the audit was not shown the
  // passage behind a cited claim with no figure in it ("a further three
  // months") and rewrote the claim as unsupported.
  const anchored: typeof ranked = [];
  let anchorChars = 0;
  const citing = new Map<string, Set<string>>();
  for (const line of draft.split(/\n+/u)) {
    for (const url of line.match(/https?:\/\/[^\s<>()\[\]"'`\\]+/gu) ?? []) {
      const key = sourceKey(url.replace(/[.,;:!?*]+$/u, ""));
      const words = citing.get(key) ?? new Set<string>();
      for (const word of line.toLowerCase().match(/[\p{L}\p{N}_]{4,}/gu) ?? []) words.add(word);
      citing.set(key, words);
    }
  }
  if (citing.size) {
    const cited = ranked.map(value => {
      const words = citing.get(sourceKey(value.packet.source));
      if (!words) return undefined;
      const terms = new Set(value.packet.passage.toLowerCase().match(/[\p{L}\p{N}_]{4,}/gu) ?? []);
      return { value, key: sourceKey(value.packet.source), overlap: [...words].filter(word => terms.has(word)).length };
    }).filter(item => item !== undefined).sort((a, b) => b.overlap - a.overlap || a.value.index - b.value.index);
    // Best passage of every cited page first, then further passages of them.
    const firsts = new Set<string>();
    const order = [...cited.filter(item => !firsts.has(item.key) && firsts.add(item.key)), ...cited];
    for (const { value } of order) {
      if (anchored.includes(value)) continue;
      const size = JSON.stringify(value.packet).length + 1;
      if (anchorChars + size > maxChars * 0.35) continue;
      anchorChars += size; anchored.push(value);
    }
  }
  // Greedy cover of the draft's anchors, within part of the budget.
  const anchors = draftAnchors(draft), uncovered = new Set(anchors);
  const passages = new Map(ranked.map(value => [value.index, squash(value.packet.passage)]));
  for (const value of anchored) for (const anchor of [...uncovered]) if (passages.get(value.index)!.includes(anchor)) uncovered.delete(anchor);
  while (uncovered.size) {
    let best: (typeof ranked)[number] | undefined, bestHits = 0;
    for (const value of ranked) {
      if (anchored.includes(value)) continue;
      const passage = passages.get(value.index)!;
      const hits = [...uncovered].filter(anchor => passage.includes(anchor)).length;
      if (hits > bestHits) { best = value; bestHits = hits; }
    }
    if (!best) break;
    const size = JSON.stringify(best.packet).length + 1;
    if (anchorChars + size > maxChars * 0.7) break;
    anchorChars += size; anchored.push(best);
    for (const anchor of [...uncovered]) if (passages.get(best.index)!.includes(anchor)) uncovered.delete(anchor);
  }
  const sources = new Set<string>();
  const leaders = ranked.filter(value => { if (sources.has(value.packet.source)) return false; sources.add(value.packet.source); return true; });
  const selected: ResearchPacket[] = [], included = new Set<number>();
  let chars = 2;
  for (const value of [...anchored, ...leaders, ...ranked]) {
    if (included.has(value.index)) continue;
    const size = JSON.stringify(value.packet).length + 1;
    if (chars + size > maxChars) continue;
    chars += size; included.add(value.index); selected.push(value.packet);
  }
  return selected;
}

/** The pages whose text a packet carries: an opened page is one; a search
 * result packet carries several pages as JSON (possibly cut short), each read
 * as its own source. Links a search only listed (no text) are not pages read. */
export function packetPages(packet: ResearchPacket): Array<{ source: string; passage: string }> {
  return /^https?:/.test(packet.source) ? [{ source: packet.source, passage: packet.passage }]
    : [...packet.passage.matchAll(/"url"\s*:\s*"(https?:[^"\s]{1,1000})"\s*,\s*"content"\s*:\s*"((?:[^"\\]|\\.){0,3000})/gu)]
      .map(match => ({ source: match[1], passage: match[2].replace(/\\[nrt]/gu, " ").replace(/\\(["\\/])/gu, "$1") }));
}

/** Keys of the pages a packet shows the text of (see packetPages). */
export const readPageKeys = (packet: ResearchPacket): string[] => packetPages(packet).filter(page => page.passage.trim()).map(page => sourceKey(page.source));

type CheckpointPage = { source: string; passage: string; sectionContext?: string[]; snapshotId?: string; offset?: number; position?: number };
type CheckpointReceipt = { source: string; position: number };
const normalizedPassage = (value: string): string => value.trim().replace(/\s+/gu, " ");

/** Emergency findings can quote the text of a successful read or fetch. A
 * discovery, generated summary or link appendix cannot supply a finding. */
function emergencyReads(tool: string, output: string): Array<{ page: CheckpointPage; candidate?: CheckpointPage }> {
  if (tool !== "browser_open" && tool !== "browser_read" && tool !== "docdex_web_research") return [];
  let data;
  try { data = JSON.parse(output); } catch { return []; }
  if (!data || typeof data !== "object") return [];
  const pages = tool === "docdex_web_research" && Array.isArray(data.pages)
    ? data.pages.filter((page: { evidenceType?: string } | null) => page?.evidenceType === "fetched_excerpt")
    : (tool === "browser_open" || tool === "browser_read") && data.matchFound !== false && !data.urlTruncated
      && data.evidenceStatus === "retrieved" && Number.isInteger(data.httpStatus) && data.httpStatus >= 200 && data.httpStatus < 300 ? [data] : [];
  return pages.flatMap((page: { url?: unknown; content?: unknown; offset?: number; nextOffset?: number | null; truncated?: boolean; links?: { offset?: number }; httpStatus?: number; sectionContext?: unknown; snapshotId?: unknown }) => {
    if (typeof page.url !== "string" || !/^https?:\/\/[^\s<>]+$/u.test(page.url) || typeof page.content !== "string" || (page.httpStatus ?? 200) >= 400) return [];
    try { new URL(page.url); } catch { return []; }
    const end = typeof page.links?.offset === "number" ? Math.max(0, page.links.offset - (page.offset ?? 0)) : undefined;
    const body = page.content.slice(0, end).split(/(?:^|\n)Source links \(/u)[0];
    // Offset windows may start or end inside a paragraph. A sentence stop
    // alone does not establish the boundary of its governing source unit.
    const raw = body.trim();
    if (!raw) return [];
    const sectionContext = Array.isArray(page.sectionContext) ? page.sectionContext.filter((heading): heading is string => typeof heading === "string" && !!heading.trim()) : [];
    const observed: CheckpointPage = { source: page.url, passage: raw, ...(sectionContext.length ? { sectionContext } : {}),
      ...(typeof page.snapshotId === "string" ? { snapshotId: page.snapshotId } : {}), ...(Number.isSafeInteger(page.offset) ? { offset: page.offset } : {}) };
    let passage = body.slice(0, 3000);
    if ((page.offset ?? 0) > 0) {
      const boundary = /\n[ \t]*\n/u.exec(passage);
      passage = boundary ? passage.slice(boundary.index + boundary[0].length) : "";
    }
    if (body.length > 3000 || (typeof page.nextOffset === "number" || page.truncated === true) && body === page.content) {
      const boundaries = [...passage.matchAll(/\n[ \t]*\n/gu)];
      passage = passage.slice(0, boundaries.at(-1)?.index ?? 0);
    }
    return [{ page: observed, ...(passage.trim() ? { candidate: { ...observed, passage: passage.trim() } } : {}) }];
  });
}

export const checkpointSources = (tool: string, output: string, wholeStatements = true): CheckpointPage[] =>
  emergencyReads(tool, output).flatMap(read => wholeStatements ? read.candidate ? [read.candidate] : [] : [read.page]);

/** The selector can identify relevant sentences, but cannot supply their
 * wording or citation. Deliver only whole, verbatim source statements and
 * use the request itself for open items. */
export function selectCheckpoint(pages: CheckpointPage[], request: string, items: RequestedItem[], output: string): { text: string; receipts: CheckpointReceipt[] } | undefined {
  let data;
  try { data = JSON.parse(output); } catch { return; }
  if (!Array.isArray(data?.findings)) return;
  const receipts: CheckpointReceipt[] = [];
  const lines: string[] = [], coveredItems = new Set<number>(), used = new Set<string>();
  for (const finding of data.findings.slice(0, 8)) {
    if (!Number.isInteger(finding?.page) || typeof finding.quote !== "string") continue;
    const page = pages[finding.page], quote = finding.quote.trim();
    if (!page || used.has(sourceKey(page.source)) || quote.length < 12 || quote.split(/\s+/u).length > 25 || !/[.!]$/u.test(quote)) continue;
    const item = items.find(candidate => candidate.id === finding.item);
    if (items.length ? !item : finding.item !== 0) continue;
    // Quote the whole enclosing source paragraph and its section heading.
    // Physical line wraps and sentence punctuation never delimit scope.
    // Ambiguous repeated matches and over-budget contexts remain unresolved.
    const quoteText = normalizedPassage(quote);
    const sections = (page.sectionContext ?? []).map(normalizedPassage);
    let selected: string | undefined, selectedScope = "";
    const blocks = page.passage.split(/\n[ \t]*\n/u).map(normalizedPassage);
    const heading = (text: string) => /^(?:#{1,6}\s+(.+)|- heading "([^"]+)"(?: \[level=\d+\])?)$/u.exec(text);
    for (const [index, block] of blocks.entries()) {
      const title = heading(block);
      if (title) { sections.push(title[1] ?? title[2]); continue; }
      if (!/[.!?]$/u.test(block) || (block !== quoteText && !block.split(/(?<=[.!?])\s+/u).includes(quoteText))) continue;
      if (selected) { selected = undefined; break; }
      // A separate introductory paragraph or following qualification can
      // govern the quoted paragraph too. Preserve adjacent prose verbatim.
      const adjacent = (text: string | undefined) => text && !heading(text) ? text : "";
      selected = [adjacent(blocks[index - 1]), block, adjacent(blocks[index + 1])].filter(Boolean).join(" ");
      selectedScope = [...new Set(sections)].join(" / ");
    }
    if (!selected || normalizedPassage(selectedScope + " " + selected).split(" ").length > 25) continue;
    lines.push(`${item ? item.text + " " : ""}${selectedScope ? `In the source context “${selectedScope}”: ` : ""}“${selected}” (${page.source})`);
    if (page.position !== undefined) receipts.push({ source: page.source, position: page.position });
    used.add(sourceKey(page.source));
    if (item) coveredItems.add(item.id);
  }
  if (!lines.length) return;
  const gaps = new Set(items.filter(item => !coveredItems.has(item.id)).map(item => item.text));
  if (Array.isArray(data.unresolved)) for (const phrase of data.unresolved.slice(0, 8)) {
    if (typeof phrase === "string" && phrase.trim().length >= 4 && phrase.length <= 240 && request.includes(phrase)) gaps.add(phrase.trim());
  }
  return { receipts, text: [...lines, gaps.size ? `Unresolved when research stopped:\n${[...gaps].map(gap => "- " + gap).join("\n")}` :
    "Research stopped before I could verify the rest of the request. Only the findings above were established."].join("\n\n") };
}

export const checkpointAnswer = (pages: CheckpointPage[], request: string, items: RequestedItem[], output: string): string | undefined =>
  selectCheckpoint(pages, request, items, output)?.text;

/** Keep emergency evidence in receipt order, including later versions of one
 * URL. Each selected finding records the position of the read it relies on. */
export class ResearchFallbackEvidence {
  private sequence = 0;
  private selectedReceipts: CheckpointReceipt[] = [];
  private reads: Array<{ sequence: number; packet: ResearchPacket; candidate?: CheckpointPage }> = [];

  observe(tool: string, output: string): CheckpointPage[] {
    const candidates: CheckpointPage[] = [];
    for (const read of emergencyReads(tool, output)) {
      const position = ++this.sequence, candidate = read.candidate && { ...read.candidate, position };
      this.reads.push({ sequence: position, packet: { tool, ...read.page }, candidate });
      if (candidate) candidates.push(candidate);
    }
    return candidates;
  }

  get position(): number { return this.sequence; }
  packets(): ResearchPacket[] { return this.reads.map(read => read.packet); }
  candidates(after = 0): CheckpointPage[] { return this.reads.flatMap(read => read.sequence > after && read.candidate ? [read.candidate] : []); }

  report(request: string, reason: string): string | undefined {
    const packets = this.packets(), ranked = evidenceReport(packets, request, reason);
    if (ranked || !packets.length) return ranked;
    const recent = [...new Map(packets.map(packet => [sourceKey(packet.source), packet])).values()].slice(-12);
    return [`I could not finish writing the answer: ${reason}. These short source excerpts were retrieved. The requested findings remain unresolved.`,
      ...recent.map(packet => `“${packet.passage.split(/\s+/u).slice(0, 25).join(" ")}” (${packet.source})`)].join("\n\n");
  }

  markCheckpoint(receipts: unknown = []): void {
    this.selectedReceipts = Array.isArray(receipts) ? receipts.filter((r): r is CheckpointReceipt =>
      Number.isSafeInteger(r?.position) && this.reads.some(read => read.sequence === r.position && read.packet.source === r.source)) : [];
  }

  /** All distinct material read since the specified boundary, in receipt
   * order. A new window of the same URL does not erase an earlier window. */
  private after(boundaries: Map<string, number>, fallback: number): ResearchPacket[] {
    const suffix: ResearchPacket[] = [];
    const previous = new Map<string, ResearchPacket>();
    for (const read of this.reads) {
      const packet = read.packet, doc = sourceKey(packet.source);
      const last = previous.get(doc);
      const duplicate = last && last.passage === packet.passage && last.snapshotId === packet.snapshotId
        && (last.offset ?? 0) === (packet.offset ?? 0) && JSON.stringify(last.sectionContext) === JSON.stringify(packet.sectionContext);
      previous.set(doc, packet);
      if (read.sequence > (boundaries.get(doc) ?? fallback) && !duplicate) suffix.push(packet);
    }
    return suffix;
  }

  /** Select whole returned blocks across all later windows. A source with
   * more material than the quotation budget keeps an explicit coverage gap. */
  private laterReport(packets: ResearchPacket[], topic: string): string[] {
    const groups = new Map<string, ResearchPacket[]>(), terms = new Set(termsOf(topic));
    for (const packet of packets) {
      const key = sourceKey(packet.source), group = groups.get(key) ?? [];
      group.push(packet); groups.set(key, group);
    }
    return [...groups.values()].map(group => {
      const units = group.flatMap((packet, position) => packet.passage.split(/\n[ \t]*\n/u).map(block => {
        const text = [...(packet.sectionContext ?? []), normalizedPassage(block)].filter(Boolean).join(" — ");
        return { text, position, score: termsOf(text).filter(term => terms.has(term)).length };
      }).filter(unit => unit.text));
      const quotes: string[] = [], unique = new Set(units.map(unit => unit.text));
      let room = 25;
      for (const unit of units.sort((a,b) => b.score-a.score || b.position-a.position)) {
        const length = unit.text.split(/\s+/u).length;
        if (length > room || quotes.includes(unit.text)) continue;
        quotes.push(unit.text); room -= length;
      }
      const gap = unique.size > quotes.length ? " Some later material could not be quoted in full." : "";
      return `${quotes.map(quote => `“${quote}”`).join(" ")}${gap} (${group[0].source})`.trim();
    });
  }

  delivery(checkpoint: string, request: string): string {
    const [findings, gaps] = checkpoint.split(/\n\n(?=Unresolved when research stopped:|Research stopped before)/u);
    const lines = findings.split("\n\n"), boundaries = new Map<string, number>();
    for (const line of lines) {
      const url = /\((https?:\/\/.+)\)$/u.exec(line)?.[1];
      if (!url) continue;
      const key = sourceKey(url);
      const selected = this.selectedReceipts.find(receipt => sourceKey(receipt.source) === key);
      // For saved text from an older build use the earliest matching receipt.
      // An unknown position leaves the source open to every observed reading.
      const quote = [...line.matchAll(/“([^”]+)”/gu)].at(-1)?.[1];
      const old = quote && this.reads.find(read => sourceKey(read.packet.source) === key &&
        normalizedPassage(read.packet.passage).includes(normalizedPassage(quote)));
      boundaries.set(key, selected?.position ?? (old ? old.sequence : 0));
    }
    const later = this.after(boundaries, boundaries.size ? Math.min(...boundaries.values()) : 0);
    if (!later.length) return checkpoint;
    const reread = new Set(later.map(packet => sourceKey(packet.source)));
    const earlier = lines.filter(line => {
      const source = /\((https?:\/\/.+)\)$/u.exec(line)?.[1];
      return source && !reread.has(sourceKey(source));
    });
    return ["The following source statements are provisional. Later reads may qualify the earlier findings. I could not establish which statements still apply before research stopped.",
      ...(earlier.length ? ["Earlier sources reported", ...earlier] : []), "Later sources reported", ...this.laterReport(later, request + " " + findings),
      gaps?.startsWith("Unresolved when research stopped:") ? gaps : "Other requested details remain unresolved."].join("\n\n");
  }

  draftDelivery(draft: string, position: number, request: string): { reply: string; later: number } {
    const later = this.after(new Map(), position);
    if (!later.length) return { reply: draft, later: 0 };
    return { reply: ["The earlier draft below is provisional. Later source readings may change its findings.",
      draft.trimEnd(), "Later sources reported", ...this.laterReport(later, request + " " + draft),
      "I could not reconcile these readings before research stopped."].join("\n\n"), later: later.length };
  }
}

/** What an investigation found, as a report, for when its answer could not be
 * written: the model service was down or the final request would have run past
 * the time limit. In cycle 6 a 41-minute investigation delivered nothing
 * because that request hit three gateway timeouts in its last three minutes.
 * Built without a model, so it is ready at once. It says plainly that it is
 * evidence and not an answer, and quotes at most 25 words from any one source:
 * the sentence that shares most with the request, figures and dates first. */
export function evidenceReport(packets: ResearchPacket[], request: string, reason: string, maxSources = 30): string | undefined {
  const ranked = sourceExcerpts(packets, request, maxSources);
  if (!ranked.length) return undefined;
  return [`I could not finish writing the answer: ${reason}. What follows is the evidence gathered, not an answer: the pages that were read, each with the one short excerpt closest to the question. Nothing here has been checked against the question as a whole, and points it does not cover remain unanswered.`,
    "", ...ranked.map(([source, { excerpt }], index) => `${index + 1}. ${source}\n   "${excerpt}"`)].join("\n");
}

/** What was read after a held draft was written, for delivering with that
 * draft when the final answer that would have used it is not written. In
 * cycle 8 two research turns kept reading for minutes after their draft, the
 * final request then hung, and the draft went out without any of it. */
export function postDraftFindings(packets: ResearchPacket[], request: string, maxSources = 15): string | undefined {
  const ranked = sourceExcerpts(packets, request, maxSources);
  if (!ranked.length) return undefined;
  return ["---", "Found after the answer above was written. The final answer that would have worked these in could not be written in time, so the pages read since are listed here, each with the short excerpt closest to the question. They have not been checked against the answer above; where one bears on a point there, it is the later evidence.",
    "", ...ranked.map(([source, { excerpt }], index) => `${index + 1}. ${source}\n   "${excerpt}"`)].join("\n");
}

/** Per page read, the one sentence (at most 25 words) that shares most with
 * the request, figures and dates first; best pages first. */
function sourceExcerpts(packets: ResearchPacket[], request: string, maxSources: number): Array<[string, { excerpt: string; score: number }]> {
  // A search result packet carries several pages as JSON (possibly cut short); read each as its own source.
  const pages = packets.flatMap(packet => /^https?:/.test(packet.source) ? [{ source: packet.source, passage: packet.passage }]
    : [...packet.passage.matchAll(/"url"\s*:\s*"(https?:[^"\s]{1,1000})"\s*,\s*"content"\s*:\s*"((?:[^"\\]|\\.){0,3000})/gu)]
      .map(match => ({ source: match[1], passage: match[2].replace(/\\[nrt]/gu, " ").replace(/\\(["\\/])/gu, "$1") })))
    .filter(page => page.passage.trim().length >= 40);
  if (!pages.length) return [];
  const terms = new Set(request.toLowerCase().match(/[\p{L}\p{N}_]{4,}/gu) ?? []);
  const best = new Map<string, { excerpt: string; score: number }>();
  for (const packet of pages) {
    for (const sentence of packet.passage.replace(/\s+/gu, " ").split(/(?<=[.!?])\s+|\s+[-•|]\s+/u)) {
      const words = sentence.trim().split(" ").filter(Boolean);
      if (words.length < 5) continue;
      const overlap = new Set(words.map(word => word.toLowerCase().replace(/[^\p{L}\p{N}_]/gu, "")).filter(word => terms.has(word))).size;
      const score = overlap * 2 + Math.min(4, words.filter(word => /\d/.test(word)).length);
      const current = best.get(packet.source);
      if (!current || score > current.score) best.set(packet.source, { score, excerpt: words.slice(0, 25).join(" ") + (words.length > 25 ? " …" : "") });
    }
  }
  return [...best.entries()].sort((a, b) => b[1].score - a[1].score).slice(0, maxSources);
}

/** Text compared without JSON escapes, case, spacing or punctuation, so a page
 * read in a tool result is found again whatever envelope it is in. */
const flatText = (text: string): string => text.replace(/\\+(?:[nrtbf]|u[0-9a-fA-F]{4})/gu, " ").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** The retrieved passages whose text is no longer in the conversation (cut
 * from a tool result, or carried over from an interrupted turn). Repeating the
 * passages that are still there in every request went with 3-6 times more
 * model output per research step in cycle 8, for no new information. */
export function evidenceOutsideTranscript(packets: ResearchPacket[], transcript: string[]): ResearchPacket[] {
  const seen = transcript.map(flatText).join("|");
  return packets.filter(packet => {
    const text = flatText(packet.passage);
    if (text.length < 80) return !seen.includes(text);
    // A stretch from the body, not the start: the start of a result is often
    // its envelope (url, title), which tool results reformat.
    const start = Math.floor(text.length * 0.25);
    return !seen.includes(text.slice(start, start + 80));
  });
}

const QUERY_STOPWORDS = new Set(["the", "a", "an", "of", "and", "or", "in", "on", "for", "to", "with", "by", "at", "from", "is", "are", "was", "site", "www", "com", "org", "http", "https"]);
/** Words a reworded search adds without asking anything new. */
const SEARCH_FILLER = new Set(["announced", "announcement", "announces", "press", "release", "releases", "news", "official", "officially", "latest",
  "update", "updates", "page", "website", "web", "pdf", "statement", "online", "info", "information", "details"]);
const queryTerms = (query: string): Set<string> => new Set((query.replace(/\b(?:site|inurl|intitle|intext|filetype):\S+/giu, " ").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
  .filter(term => !QUERY_STOPWORDS.has(term) && !SEARCH_FILLER.has(term))
  .map(queryStem));
/** One word form for inflections ("approval"/"approved", "dates"/"date",
 * "signatories"/"signatory"): one common suffix is removed when at least four
 * letters remain. Numbers stay whole. */
const QUERY_SUFFIXES = ["ations", "ation", "ments", "ment", "ings", "ing", "ies", "ied", "als", "al", "ed", "es", "s", "y", "e"];
const queryStem = (term: string): string => {
  if (/\d/u.test(term) || term.endsWith("ss")) return term;
  const suffix = QUERY_SUFFIXES.find(ending => term.endsWith(ending) && term.length - ending.length >= 4);
  return suffix ? term.slice(0, -suffix.length) : term;
};

/** Whether two web searches ask for the same thing in other words: the same
 * content words (at least three) once filler ("announced", "press release"),
 * quotes, site: operators and plurals are set aside. "<body> dredging permit
 * approval" and "\"dredging permit\" approval <body> site:<body>" are one
 * search; a query that differs in any content word ("... signatories" and
 * "... timeline" under one topic, another body, another year) is another
 * question and is run. */
export function sameSearch(a: string, b: string): boolean {
  const left = queryTerms(a), right = queryTerms(b);
  if (left.size < 3 || left.size !== right.size) return false;
  return [...left].every(term => right.has(term));
}

const OPEN_POINT = /\b(?:unverified|not (?:been )?(?:independently )?verified|unconfirmed|(?:could not|couldn't|can ?not|cannot|was unable to|were unable to|unable to|failed to|did not manage to) (?:be )?(?:independently )?(?:verif(?:y|ied)|confirm(?:ed)?|find|found|locate[d]?|access(?:ed)?|retrieved?|determined?|establish(?:ed)?|open(?:ed)?)|no (?:primary|official|direct|reliable|authoritative) (?:source|page|document|record|figure|confirmation)s? (?:was|were|has been|have been|could be) (?:found|located|retrieved|identified)|(?:was|were) not found (?:during|in) (?:this|the|my) (?:research|search|investigation|review)|remains? (?:unclear|unconfirmed|to be (?:confirmed|verified|determined))|to be (?:confirmed|determined|verified)|tbd|not (?:yet )?(?:been )?(?:retrieved|opened)|not yet (?:been )?(?:found|located|established|confirmed|identified|read|checked)|not (?:been )?established (?:from|in|by|on) (?:\S+ ){0,4}?(?:sources?|pages?|documents?|records?|evidence|search(?:es)?|research)|i (?:have|had|haven['’]t|hadn['’]t)(?: not)? (?:yet )?(?:found|retrieved|opened|located|confirmed|verified|established|read|been able)|no (?:\S+ ){0,3}?(?:sources?|pages?|documents?|records?) (?:(?:was|were|has been|have been) )?(?:retrieved|opened|read)(?: yet)?|(?:pending|awaiting) (?:verification|confirmation|retrieval)|(?:still|yet) to be (?:found|retrieved|opened|located|established|checked))\b/iu;

/** A whole table cell that says the row's fact was not settled by the research. */
const GAP_CELL = /^(?:(?:still |yet )?not (?:yet )?(?:been )?(?:established|found|located|confirmed|verified|determined|identified|retrieved|opened|read)(?: (?:yet|in (?:this|the) (?:research|search)|(?:from|in|on|by|via) [^|]{1,60}))?|unverified|unconfirmed|(?:still )?(?:pending|missing)(?: (?:verification|confirmation|source|data))?|no (?:primary |official )?(?:source|data|figure|record)s? (?:found|retrieved|yet)|to be (?:confirmed|determined|verified)|tbd|\?+)[.!]?$/iu;

/** The row of a markdown table one of whose cells is a gap marker, as "cell — cell". */
function tableGapRow(block: string): string | undefined {
  const row = block.trim();
  if (!row.startsWith("|") || /^\|[\s:|-]+\|?$/u.test(row)) return undefined;
  const cells = row.replace(/^\||\|$/gu, "").split("|").map(cell => cell.replace(/\*\*|__|`/gu, "").replace(/\s+/gu, " ").trim());
  if (cells.length < 2 || !cells.slice(1).some(cell => GAP_CELL.test(cell))) return undefined;
  return cells.filter(cell => cell && !/^[-–—/]+$/u.test(cell)).join(" — ").slice(0, 240);
}

/** The points a research draft itself leaves open: the sentences or list items
 * in which it says something was not found, not verified or only alleged.
 * A draft that says so with time left has not finished its research; in cycle
 * 6 one called a core fact "alleged" and stopped with a quarter of its time
 * unused. Decided from the draft's own words, not from the question. */
export function openResearchPoints(draft: string, limit = 8): string[] {
  const points: string[] = [], seen = new Set<string>();
  for (const block of draft.split(/\n+/u)) {
    const line = block.replace(/^[\s>#*|-]+|[\s*|]+$/gu, "").replace(/\*\*/gu, "");
    // A table of findings marks its gaps with a bare status cell ("Not
    // established") rather than a sentence. In cycle 7 a draft with half its
    // rows in that state was read as having no open points.
    const gapRow = tableGapRow(block);
    if (gapRow) {
      const key = gapRow.toLowerCase().slice(0, 80);
      if (!seen.has(key)) { seen.add(key); points.push(gapRow); }
      if (points.length >= limit) return points;
      continue;
    }
    // "Label: Not yet established from the agency's pages." A list item or
    // bold label whose whole value is a gap marker (cycle 8 drafts wrote their
    // gaps this way, in bullets and bold prose rather than tables).
    const labelled = /^(.{3,160}?)(?::|\s[—–-]\s)\s*(.+)$/u.exec(line);
    // Either side may carry the marker: "Board chair: pending" or "MISSING: the chair's name".
    if (labelled && [labelled[2], labelled[1]].some(side => GAP_CELL.test(side.replace(/\*\*|__|`/gu, "").trim()))) {
      const point = line.replace(/\s+/gu, " ").trim().slice(0, 240), key = point.toLowerCase().slice(0, 80);
      if (!seen.has(key)) { seen.add(key); points.push(point); }
      if (points.length >= limit) return points;
      continue;
    }
    if (line.length < 12 || !OPEN_POINT.test(line)) continue;
    // Only the sentences that carry the admission, not the settled ones beside them.
    for (const sentence of line.split(/(?<=[.!?])\s+(?=[\p{Lu}\d"“(])/u).filter(part => OPEN_POINT.test(part))) {
      const point = sentence.replace(/\s+/gu, " ").trim().slice(0, 240), key = point.toLowerCase().slice(0, 80);
      if (seen.has(key)) continue;
      seen.add(key); points.push(point);
      if (points.length >= limit) return points;
    }
  }
  return points;
}

// Requested items. The open-points detector above reads only the draft's own
// wording, so a draft that never admits a gap, or admits it in words the
// patterns do not know, looked complete: in cycle 8 the coverage push fired in
// 0 of 18 research turns while drafts left up to half the requested items
// unanswered. What the request asks for is decided here from the request, and
// each item is then checked against the answer and the pages actually read.

/** One thing a request asks for, as written, with the words that identify it. */
export interface RequestedItem { id: number; text: string; terms: string[]; timed: boolean }
/** A search or page open made for the request (successful or not). */
export interface ResearchAttempt { query?: string; url?: string }
/** Where an item stands. Without an answer: researched or not. With one:
 * answered (rests on a page read in this session), unsupported (stated, but
 * neither a page read nor its figures/dates back it), admitted (the answer
 * says it is open) or absent (the answer does not address it). */
export type ItemState = "answered" | "unsupported" | "admitted" | "absent" | "researched" | "unresearched";
export interface ItemEntry { item: RequestedItem; state: ItemState; attempts: string[] }

const STOP_WORDS = new Set(("a an the and or of to in on at by for from with without into about as is are was were be been being has have had do does did it its "
  + "this that these those their there which what when where who whom whose why how whether if than then so such any each every all some most more less much many per "
  + "via vs versus also not no nor only own same other others both either can could should would may might must shall will give state list provide report identify "
  + "include including find name named explain describe summarise summarize note show tell please research answer question questions point points item items following "
  + "below above one two three four five six seven eight nine ten i we you me my our your use using based eg ie etc").split(" "));
/** Words that only shape the answer (format, length, citing), never a requested fact. */
const FORMAT_WORDS = new Set(("cite citation citations cited source sources link links url urls table tables format formatted word words length concise brief short "
  + "markdown bullet bullets heading headings english reference references primary official keep under over maximum minimum response sentence sentences "
  + "paragraph paragraphs reply output style tone clear plain language "
  // The answer's language, tone and length are instructions too ("Answer in German, under 300 words").
  + "write written respond responding characters exceed exceeding fewer limit spelling translate translated translation "
  + "formal informal friendly neutral professional casual polite simple technical audience layperson "
  + "german french spanish italian portuguese dutch turkish polish russian ukrainian japanese chinese mandarin korean arabic hindi "
  + "swedish danish norwegian finnish greek czech hungarian romanian hebrew indonesian vietnamese thai deutsch").split(" "));
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const TIMED = /\b(?:when|dates?|dated|days?|deadline|schedul\w*|next|latest|most recent|current(?:ly)?|still|status|whether|in force|effective|took effect|take effect|adopt\w*|approv\w*|merged?|ratif\w*|entered into|enter into|publish\w*|since|expir\w*|revoked?|withdrawn|signed|meeting|session)\b/iu;
const URLS = /https?:\/\/[^\s<>()[\]"'`\\]+/gu;
const stem = (word: string): string => {
  const plain = word.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/gu, "").replace(/['’]s$/u, "");
  if (/\d/u.test(plain)) return plain;
  const single = plain.length > 3 && plain.endsWith("s") && !plain.endsWith("ss") ? plain.slice(0, -1) : plain;
  return single.length > 5 ? single.slice(0, 5) : single;
};
const FORMAT_STEMS = new Set([...FORMAT_WORDS].map(stem));
/** The identifying words of a text: stems of content words, and identifiers
 * with digits whole and in parts ("S-101" gives s-101, s and 101). */
const termsOf = (text: string): string[] => {
  const terms = new Set<string>();
  for (const match of text.replace(URLS, " ").matchAll(/[\p{L}\p{N}]+(?:[.\-/][\p{L}\p{N}]+)*/gu)) {
    const token = match[0].toLowerCase();
    if (/\d/u.test(token)) terms.add(token);
    for (const part of token.split(/[.\-/]/u)) {
      if (part.length < 2 || STOP_WORDS.has(part)) continue;
      terms.add(stem(part));
    }
  }
  return [...terms];
};
const formatOnly = (terms: string[]): boolean => {
  const words = terms.filter(term => !/\d/u.test(term));
  return words.length > 0 && words.every(term => FORMAT_STEMS.has(term));
};
const LIST_ITEM = /^(\s*)(?:\(?(?:\d{1,2}|[a-z]|[ivx]{1,4})[.)]|[-*•–])\s+(.+)$/iu;
const INLINE_MARKER = /(?:^|\s)\((?:\d{1,2}|[a-z]|[ivx]{1,4})\)\s+/giu;
const SERIES_START = /^(?:the|its|their|his|her|which|whether|when|who|how|what|where|any|a|an)\b/iu;

/** Split one stretch of request text into the items it enumerates: inline
 * "(a) … (b) …" markers, a semicolon series, or a comma series of noun phrases. */
const splitEnumeration = (text: string): string[] => {
  const markers = [...text.matchAll(INLINE_MARKER)];
  if (markers.length >= 2) {
    return markers.map((match, index) => text.slice(match.index! + match[0].length, markers[index + 1]?.index ?? text.length)
      .replace(/[\s,;]*(?:\b(?:and|or))?[\s,;.]*$/iu, "").trim()).filter(Boolean);
  }
  const semi = text.split(/\s*;\s*/u).map(part => part.replace(/^(?:and|or)\s+/iu, "").trim()).filter(Boolean);
  if (semi.length >= 2 && semi.every(part => termsOf(part).length >= 2)) return semi;
  // "Give the closing date, the adopting body, the effective date and whether …"
  // The series starts after the request verb ("For the X project, give …").
  const verb = /(?:^|[\s,:])(?:please\s+)?(?:give|state|list|provide|report|identify|find|name|include|tell me|say)\s+/iu.exec(text);
  const body = verb ? text.slice(verb.index + verb[0].length) : text;
  const series = body.split(/\s*,\s*(?:and\s+|or\s+)?|\s+and\s+(?=(?:the|its|their|whether|which|when|who|how|what)\b)/iu).map(part => part.trim()).filter(Boolean);
  if (series.length >= 3 && series.filter(part => SERIES_START.test(part)).length >= series.length - 1 && series.every(part => termsOf(part).length >= 1)) return series;
  return [text.trim()];
};

/** The items a request asks for, decided from its structure: list items
 * (with their sub-items), inline enumerations, semicolon and comma series,
 * and questions. Instructions about the answer's form are not items. Fewer
 * than two items means the request is a single question: nothing is tracked. */
export function requestedItems(request: string, limit = 40): RequestedItem[] {
  const texts: Array<{ text: string; source: string; context: string }> = [];
  const lines = request.split(/\r?\n/u);
  const listed: Array<{ indent: number; text: string; header: boolean }> = [];
  for (const line of lines) {
    const match = LIST_ITEM.exec(line);
    if (match) { listed.push({ indent: match[1].replace(/\t/gu, "    ").length, text: match[2].trim(), header: false }); continue; }
    // An indented line without a marker continues the item above it.
    if (listed.length && /^\s{2,}\S/u.test(line)) listed.at(-1)!.text += ` ${line.trim()}`;
  }
  if (listed.length >= 2) {
    for (let index = 0; index < listed.length; index++) {
      const entry = listed[index], next = listed[index + 1];
      // "3. Approvals by each regulator:" over deeper items is their heading, not an item.
      if (next && next.indent > entry.indent && /:\s*$/u.test(entry.text)) { entry.header = true; continue; }
      const parent = listed.slice(0, index).reverse().find(item => item.header && item.indent < entry.indent);
      const context = parent ? parent.text.replace(/:\s*$/u, "") : "";
      for (const part of splitEnumeration(entry.text)) texts.push({ text: context ? `${context}: ${part}` : part, source: part, context });
    }
    // Questions asked in the prose around the list are items too.
    const prose = lines.filter(line => !LIST_ITEM.test(line)).join(" ");
    for (const question of prose.match(/[^.?!]*\?/gu) ?? []) texts.push({ text: question.trim(), source: question, context: "" });
  } else {
    for (const sentence of request.replace(/\s+/gu, " ").split(/(?<=[.?!])\s+(?=[\p{Lu}\d("])/u)) {
      const parts = splitEnumeration(sentence.replace(/\.$/u, ""));
      if (parts.length >= 2) for (const part of parts) texts.push({ text: part, source: part, context: sentence });
      else if (/\?\s*$/u.test(sentence)) texts.push({ text: sentence.trim(), source: sentence, context: "" });
    }
  }
  const items: RequestedItem[] = [], seen = new Set<string>();
  for (const { text, source, context } of texts) {
    const terms = termsOf(source);
    if (!terms.length || formatOnly(terms)) continue;
    const key = [...terms].sort().join(" ");
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ id: items.length + 1, text: text.replace(/\s+/gu, " ").replace(/[\s.;,:]+$/u, "").trim().slice(0, 160), terms, timed: TIMED.test(source) || TIMED.test(context) && !SERIES_START.test(source) });
    if (items.length >= limit) break;
  }
  return items.length >= 2 ? items : [];
}

/** Term weights over a set of items: a word every item shares (the topic) identifies none of them. */
const termWeights = (items: RequestedItem[]): Map<string, number> => {
  const df = new Map<string, number>();
  for (const item of items) for (const term of new Set(item.terms)) df.set(term, (df.get(term) ?? 0) + 1);
  return new Map([...df].map(([term, count]) => [term, Math.log(1 + items.length / count)]));
};
const coverageScore = (item: RequestedItem, terms: ReadonlySet<string>, weights: Map<string, number>): number => {
  let total = 0, hit = 0;
  for (const term of item.terms) { const weight = weights.get(term) ?? 1; total += weight; if (terms.has(term)) hit += weight; }
  return total ? hit / total : 0;
};

/** Calendar dates in a text as y-m-d, and y-m for every date and month-only
 * mention. A numeric d/m/y date gives both readings. */
const datesIn = (text: string): Set<string> => {
  const found = new Set<string>(), pad = (value: number) => String(value).padStart(2, "0");
  const month = (name: string) => MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
  const add = (y: number, m: number, d?: number) => {
    if (m < 1 || m > 12 || d !== undefined && (d < 1 || d > 31)) return;
    found.add(`${y}-${pad(m)}`);
    if (d !== undefined) found.add(`${y}-${pad(m)}-${pad(d)}`);
  };
  const name = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?";
  for (const m of text.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${name}\\s+(\\d{4})\\b`, "giu"))) add(+m[3], month(m[2]), +m[1]);
  for (const m of text.matchAll(new RegExp(`\\b${name}\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, "giu"))) add(+m[3], month(m[1]), +m[2]);
  for (const m of text.matchAll(new RegExp(`\\b${name}\\s+(\\d{4})\\b`, "giu"))) add(+m[2], month(m[1]));
  for (const m of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/gu)) add(+m[1], +m[2], +m[3]);
  for (const m of text.matchAll(/\b(\d{1,2})[./](\d{1,2})[./](\d{4})\b/gu)) { add(+m[3], +m[2], +m[1]); add(+m[3], +m[1], +m[2]); }
  return found;
};
/** The checkable facts of an answer line: its dates (a full date where it
 * gives one) and its specific figures or identifiers, leaving out bare years
 * and anything the request itself says. */
const factsOf = (line: string, requestTokens: ReadonlySet<string>): { dates: string[]; figures: string[] } => {
  const text = line.replace(URLS, " "), all = [...datesIn(text)];
  const dates = all.filter(date => date.length === 10 || !all.some(other => other.length === 10 && other.startsWith(date)));
  const figures = [...new Set((text.match(/(?<![\p{L}\p{N}])\p{L}*\d[\p{L}\p{N}]*(?:[.,:/-]\p{N}+)*(?![\p{L}\p{N}])/gu) ?? []).map(token => token.toLowerCase()))]
    .filter(token => token.length >= 2 && !/^(?:19|20)\d\d$/u.test(token) && !requestTokens.has(token));
  // Names stated as the answer (two or more capitalised words after the line's
  // label), unless the request already names them.
  const body = text.replace(/^[\s>#*|-]*(?:\*\*)?[^:]{1,80}:(?:\*\*)?\s/u, " ");
  for (const match of body.matchAll(/(?<![\p{L}\p{N}])\p{Lu}[\p{L}\p{N}&'’.-]*(?:\s+(?:of |de |du |für |der |the |and |& )?\p{Lu}[\p{L}\p{N}&'’.-]*)+/gu)) {
    const name = squash(match[0]).replace(/[.]+$/u, "");
    if (!requestTokens.has(name) && !name.split(" ").every(word => requestTokens.has(word))) figures.push(name);
  }
  return { dates, figures };
};

interface AnswerBlock { line: string; terms: Set<string> }
/** Lines of an answer, each read with the heading or label it sits under. */
const answerBlocks = (answer: string): AnswerBlock[] => {
  const blocks: AnswerBlock[] = [];
  let context = "";
  for (const raw of answer.split(/\n+/u)) {
    const line = raw.trim();
    if (!line || /^\|[\s:|-]+\|?$/u.test(line)) continue;
    const plain = line.replace(/\*\*|__/gu, "");
    if (/^#{1,6}\s/u.test(line) || /^\*\*[^*]{2,160}\*\*:?$/u.test(line) || plain.length <= 120 && /:\s*$/u.test(plain)) context = plain.replace(/^#+\s*/u, "");
    blocks.push({ line, terms: new Set(termsOf(`${context} ${plain}`)) });
  }
  return blocks;
};
/** A line in which the answer says its point is open. */
const gapLine = (line: string): boolean => {
  const plain = line.replace(/^[\s>#*|-]+|[\s*|]+$/gu, "").replace(/\*\*/gu, "");
  if (tableGapRow(line) || GAP_CELL.test(plain) || OPEN_POINT.test(plain)) return true;
  const labelled = /^(.{3,160}?)(?::|\s[—–-]\s)\s*(.+)$/u.exec(plain);
  return !!labelled && [labelled[2], labelled[1]].some(side => GAP_CELL.test(side.replace(/`/gu, "").trim()));
};
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** Common English function words: their share of a text tells an English
 * text from one in another language without a language model. */
const ENGLISH_FUNCTION = new Set(("the of and to in is that for it with as was on are by this be from or at which an have not has were but its their "
  + "will would been they than these those also into after before about there what when where who how").split(" "));
const englishShare = (text: string): number => {
  const words = text.replace(URLS, " ").toLowerCase().match(/\p{L}+/gu) ?? [];
  return words.length ? words.filter(word => ENGLISH_FUNCTION.has(word)).length / words.length : 0;
};
/** Whether an answer's wording is too far from the request's for line-by-line
 * item matching: a different language (the request reads as English, the
 * answer does not), or a substantial answer that shares under a sixth of the
 * items' words. */
const wordingDiverges = (answer: string, request: string, items: RequestedItem[], blocks: AnswerBlock[]): boolean => {
  const requestShare = englishShare(request), answerShare = englishShare(answer);
  if (requestShare >= 0.12 && answerShare < requestShare * 0.4) return true;
  const union = new Set(items.flatMap(item => item.terms)), said = new Set(blocks.flatMap(block => [...block.terms]));
  const words = answer.replace(URLS, " ").split(/\s+/u).filter(Boolean).length;
  return words >= 40 && union.size > 0 && [...union].filter(term => said.has(term)).length / union.size < 0.15;
};

/** Each requested item's state. Without an answer: whether anything was
 * searched or opened for it. With one: whether the answer addresses it, and
 * whether what it says rests on a page read in this session (a page it cites,
 * or a page that shows its dates or figures). A status or date that only a
 * search listing or memory supports is "unsupported". */
export function researchLedger(items: RequestedItem[], options: { answer?: string; packets: ResearchPacket[]; attempts?: ResearchAttempt[]; readKeys?: ReadonlySet<string>; request?: string }): ItemEntry[] {
  if (!items.length) return [];
  const weights = termWeights(items);
  const attempts = (options.attempts ?? []).map(attempt => ({
    label: attempt.query ? `"${attempt.query.slice(0, 80)}"` : (attempt.url ?? "").slice(0, 160),
    terms: new Set(termsOf(attempt.query ?? (attempt.url ?? "").replace(/^https?:\/\//u, "").replace(/[/._?=&#+%-]+/gu, " "))),
  })).filter(attempt => attempt.label);
  const pages = options.packets.flatMap(packetPages).filter(page => page.passage.trim());
  const readKeys = new Set([...(options.readKeys ?? []), ...pages.map(page => sourceKey(page.source))]);
  const pageText = squash(pages.map(page => page.passage).join("\n"));
  const pageDates = datesIn(pages.map(page => page.passage).join("\n"));
  // What the request itself says is not evidence of an answer: its figures, identifiers and words.
  const requestText = squash(options.request ?? items.map(item => item.text).join(" "));
  const requestTokens = new Set([...requestText.match(/\p{L}*\d[\p{L}\p{N}]*(?:[.,:/-]\p{N}+)*/gu) ?? [], ...requestText.match(/[\p{L}\p{N}]+/gu) ?? []]);
  const blocks = options.answer === undefined ? [] : answerBlocks(options.answer);
  // An answer written in another language than the request (as asked, or not),
  // or one that shares almost none of the request's words, cannot be matched
  // to the items line by line: silence in the request's words is not evidence
  // that an item is missing, so it is not called absent from wording alone.
  const unreadable = options.answer !== undefined && wordingDiverges(options.answer, options.request ?? items.map(item => item.text).join("\n"), items, blocks);
  const researchedAny = attempts.length > 0 || pages.length > 0;
  return items.map((item): ItemEntry => {
    const tried = [...new Set(attempts.filter(attempt => coverageScore(item, attempt.terms, weights) >= 0.5).map(attempt => attempt.label))].slice(0, 4);
    if (options.answer === undefined) return { item, state: tried.length ? "researched" : "unresearched", attempts: tried };
    const matched = blocks.filter(block => coverageScore(item, block.terms, weights) >= 0.5);
    if (!matched.length && unreadable) return { item, state: tried.length || researchedAny ? "researched" : "unresearched", attempts: tried };
    if (!matched.length) return { item, state: "absent", attempts: tried };
    if (matched.some(block => gapLine(block.line))) return { item, state: "admitted", attempts: tried };
    const citesRead = matched.some(block => (block.line.match(URLS) ?? []).some(url => readKeys.has(sourceKey(url.replace(/[.,;:!?*]+$/u, "")))));
    const backed = citesRead || matched.some(block => {
      const facts = factsOf(block.line, requestTokens);
      return facts.dates.some(date => pageDates.has(date))
        || facts.figures.some(figure => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(figure)}(?![\\p{L}\\p{N}])`, "u").test(pageText));
    });
    return { item, state: backed ? "answered" : "unsupported", attempts: tried };
  });
}

/** Links an answer cites that this session saw only listed (in search results
 * or among a page's links) and never opened: what it says from them rests on a title. */
export function unreadCitations(answer: string, seenLinks: ReadonlySet<string>, readKeys: ReadonlySet<string>): string[] {
  const unread: string[] = [];
  for (const raw of answer.match(URLS) ?? []) {
    const url = raw.replace(/[.,;:!?*]+$/u, ""), key = sourceKey(url);
    if (seenLinks.has(key) && !readKeys.has(key) && !unread.includes(url)) unread.push(url);
  }
  return unread.slice(0, 12);
}

const isOpen = (entry: ItemEntry): boolean => entry.state !== "answered" && entry.state !== "researched";
export const openItems = (entries: ItemEntry[]): ItemEntry[] => entries.filter(isOpen);

/** The model-facing state of the requested items, those nothing was done for
 * first, or undefined when nothing is open. */
export function ledgerGuidance(entries: ItemEntry[], unread: string[] = [], maxChars = 2400): string | undefined {
  const open = entries.filter(isOpen);
  if (!open.length && !unread.length) return undefined;
  const line = (entry: ItemEntry) => `- ${entry.item.text}${entry.attempts.length ? ` (tried: ${entry.attempts.join("; ")})` : ""}`;
  const groups: Array<[string, ItemEntry[]]> = [
    ["Requested items nothing has been searched or opened for yet:", open.filter(entry => (entry.state === "unresearched" || entry.state === "absent") && !entry.attempts.length)],
    ["Requested items the answer does not address yet:", open.filter(entry => entry.state === "absent" && entry.attempts.length > 0)],
    ["Requested items the answer leaves open:", open.filter(entry => entry.state === "admitted")],
    ["Requested items stated without a page read in this session that shows them (a status or date needs the issuing body's own page):", open.filter(entry => entry.state === "unsupported")],
  ];
  const parts: string[] = [];
  for (const [title, group] of groups) if (group.length) parts.push(`${title}\n${group.map(line).join("\n")}`);
  if (unread.length) parts.push(`Cited but never opened (only listed in results or links); open each before stating what it says:\n${unread.map(url => `- ${url}`).join("\n")}`);
  let text = `${entries.length} items requested, ${entries.length - open.length} settled.\n${parts.join("\n")}`;
  if (text.length > maxChars) text = `${text.slice(0, maxChars - 2).replace(/\n[^\n]*$/u, "")}\n…`;
  return text;
}
