/** Source ranges of rendered citation uses. A reference can have many uses
 * with different evidence, so editing one use must not change its definition. */
export interface CitationLink {
  start: number;
  end: number;
  url: string;
  replaceWith: (opened: string) => string;
}

interface Address { start: number; end: number; after: number; url: string; angle: boolean }
interface Definition { end: number; label: string; address: Address; title: string }

const labelKey = (label: string): string => label.trim().replace(/\s+/gu, " ").toUpperCase().toLowerCase();

/** Pair brackets once. Labels may nest and may cross a single line ending. */
const closingBrackets = (text: string): Map<number, number> => {
  const pairs = new Map<number, number>(), stack: number[] = [];
  const special = /\\[^\n]|\n[ \t]*\r?\n|[[\]]/g;
  for (const token of text.matchAll(special)) {
    const at = token.index!;
    if (token[0] === "[") stack.push(at);
    else if (token[0] === "]" && stack.length) pairs.set(stack.pop()!, at);
    else if (token[0][0] === "\n") stack.length = 0;
  }
  return pairs;
};

const whitespace = (text: string, at: number): number => {
  const gap = /[ \t]*(?:\r?\n[ \t]*)?/y;
  gap.lastIndex = at;
  return at + gap.exec(text)![0].length;
};

/** Read a balanced destination independently of its label and optional title. */
function addressAt(text: string, at: number, markdown: boolean, exact?: (url: string) => boolean): Address | undefined {
  const angle = text[at] === "<", start = at + Number(angle);
  const scheme = /https?:\/\//iy;
  scheme.lastIndex = start;
  if (!scheme.exec(text)) return;
  const delimiter = angle ? /[\r\n<>]/ : markdown ? /[\s<>]/ : /[\s<>\x22\x27\x60\\[\]]/;
  let end = scheme.lastIndex, depth = 0;
  while (end < text.length) {
    const c = text[end];
    if (markdown && c === "\\" && /[!-/:-@[-\x60{-~]/.test(text[end + 1] ?? " ")) { end += 2; continue; }
    if (delimiter.test(c)) break;
    if (!angle && c === "(") depth++;
    if (!angle && c === ")" && depth-- === 0) break;
    end++;
  }
  if (angle && text[end] !== ">") return;
  let raw = text.slice(start, end);
  if (!markdown && !angle && !exact?.(raw)) raw = raw.replace(/[.,;:!*]+$/, "");
  end = start + raw.length;
  return { start, end, after: end + Number(angle), url: markdown ? raw.replace(/\\([!-/:-@[-\x60{-~])/g, "$1") : raw, angle };
}

function titleAt(text: string, after: number): { raw: string; end: number } {
  const start = whitespace(text, after);
  const title = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^()\\])*\)/y;
  title.lastIndex = start;
  const match = start > after && title.exec(text);
  return match && !/\n[ \t]*\r?\n/.test(match[0]) ? { raw: match[0], end: title.lastIndex } : { raw: "", end: after };
}

function definitions(text: string, brackets: Map<number, number>): { byLabel: Map<string, Definition>; at: Map<number, Definition> } {
  const byLabel = new Map<string, Definition>(), at = new Map<number, Definition>();
  let fence = "";
  // A definition can precede or follow its uses, and fenced examples cannot define labels.
  const starts = /^ {0,3}(\x60{3,}|~{3,}|\[)/gm;
  for (let match; (match = starts.exec(text));) {
    const token = match[1], start = starts.lastIndex - token.length;
    if (token !== "[") {
      if (!fence) fence = token;
      else if (token.startsWith(fence) && /^[ \t]*\r?(?:\n|$)/.test(text.slice(starts.lastIndex))) fence = "";
      continue;
    }
    if (fence) continue;
    const close = brackets.get(start);
    if (close === undefined || text[close + 1] !== ":" || close - start > 1000) continue;
    const address = addressAt(text, whitespace(text, close + 2), true);
    if (!address) continue;
    const title = titleAt(text, address.after);
    if (!/^[ \t]*\r?(?:\n|$)/.test(text.slice(title.end))) continue;
    const label = labelKey(text.slice(start + 1, close));
    if (!label) continue;
    const definition = { label, address, title: title.raw, end: title.end };
    at.set(start, definition);
    if (!byLabel.has(label)) byLabel.set(label, definition);
    starts.lastIndex = title.end;
  }
  return { byLabel, at };
}

const angleAddress = (url: string): string => url.replace(/[<>]/g, char => encodeURIComponent(char));

export function* citationLinks(text: string, exact?: (url: string) => boolean): Generator<CitationLink> {
  const brackets = closingBrackets(text), refs = definitions(text, brackets);
  const starts = /\[|<?https?:\/\//gi;
  for (let match; (match = starts.exec(text));) {
    const start = match.index;
    const definition = refs.at.get(start);
    if (definition) { starts.lastIndex = definition.end; continue; }
    let address: Address | undefined, end: number, markdown = false;
    if (match[0] === "[") {
      const close = brackets.get(start);
      if (close === undefined) continue;
      if (text[close + 1] === "(") {
        address = addressAt(text, whitespace(text, close + 2), true);
        if (!address) continue;
        const after = whitespace(text, titleAt(text, address.after).end);
        if (text[after] !== ")") continue;
        markdown = true; end = after + 1;
      } else {
        const explicit = text[close + 1] === "[" ? brackets.get(close + 1) : undefined;
        const explicitLabel = explicit === undefined ? "" : text.slice(close + 2, explicit);
        const ref = refs.byLabel.get(labelKey(explicitLabel || text.slice(start + 1, close)));
        if (!ref) continue;
        end = (explicit ?? close) + 1;
        const visibleLabel = text.slice(start, close + 1);
        yield { start, end, url: ref.address.url, replaceWith: url => visibleLabel + "(<" + angleAddress(url) + ">" + (ref.title ? " " + ref.title : "") + ")" };
        starts.lastIndex = end;
        continue;
      }
    } else {
      address = addressAt(text, start, false, exact);
      if (!address) continue;
      end = address.after;
    }
    const prefix = text.slice(start, address.start), suffix = text.slice(address.end, end), angle = address.angle;
    yield { start, end, url: address.url, replaceWith: url => prefix +
      (angle ? angleAddress(url) : markdown ? url.replace(/[\\()]/g, "\\$&") : url) + suffix };
    starts.lastIndex = end;
  }
}

export const linksIn = (text: string): string[] => [...citationLinks(text)].map(link => link.url);
