/** Check citations against document evidence received during this investigation. */
const LINK_NOTE = " (link not opened in this session)";
const LINK = /(\[[^\]\n]*\]\()?(https?:\/\/[^\s<>()\[\]"'`\\]+)(\))?/g;
const stripPunctuation = (url: string): string => url.replace(/[.,;:!*]+$/, "");
export const linksIn = (text: string): string[] => (text.match(/https?:\/\/[^\s<>()\[\]"'`\\]+/g) ?? []).map(stripPunctuation);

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

const blockedTitle = /^(?:(?:403\s*[-:]?\s*)?(?:access denied|forbidden)|just a moment|checking your browser|verify (?:that )?you are human|security (?:check|checkpoint)|request blocked|captcha|log[ -]?in|sign in(?: to continue)?)\s*[.!…]*(?:\s*[|–—-].*)?$/i;
const usableText = (data: Fields): string | undefined => {
  if (data.urlTruncated || data.matchFound === false || data.blocked === true || data.error ||
      (data.httpStatus !== undefined && (typeof data.httpStatus !== "number" || data.httpStatus < 200 || data.httpStatus >= 300)) ||
      (data.evidenceStatus !== undefined && data.evidenceStatus !== "retrieved") ||
      (data.evidenceType !== undefined && data.evidenceType !== "fetched_excerpt") ||
      typeof data.content !== "string" || blockedTitle.test(String(data.title ?? "").trim())) return;
  const text = data.content.split(/(?:^|\n)Source links \(first \d+, bounded; not additional retrieved evidence\):/)[0]
    .split(/\r?\n/).filter(line => !/^\s*-\s*(?:link(?:\s|:)|\/url:)/i.test(line)).join("\n").trim();
  const opening = text.split(/\r?\n/)[0].trim();
  if (!text || blockedTitle.test(opening) || /^(?:access denied[.!:]?\s+you (?:do not|don't) have permission|please verify (?:that )?you are human|checking your browser before accessing|enable javascript and cookies to continue)\b/i.test(opening)) return;
  return text;
};

const words = (text: string): string[] => (text.toLowerCase().replace(/−/g, "-").match(/[+\-]?(?:\d+(?:[.,]\d+)*)(?:[%‰])?|[\p{L}\p{N}]+|[£$€¥]/gu) ?? [])
  .map(word => word.replace(/,(?=\d{3}(?:\D|$))/g, ""));
const wordString = (tokens: string[]): string => " " + tokens.join(" ") + " ";
interface ReadPage { url: string; passages: Set<string> }

/** The receipt is also persisted by the controller and replayed on continuation. */
export class CitationProvenance {
  readonly pages = new Map<string, ReadPage>();
  readonly mentioned = new Set<string>();
  readonly failed = new Set<string>();
  readonly redirected = new Set<string>();
  readonly aliases = new Map<string, Set<string>>();

  observe({ tool, args, status, output }: Receipt): void {
    if (!["browser_open", "browser_read", "docdex_web_research"].includes(tool) || status === "pending") return;
    const requested = tool === "browser_open" ? fields(args).url : undefined;
    let data: Fields = {};
    if (status === "success" && output) {
      for (const link of linksIn(output)) this.mentioned.add(linkKey(link));
      try { data = fields(JSON.parse(output)); } catch { /* A malformed receipt cannot establish a document. */ }
    }
    if (tool === "docdex_web_research") {
      if (Array.isArray(data.pages)) for (const item of data.pages) this.recordPage(fields(item));
      return;
    }
    // A missed keyword in a saved snapshot is not an unsuccessful navigation.
    const page = typeof data.httpStatus === "number" || data.evidenceStatus === "retrieved" ? this.recordPage(data) : undefined;
    if (page && httpUrl(requested)) { this.addAlias(requested, page); this.redirected.add(linkKey(requested)); }
    if (!page && httpUrl(requested)) this.failed.add(linkKey(requested));
  }

  private recordPage(data: Fields): string | undefined {
    const text = usableText(data);
    if (!httpUrl(data.url) || !text) return;
    const key = linkKey(data.url);
    const page = this.pages.get(key) ?? { url: data.url, passages: new Set<string>() };
    page.passages.add(wordString(words(text)));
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

const distinctive = (terms: string[]): boolean => terms.length >= 6 &&
  new Set(terms.filter(term => /^\p{L}{4,}$/u.test(term))).size >= 3;

/** Use the immediately preceding clause or an adjacent quotation. Dates,
 * a few shared words, and support attached to a previous citation don't identify a page. */
const citedPassage = (before: string): string | undefined => {
  const line = before.slice(before.lastIndexOf("\n") + 1).replace(/[\s([*]+$/, "");
  const quoted = /["“]([^"“”]{20,1000})["”][\s.,)]*$/.exec(line);
  const clause = quoted ? quoted[1] : line.split(/[;|]|[.!?]\s+|,\s+(?:and|but|whereas|while)\s+/i).at(-1)!;
  const terms = words(clause.replace(/^\s*(?:[-*>]|\d+[.)])\s+/, ""));
  return distinctive(terms) ? wordString(terms) : undefined;
};

export function checkCitations(answer: string, evidence: CitationProvenance): CitationCheckResult {
  const unretrieved: string[] = [], repaired: CitationCheckResult["repaired"] = [];
  const candidates = new Map<string, Set<string>>();
  for (const key of new Set([...evidence.mentioned, ...evidence.pages.keys(), ...evidence.failed, ...evidence.aliases.keys()])) {
    if (!httpUrl(key)) continue;
    const shape = pathShape(key), keys = candidates.get(shape) ?? new Set<string>();
    keys.add(key); candidates.set(shape, keys);
  }
  let previousEnd = 0;
  const marked = answer.replace(LINK, (whole: string, open: string | undefined, raw: string, close: string | undefined, index: number) => {
    const before = answer.slice(previousEnd, index); previousEnd = index + whole.length;
    const url = open && close || evidence.pages.has(linkKey(raw)) ? raw : stripPunctuation(raw);
    const key = linkKey(url);
    if (evidence.pages.has(key)) return whole;
    const alias = evidence.aliases.get(key);
    let target = alias?.size === 1 && (!evidence.failed.has(key) || evidence.redirected.has(key)) ? evidence.pages.get([...alias][0]) : undefined;
    // A real fragment cannot safely be transferred to a retyped address.
    if (!target && !alias && !url.includes("#") && httpUrl(key) && !evidence.failed.has(key) && !evidence.mentioned.has(key)) {
      const twins = candidates.get(pathShape(key));
      const candidate = twins?.size === 1 ? evidence.pages.get([...twins][0]) : undefined;
      const passage = candidate && citedPassage(before);
      if (passage) {
        const matching = [...evidence.pages.values()].filter(page => [...page.passages].some(text => text.includes(passage)));
        if (matching.length === 1 && matching[0] === candidate) target = candidate;
      }
    }
    if (target) {
      const opened = target.url;
      if (!repaired.some(entry => entry.cited === url && entry.opened === opened)) repaired.push({ cited: url, opened });
      return (open ?? "") + opened + raw.slice(url.length) + (close ?? "");
    }
    if (unretrieved.includes(url)) return whole;
    unretrieved.push(url);
    return open && close ? whole + LINK_NOTE : (open ?? "") + url + LINK_NOTE + raw.slice(url.length) + (close ?? "");
  });
  return { answer: marked, unretrieved, repaired };
}

/** Legacy exact-key API for callers that already have a set of documents read. */
export const markUnretrievedLinks = (answer: string, retrieved: ReadonlySet<string>): { answer: string; unretrieved: string[] } => {
  const evidence = new CitationProvenance();
  for (const key of retrieved) evidence.pages.set(key, { url: key, passages: new Set() });
  const { answer: marked, unretrieved } = checkCitations(answer, evidence);
  return { answer: marked, unretrieved };
};
