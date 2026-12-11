import { fromMarkdown } from "mdast-util-from-markdown";

/** Ranges refer to the original Markdown, while url is the destination a
 * CommonMark reader resolves (including reference and character escapes). */
export interface CitationLink {
  start: number;
  end: number;
  url: string;
  preserveDestination?: boolean;
  replaceWith: (opened: string) => string | undefined;
}

type Root = ReturnType<typeof fromMarkdown>;
type Node = Root | Root["children"][number];
type LinkNode = Extract<Node, { type: "link" | "linkReference" | "image" | "imageReference" }>;
type Definition = Extract<Node, { type: "definition" }>;

interface BareAddress { start: number; end: number; url: string }

/** Plain URL mentions have no markup delimiter. Keep balanced parentheses and
 * leave sentence punctuation outside the address unless a receipt supplies it. */
function* bareAddresses(text: string, exact?: (url: string) => boolean): Generator<BareAddress> {
  const starts = /https?:\/\//gi;
  for (let match; (match = starts.exec(text));) {
    let end = starts.lastIndex, depth = 0;
    while (end < text.length) {
      const ch = text[end];
      if (/[\s<>\x22\x27\x60\\[\]]/.test(ch)) break;
      if (ch === "(") depth++;
      if (ch === ")" && depth-- === 0) break;
      end++;
    }
    const raw = text.slice(match.index, end);
    const url = exact?.(raw) ? raw : raw.replace(/[.,;:!*]+$/, "");
    yield { start: match.index, end: match.index + url.length, url };
    starts.lastIndex = end;
  }
}

/** Map visible URL characters to their original spelling. CommonMark can
 * decode character references and backslash escapes inside ordinary prose. */
function* proseAddresses(raw: string, visible: string, exact?: (url: string) => boolean): Generator<BareAddress> {
  if (raw === visible) { yield* bareAddresses(visible, exact); return; }
  const addresses = [...bareAddresses(visible, exact)];
  if (!addresses.length) return;
  // Copy non-escape characters, including block prefixes. Addresses cannot
  // cross a line break, so those prefixes cannot be part of an address.
  const offsets = [0];
  let decoded = "";
  for (const match of raw.matchAll(/\\([!-/:-@\[-`{-~])|&(?:#[xX][0-9a-fA-F]{1,6}|#\d{1,7}|[a-zA-Z][a-zA-Z0-9]{1,31});|[\s\S]/g)) {
    let value = match[1] ?? match[0];
    if (value.length > 1 && value.startsWith("&")) {
      const paragraph = fromMarkdown(value).children[0];
      if (paragraph?.type === "paragraph" && paragraph.children[0]?.type === "text") value = paragraph.children[0].value;
    }
    decoded += value;
    for (let i = 0; i < value.length; i++) offsets.push(match.index! + match[0].length);
  }
  let at = 0;
  for (const { url } of addresses) {
    const start = decoded.indexOf(url, at);
    if (start < 0) continue;
    at = start + url.length;
    yield { start: offsets[start], end: offsets[at], url };
  }
}

/** Tool payloads can mention addresses in JSON or code. Discovery does not
 * establish a read, and must not depend on a Markdown rendering of the tool. */
export const mentionedLinksIn = (payload: string): string[] => [...bareAddresses(payload)].map(item => item.url);

const escapedTitle = (title: string): string => title.replace(/[&"\r\n\\]/g, c => "&#" + c.charCodeAt(0) + ";");
const angleAddress = (url: string): string => url.replace(/&/g, "&amp;").replace(/[<>\\]/g, c => encodeURIComponent(c));

/** An explicit link can acquire a different role from neighboring Markdown.
 * Verify the replacement in the original document before reporting a repair. */
function rendersAsLink(markdown: string, start: number, end: number, url: string): boolean {
  let node: Node | undefined = fromMarkdown(markdown);
  while (node) {
    if (node.type === "link" && node.position?.start.offset === start && node.position.end.offset === end) {
      return node.url === url;
    }
    node = "children" in node ? node.children.find(child =>
      child.position!.start.offset! <= start && child.position!.end.offset! >= end) : undefined;
  }
  return false;
}

/** The parser already established the destination and whole link extent.
 * Locate its literal spelling only to keep its existing layout on a repair. */
function replaceLink(source: string, node: LinkNode, title: string | null | undefined, url: string): string | undefined {
  const start = node.position!.start.offset!, end = node.position!.end.offset!;
  const raw = source.slice(start, end);
  if (raw.startsWith("<")) {
    // A URI autolink takes its contents literally. URL serialization can
    // change signed query bytes, even for characters allowed in an autolink.
    if (/[\x00-\x1f\x7f]/.test(url)) return undefined;
    if (!/[ <>]/.test(url)) return "<" + url + ">";
    // Explicit Markdown destinations decode character references after the
    // delimiters are parsed, so spaces and angle brackets round-trip here.
    const destination = url.replace(/[ &<>\\]/g, c => "&#" + c.charCodeAt(0) + ";");
    const replacement = "[source](<" + destination + ">)";
    const proposed = source.slice(0, start) + replacement + source.slice(end);
    return rendersAsLink(proposed, start, start + replacement.length, url) ? replacement : undefined;
  }
  const address = angleAddress(url);

  const labelEnd = "children" in node ? (node.children.at(-1)?.position?.end.offset ?? start + 1) - start : 1;
  const close = raw.indexOf("]", labelEnd);
  const label = close >= 0 ? raw.slice(0, close + 1) : "[source]";
  if (node.type === "link" || node.type === "image") {
    const prefix = /^\]\(\s*(<?)(?=https?:\/\/)/i.exec(raw.slice(close));
    if (prefix) {
      const at = close + prefix[0].length, angle = prefix[1] === "<";
      let until = at, depth = 0;
      while (until < raw.length) {
        const c = raw[until];
        if (c === "\\") { until += 2; continue; }
        if (angle ? c === ">" : /\s/.test(c) || c === ")" && depth === 0) break;
        if (c === "(") depth++;
        if (c === ")") depth--;
        until++;
      }
      const spelling = angle ? address : address.replace(/[()]/g, "\\$&");
      return raw.slice(0, at) + spelling + raw.slice(until);
    }
  }
  // Replacing one reference use cannot alter what any other use means.
  return label + "(<" + address + ">" + (title !== undefined && title !== null ? ' "' + escapedTitle(title) + '"' : "") + ")";
}

/** Collect link nodes and visible prose in source order. Definitions are
 * document-wide; the first actual definition for an identifier wins. Literal
 * code, HTML syntax, and link labels never contribute independent citations. */
export function* citationLinks(source: string, exact?: (url: string) => boolean): Generator<CitationLink> {
  if (!/https?:\/\//i.test(source) && !source.includes("&") && !source.includes("\\")) return;
  const nodes: Node[] = [fromMarkdown(source)];
  const definitions = new Map<string, Definition>();
  const uses: Array<LinkNode | Extract<Node, { type: "text" | "inlineCode" }>> = [];
  while (nodes.length) {
    const node = nodes.pop()!;
    switch (node.type) {
      case "definition":
        if (!definitions.has(node.identifier)) definitions.set(node.identifier, node);
        break;
      case "link": case "linkReference": case "image": case "imageReference": case "text": case "inlineCode":
        uses.push(node);
        break;
      default:
        if ("children" in node) for (let i = node.children.length - 1; i >= 0; i--) nodes.push(node.children[i]);
    }
  }
  for (const node of uses) {
    const start = node.position!.start.offset!, end = node.position!.end.offset!;
    if (node.type === "inlineCode") {
      // A complete address can be displayed verbatim as an identifier. Keep
      // its spelling and put any qualification outside the code delimiters.
      if (/^https?:\/\/[^\s`<>]+$/i.test(node.value) && URL.canParse(node.value)) {
        yield { start, end, url: node.value, preserveDestination: true, replaceWith: () => source.slice(start, end) };
      }
      continue;
    }
    if (node.type === "text") {
      const raw = source.slice(start, end);
      for (const item of proseAddresses(raw, node.value, exact)) {
        yield { start: start + item.start, end: start + item.end, url: item.url, replaceWith: opened => opened };
      }
      continue;
    }
    const target = "url" in node ? node : definitions.get(node.identifier);
    if (!target || !/^https?:\/\//i.test(target.url)) continue;
    yield { start, end, url: target.url, replaceWith: opened => replaceLink(source, node, target.title, opened) };
  }
}

export const linksIn = (source: string): string[] => [...citationLinks(source)].map(link => link.url);
