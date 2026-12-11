import { documentWithheld } from "../tools/browser/PageEvidence.js";

/** Check citations against document evidence received during this investigation. */
const LINK_NOTE = " (link not opened in this session)";
const stripPunctuation = (url: string): string => url.replace(/[.,;:!*]+$/, "");

interface Destination { start: number; urlStart: number; urlEnd: number; end: number; url: string; markdown: boolean }

/** Locate the address and its enclosing link separately so notes never enter a
 * destination, its optional title, or an autolink's angle brackets. */
function* destinations(text: string, exact?: (url: string) => boolean): Generator<Destination> {
  const starts = /(?:\[(?:\\.|[^\[\]\\\n])*\]\([ \t]*<?|<)?https?:\/\//gi;
  for (let match; (match = starts.exec(text));) {
    const start = match.index;
    const prefix = match[0].replace(/https?:\/\/$/i, "");
    const markdown = prefix.startsWith("["), angle = prefix.endsWith("<");
    const urlStart = start + prefix.length;
    const delimiter = angle ? /[\r\n<>]/ : markdown ? /[\s<>]/ : /[\s<>\x22\x27\x60\\[\]]/;
    let end = starts.lastIndex, depth = 0;
    while (end < text.length) {
      const c = text[end];
      if (c === "\\" && markdown && /[\\()[\]<>]/.test(text[end + 1] ?? " ")) { end += 2; continue; }
      if (delimiter.test(c)) break;
      if (!angle && c === "(") depth++;
      if (!angle && c === ")" && depth-- === 0) break;
      end++;
    }
    let urlEnd = end;
    if (!markdown && !angle && !exact?.(text.slice(urlStart, end))) urlEnd = urlStart + stripPunctuation(text.slice(urlStart, end)).length;
    if (angle && text[end] === ">") end++;
    if (markdown) {
      const trailer = /^[ \t]*(?:(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\((?:\\.|[^()\\\n])*\))[ \t]*)?\)/.exec(text.slice(end));
      if (trailer) end += trailer[0].length;
    }
    const raw = text.slice(urlStart, urlEnd);
    const url = markdown ? raw.replace(/\\([\\()[\]<>])/g, "$1") : raw;
    const linkEnd = markdown || angle ? end : urlEnd;
    yield { start, end: linkEnd, urlStart, urlEnd, url, markdown };
    starts.lastIndex = Math.max(end, starts.lastIndex);
  }
}

export const linksIn = (text: string): string[] => [...destinations(text)].map(link => link.url);

const httpUrl = (value: unknown): value is string => {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value)) return false;
  try { const u = new URL(value); return !u.username && !u.password; } catch { return false; }
};
const equivalentEscapes = (value: string): string => value.replace(/%[0-9a-f]{2}/gi, escape => {
  const char = String.fromCharCode(parseInt(escape.slice(1), 16));
  return /[A-Za-z0-9\-._~]/.test(char) ? char : escape.toUpperCase();
});

/** A fragment addresses a location within the same document. */
export const linkKey = (value: string): string => {
  if (!httpUrl(value)) return value;
  const url = new URL(value);
  url.hash = "";
  return equivalentEscapes(url.href);
};

type Receipt = { tool: string; args: unknown; status: string; output?: string };
type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};

const usableText = (data: Fields): string | undefined => {
  if (data.urlTruncated || data.matchFound === false || data.blocked === true || data.error ||
      (data.httpStatus !== undefined && (typeof data.httpStatus !== "number" || data.httpStatus < 200 || data.httpStatus >= 300)) ||
      (data.evidenceStatus !== undefined && data.evidenceStatus !== "retrieved") ||
      (data.evidenceType !== undefined && data.evidenceType !== "fetched_excerpt") ||
      typeof data.content !== "string" || documentWithheld(data.url, data.title, data.content)) return;
  const text = data.content.split(/(?:^|\n)Source links \(first \d+, bounded; not additional retrieved evidence\):/)[0]
    .split(/\r?\n/).filter(line => !/^\s*-\s*(?:link(?:\s|:)|\/url:)/i.test(line)).join("\n").trim();
  if (!text) return;
  return text;
};

/** Preserve claim semantics, including operators, negation, units, and case.
 * Only layout whitespace and digit-grouping commas are interchangeable. */
const passageText = (text: string): string => text.normalize("NFC").replace(/\s+/gu, " ").trim()
  .replace(/\b\d{1,3}(?:,\d{3})+(?:\.\d+)?\b/g, value => value.replace(/,/g, ""));
interface ReadPage { url: string; passages: Set<string> }

/** The receipt is also persisted by the controller and replayed on continuation. */
export class CitationProvenance {
  attempted = false;
  readonly pages = new Map<string, ReadPage>();
  readonly mentioned = new Set<string>();
  readonly failed = new Set<string>();
  readonly redirected = new Set<string>();
  readonly aliases = new Map<string, Set<string>>();

  observe({ tool, args, status, output }: Receipt): void {
    if (!["browser_open", "browser_read", "docdex_web_research"].includes(tool) || status === "pending") return;
    this.attempted = true;
    const requested = tool === "browser_open" ? fields(args).url : undefined;
    let data: Fields = {};
    if (status === "success" && output) {
      for (const link of linksIn(output)) this.mentioned.add(linkKey(link));
      try { data = fields(JSON.parse(output)); } catch { /* A malformed receipt cannot establish a document. */ }
    }
    if (tool === "docdex_web_research") {
      for (const collection of [data.pages, data.web_context]) {
        if (Array.isArray(collection)) for (const item of collection) this.recordPage(fields(item));
      }
      return;
    }
    // A missed keyword in a saved snapshot is not an unsuccessful navigation.
    const page = typeof data.httpStatus === "number" || data.evidenceStatus === "retrieved" ? this.recordPage(data) : undefined;
    if (page && httpUrl(requested)) { this.addAlias(requested, page); this.redirected.add(linkKey(requested)); }
    if (!page && httpUrl(requested)) this.failed.add(linkKey(requested));
  }

  observedAlias(key: string): ReadPage | undefined {
    const targets = this.aliases.get(key);
    if (targets?.size !== 1 || this.failed.has(key) && !this.redirected.has(key)) return;
    return this.pages.get([...targets][0]);
  }

  private recordPage(data: Fields): string | undefined {
    const text = usableText(data);
    if (!httpUrl(data.url) || !text) return;
    const key = linkKey(data.url);
    const page = this.pages.get(key) ?? { url: data.url, passages: new Set<string>() };
    page.passages.add(passageText(text));
    this.pages.set(key, page);
    // Only a structured declaration from the retrieved document is an alias.
    if (httpUrl(data.canonicalUrl)) this.addAlias(data.canonicalUrl, key);
    return key;
  }

  private addAlias(url: string, target: string): void {
    const key = linkKey(url);
    if (key === target) return;
    const targets = this.aliases.get(key) ?? new Set<string>();
    targets.add(target);
    this.aliases.set(key, targets);
  }
}

export interface CitationCheckResult { answer: string; unretrieved: string[]; repaired: Array<{ cited: string; opened: string }> }

/** Compare only separator substitutions within a path. Origin, query, case,
 * leading/trailing separators and repeated separators still distinguish addresses. */
const pathShape = (key: string): string => {
  const u = new URL(key);
  return u.origin + u.pathname.replace(/(?<=[\p{L}\p{N}])[-/](?=[\p{L}\p{N}])/gu, " ") + key.slice(u.origin.length + u.pathname.length);
};

/** A separator substitution needs a substantial, directly cited quotation
 * with a specific figure or identifier. Template wording occurs on documents
 * beyond those read during this session. */
const citedPassage = (before: string): string | undefined => {
  const line = before.slice(before.lastIndexOf("\n") + 1).replace(/[\s([*]+$/, "");
  const quote = /["“]([^"“”]{40,1000})["”][\s.,)]*$/.exec(line)?.[1];
  if (!quote) return;
  const terms = quote.match(/[\p{L}\p{N}]+/gu) ?? [];
  const distinctiveTerms = new Set(terms.filter(term => /^\p{L}{4,}$/u.test(term)).map(term => term.toLowerCase()));
  if (terms.length < 12 || distinctiveTerms.size < 5 || !/\b(?:\d{2,}|[A-Z]{1,6}[-:]?\d+)\b/.test(quote)) return;
  return passageText(quote);
};

const containsPassage = (text: string, passage: string): boolean => {
  let at = text.indexOf(passage);
  while (at >= 0) {
    if (!/[\p{L}\p{N}]/u.test(text[at - 1] ?? "") && !/[\p{L}\p{N}]/u.test(text[at + passage.length] ?? "")) return true;
    at = text.indexOf(passage, at + 1);
  }
  return false;
};

export function checkCitations(answer: string, evidence: CitationProvenance, preserveDestinations = false): CitationCheckResult {
  const unretrieved: string[] = [], repaired: CitationCheckResult["repaired"] = [];
  const candidates = new Map<string, Set<string>>();
  for (const key of new Set([...evidence.mentioned, ...evidence.pages.keys(), ...evidence.failed, ...evidence.aliases.keys()])) {
    if (!httpUrl(key)) continue;
    const shape = pathShape(key), keys = candidates.get(shape) ?? new Set<string>();
    keys.add(key); candidates.set(shape, keys);
  }
  let cursor = 0, marked = "";
  for (const link of destinations(answer, url => evidence.pages.has(linkKey(url)))) {
    const before = answer.slice(cursor, link.start), whole = answer.slice(link.start, link.end);
    marked += before; cursor = link.end;
    const url = link.url, key = linkKey(url);
    const warningEnd = cursor + (answer.startsWith(LINK_NOTE, cursor) ? LINK_NOTE.length : 0);
    let target = evidence.observedAlias(key);
    if (evidence.pages.has(key) || target && preserveDestinations) {
      marked += whole; cursor = warningEnd; continue;
    }
    // A real fragment cannot safely be transferred to a retyped address.
    if (!preserveDestinations && !target && !evidence.aliases.has(key) && !url.includes("#") && httpUrl(key) && !evidence.failed.has(key) && !evidence.mentioned.has(key)) {
      const twins = candidates.get(pathShape(key));
      const candidate = twins?.size === 1 ? evidence.pages.get([...twins][0]) : undefined;
      const passage = candidate && citedPassage(before);
      if (passage) {
        const matching = [...evidence.pages.values()].filter(page => [...page.passages].some(text => containsPassage(text, passage)));
        if (matching.length === 1 && matching[0] === candidate) target = candidate;
      }
    }
    if (target) {
      cursor = warningEnd;
      const opened = target.url;
      if (!repaired.some(entry => entry.cited === url && entry.opened === opened)) repaired.push({ cited: url, opened });
      const destination = link.markdown && answer[link.urlStart - 1] !== "<" ? opened.replace(/[\\()]/g, "\\$&") : opened;
      marked += answer.slice(link.start, link.urlStart) + destination + answer.slice(link.urlEnd, link.end);
    } else {
      marked += whole;
      if (!unretrieved.includes(url)) {
        unretrieved.push(url);
        if (!answer.startsWith(LINK_NOTE, link.end)) marked += LINK_NOTE;
      }
    }
  }
  marked += answer.slice(cursor);
  return { answer: marked, unretrieved, repaired };
}

/** Keep structured identifiers and the original spelling of unrelated JSON
 * values, including integers outside the JavaScript safe range. */
export function checkCitationDelivery(answer: string, evidence: CitationProvenance, format: "json" | "text"): CitationCheckResult {
  const fail = (): never => { throw new Error("The research answer contains an unopened URL in a structured identifier. A retrieval qualification cannot be added there without changing the requested data."); };
  let json = format === "json";
  if (!json && /^\s*[[{]/.test(answer)) {
    try { JSON.parse(answer); json = true; } catch { /* Prose and Markdown can begin with a bracket. */ }
  }
  if (!json) {
    if (/^\s*\x60\x60\x60[^\n]*\n[\s\S]*\n\x60\x60\x60\s*$/.test(answer)) {
      const checked = checkCitations(answer, evidence, true);
      if (checked.unretrieved.length) fail();
      return checked;
    }
    return checkCitations(answer, evidence);
  }
  const unretrieved = new Set<string>();
  const repaired: CitationCheckResult["repaired"] = [];
  const marked = answer.replace(/"(?:\\.|[^"\\])*"/g, (raw: string, index: number) => {
    const value: string = JSON.parse(raw);
    const address = value.trim();
    const isKey = /^\s*:/.test(answer.slice(index + raw.length));
    if (/^https?:\/\/\S+$/i.test(address)) {
      const key = linkKey(address);
      if (!evidence.pages.has(key) && !evidence.observedAlias(key)) fail();
      return raw;
    }
    const checked = checkCitations(value, evidence, isKey);
    if (isKey) {
      if (checked.unretrieved.length) fail();
      return raw;
    }
    for (const url of checked.unretrieved) unretrieved.add(url);
    for (const fix of checked.repaired) {
      if (!repaired.some(entry => entry.cited === fix.cited && entry.opened === fix.opened)) repaired.push(fix);
    }
    return checked.answer === value ? raw : JSON.stringify(checked.answer);
  });
  return { answer: marked, unretrieved: [...unretrieved], repaired };
}

/** Legacy exact-key API for callers that already have a set of documents read. */
export const markUnretrievedLinks = (answer: string, retrieved: ReadonlySet<string>): { answer: string; unretrieved: string[] } => {
  const evidence = new CitationProvenance();
  for (const key of retrieved) evidence.pages.set(key, { url: key, passages: new Set() });
  const { answer: marked, unretrieved } = checkCitations(answer, evidence);
  return { answer: marked, unretrieved };
};
