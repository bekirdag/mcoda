/** Checks the links a research answer cites against what the session retrieved. */

const LINK_NOTE = " (link not opened in this session)";
const UNRESERVED = /[A-Za-z0-9\-._~]/;

/** One key per document address: scheme, "www.", a trailing slash, the fragment
 * and the spelling of percent-escapes do not make two addresses differ. */
export const linkKey = (value: string): string => {
  try {
    const url = new URL(value);
    const path = url.pathname.replace(/%[0-9a-f]{2}/gi, escape => {
      const char = String.fromCharCode(parseInt(escape.slice(1), 16));
      return UNRESERVED.test(char) ? char : escape.toUpperCase();
    });
    return `${url.host.toLowerCase().replace(/^www\./, "")}${path.replace(/\/+$/, "")}${url.search}`;
  } catch { return value.trim().toLowerCase(); }
};
export const linksIn = (text: string): string[] => (text.match(/https?:\/\/[^\s<>()\[\]"'`\\]+/g) ?? []).map(url => url.replace(/[.,;:!?*]+$/, ""));

/** A page whose text this session received, at the address it was received from. */
export interface ReadPage { url: string; text: string }

const LINK = /(\[[^\]\n]*\]\()?(https?:\/\/[^\s<>()\[\]"'`\\]+)(\))?/g;
const hostOf = (key: string): string => key.split(/[/?]/, 1)[0];
/** The words and numbers of an address, without its separators: an address
 * retyped with "-" for "/" keeps them, a different document does not. */
const shape = (key: string): string => {
  const cut = key.indexOf("?"), path = cut < 0 ? key : key.slice(0, cut);
  return `${path.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).join(" ")}${cut < 0 ? "" : key.slice(cut)}`;
};
const squash = (text: string): string => text.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[‐-―−]/g, "-").replace(/\s+/g, " ");
const MONTH = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const ANCHORS = [
  new RegExp(`\\b\\d{1,2}(?:\\s*-\\s*\\d{1,2})?\\s+${MONTH}\\s+\\d{4}\\b`, "g"),
  new RegExp(`\\b${MONTH}\\s+\\d{1,2}(?:\\s*-\\s*\\d{1,2})?,?\\s+\\d{4}\\b`, "g"),
  /\b\d{4}-\d{2}-\d{2}\b/g,
  /\b\d{1,3}(?:,\d{3})+(?:\.\d+)?\b/g,
  /\b\d{5,}\b/g,
  /"[^"\n]{20,200}"/g,
];
/** Dated, counted or quoted content of a passage: what a page must also say
 * before the passage can be taken as written from it. */
const anchorsIn = (passage: string): string[] => {
  const text = squash(passage.replace(LINK, " "));
  return [...new Set(ANCHORS.flatMap(pattern => text.match(pattern) ?? []).map(anchor => anchor.replace(/^"|"$/g, "").trim()))];
};

export interface CitationCheckInput {
  /** Keys of every address that appeared in a tool call or its result. */
  retrieved: ReadonlySet<string>;
  /** Pages whose text was received. Without them no citation is repaired. */
  pages?: readonly ReadPage[];
  /** Keys of addresses that were requested and not delivered (an error status). */
  failed?: ReadonlySet<string>;
}
export interface CitationCheckResult { answer: string; unretrieved: string[]; repaired: Array<{ cited: string; opened: string }> }

/** Labels each cited link that appears in nothing the session retrieved: it was
 * written from memory, and reviewers found most such links dead.
 *
 * One kind of such link is put right instead. The model sometimes retypes the
 * address of a page it did read with other separators (cycle 10: a date path
 * "2025/06/12-13" cited as "2025-06-12-13"), and the label then told the reader
 * a page that was read had not been. The cited address is replaced by the
 * page's own when all of these hold, and is labelled as before when any fails:
 * - exactly one retrieved address on that host has the same words and numbers
 *   in the same order, and the same query;
 * - the session received that page's text;
 * - the cited address was not itself requested and refused;
 * - a date, figure or quotation on the citing line is in that page's text.
 * Likeness of the two addresses alone is never enough: two documents can differ
 * by a separator. */
export function checkCitations(answer: string, input: CitationCheckInput): CitationCheckResult {
  const pages = new Map<string, ReadPage>();
  for (const page of input.pages ?? []) {
    if (!page.text.trim()) continue;
    const key = linkKey(page.url), known = pages.get(key);
    pages.set(key, known ? { url: known.url, text: `${known.text}\n${page.text}` } : { url: page.url, text: page.text });
  }
  const sameShape = new Map<string, string[]>();
  if (pages.size) for (const key of input.retrieved) {
    const id = `${hostOf(key)}|${shape(key)}`, keys = sameShape.get(id);
    if (keys) { if (!keys.includes(key)) keys.push(key); } else sameShape.set(id, [key]);
  }
  const lineAt = (index: number): string => answer.slice(answer.lastIndexOf("\n", index - 1) + 1, (answer.indexOf("\n", index) + 1 || answer.length + 1) - 1);
  const openedFor = (url: string, index: number): string | undefined => {
    const key = linkKey(url);
    if (input.failed?.has(key)) return undefined;
    const twins = sameShape.get(`${hostOf(key)}|${shape(key)}`) ?? [];
    const page = twins.length === 1 ? pages.get(twins[0]) : undefined;
    if (!page) return undefined;
    const text = squash(page.text), plain = text.replace(/,(?=\d{3})/g, "");
    return anchorsIn(lineAt(index)).some(anchor => text.includes(anchor) || plain.includes(anchor.replace(/,(?=\d{3})/g, ""))) ? page.url : undefined;
  };
  const unretrieved: string[] = [], repaired: Array<{ cited: string; opened: string }> = [];
  const marked = answer.replace(LINK, (whole: string, open: string | undefined, raw: string, close: string | undefined, index: number) => {
    const url = raw.replace(/[.,;:!?*]+$/, ""), trailing = raw.slice(url.length);
    if (input.retrieved.has(linkKey(url))) return whole;
    const opened = openedFor(url, index + (open?.length ?? 0));
    if (opened) {
      if (!repaired.some(entry => entry.cited === url)) repaired.push({ cited: url, opened });
      return `${open ?? ""}${opened}${trailing}${close ?? ""}`;
    }
    if (unretrieved.includes(url)) return whole;
    unretrieved.push(url);
    return open && close ? `${whole}${LINK_NOTE}` : `${open ?? ""}${url}${LINK_NOTE}${trailing}${close ?? ""}`;
  });
  return { answer: marked, unretrieved, repaired };
}

/** A link that appears in nothing this investigation retrieved was written from
 * memory. Reviewers found most such links dead, so each is labelled once. */
export const markUnretrievedLinks = (answer: string, retrieved: ReadonlySet<string>): { answer: string; unretrieved: string[] } => {
  const { answer: marked, unretrieved } = checkCitations(answer, { retrieved });
  return { answer: marked, unretrieved };
};

/** Whether a tool result reports that the requested address was not delivered. */
export const refusedOpen = (output: string): boolean => {
  try { const status = (JSON.parse(output) as { httpStatus?: unknown }).httpStatus; return typeof status === "number" && status >= 400; }
  catch { return false; }
};
