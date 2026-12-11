import test from "node:test";
import assert from "node:assert/strict";
import { fromMarkdown } from "mdast-util-from-markdown";
import { CitationProvenance, checkCitationDelivery, checkCitations, linkKey } from "../CitationCheck.js";

const minutes = "https://harbour.example/work/board-minutes";
const retyped = "https://harbour.example/work/board/minutes";
const other = "https://harbour.example/work/permit";
const quote = "On 18 March the harbour crews moved the floating pier into the sheltered inlet";
const NOTE = " (link not opened in this session)";
const opened = (url: string, content = quote, extra: Record<string, unknown> = {}, requested = url) => ({
  tool: "browser_open", args: { url: requested }, status: "success",
  output: JSON.stringify({ url, content, httpStatus: 200, evidenceStatus: "retrieved", ...extra }),
});
const search = (pages: unknown[], discoveries: unknown[] = []) => ({
  tool: "docdex_web_research", args: {}, status: "success", output: JSON.stringify({ pages, discoveries }),
});
const session = (...receipts: Parameters<CitationProvenance["observe"]>[0][]): CitationProvenance => {
  const state = new CitationProvenance(); for (const receipt of receipts) state.observe(receipt);
  return state;
};

test("document keys retain the origin, case-sensitive path, reserved escapes, query and trailing slash", () => {
  const url = "https://harbour.example/work/annual-review";
  for (const same of ["https://Harbour.example:443/work/annual%2dreview", url + "#results"]) assert.equal(linkKey(same), linkKey(url));
  for (const different of ["http://harbour.example/work/annual-review", "https://www.harbour.example/work/annual-review", url + "/", url + "?", url + "?q=1", url.replace("annual", "Annual")]) assert.notEqual(linkKey(different), linkKey(url));
  assert.equal(linkKey(url + "%2f"), linkKey(url + "%2F"));
  assert.notEqual(linkKey(url + "%2f"), linkKey(url + "/"));
  assert.equal(linkKey(url + "?q=%7e"), linkKey(url + "?q=~"));
  const punctuation = url + "!";
  assert.deepEqual(checkCitations("[source](" + punctuation + ")", session(opened(url))).unretrieved, [punctuation]);
  assert.equal(checkCitations(punctuation, session(opened(punctuation))).answer, punctuation);
});

test("only usable, actually delivered documents qualify; discovery, error and text mentioning a URL do not", () => {
  const listed = search([{ url: other, content: "Another source mentions " + minutes, evidenceType: "fetched_excerpt" }], [{ url: minutes, visited: true }]);
  const refused = opened(minutes, "Permission denied", { httpStatus: 403 });
  for (const evidence of [
    session(listed), session(listed, refused), session(opened(minutes, "")), session(opened(minutes, '- link "A listed document"\n  - /url: ' + other)),
    session(opened(minutes, "Retry later", { evidenceStatus: "blocked" })),
    session(opened(minutes, "A challenge", { title: "Just a moment..." })),
    session(opened(minutes, "Verify you are human")), session(opened(minutes, "Access denied. You do not have permission to access this resource.")), session(opened(minutes, quote, { httpStatus: null })),
    session(search([{ url: minutes, content: quote, evidenceType: "generated_summary" }])),
    session({ ...opened(minutes), status: "failed" }), session(opened(minutes, quote, { urlTruncated: true })),
  ]) assert.deepEqual(checkCitations(minutes, evidence), { answer: minutes + NOTE, repaired: [], unretrieved: [minutes] });
  for (const receipt of [opened(minutes), search([{ url: minutes, content: quote, evidenceType: "fetched_excerpt" }])]) {
    for (const state of [session(refused, receipt), session(receipt, refused)]) {
      assert.deepEqual(checkCitations(minutes, state), { answer: minutes, repaired: [], unretrieved: [] });
    }
  }
});

test("successful redirects and declared canonical URLs resolve to the received document", () => {
  const alias = "http://www.harbour.example/work/board-minutes/";
  for (const receipt of [opened(minutes, quote, {}, alias), opened(minutes, quote, { canonicalUrl: alias })]) {
    const state = session(receipt);
    assert.deepEqual(checkCitations(alias, state), { answer: minutes, repaired: [{ cited: alias, opened: minutes }], unretrieved: [] });
  }
  const disagree = session(opened(minutes, quote, { canonicalUrl: alias }), opened(other, quote, { canonicalUrl: alias }));
  assert.equal(checkCitations(alias, disagree).answer, alias + NOTE);
  for (const state of [session(opened(minutes, alias)), session(opened(minutes, quote, { canonicalUrl: alias, httpStatus: 403 }))]) {
    assert.equal(checkCitations(alias, state).answer, alias + NOTE);
  }
  const failed = { ...opened(alias), status: "failed" };
  assert.equal(checkCitations(alias, session(failed, opened(minutes, quote, { canonicalUrl: alias }))).answer, alias + NOTE);
  assert.equal(checkCitations(alias, session(failed, opened(minutes, quote, {}, alias))).answer, minutes);
});

test("repair requires an unambiguous receipt and a distinctive passage local to the citation", () => {
  const state = session(opened(minutes, quote + ". Cost: 54,250,000 crowns on 17 March 2026."));
  for (const answer of ["“" + quote + "” (" + retyped + ").", 'The report says “' + quote + '” [minutes](' + retyped + ")."]) {
    assert.deepEqual(checkCitations(answer, state), { answer: answer.replace(retyped, minutes), repaired: [{ cited: retyped, opened: minutes }], unretrieved: [] });
  }
  for (const answer of [
    "A different event on 17 March 2026 (" + retyped + ").",
    quote + " (https://other.example/report). Also on 17 March 2026 (" + retyped + ").",
    quote + "; an unrelated project opened the next day (" + retyped + ").",
    quote + " (https://other.example/report), [" + quote + "](" + retyped + ").",
    quote + "\nSources: " + retyped, quote + " for 4,250,000 crowns (" + retyped + ").",
  ]) assert.deepEqual(checkCitations(answer, state).repaired, [], answer);
  const answer = quote + " (" + retyped + ").";
  for (const state of [
    session(opened(minutes), opened(other, quote)), session(opened(minutes), opened(retyped, "", { httpStatus: 404 })),
    session(opened(minutes), search([], [{ url: retyped }])),
    session(opened(minutes), opened("https://harbour.example/work-board/minutes")),
  ]) assert.equal(checkCitations(answer, state).answer, answer.replace(retyped, retyped + NOTE));
  for (const distinct of [minutes + "/", minutes.replace("https:", "http:"), minutes.replace("harbour.", "www.harbour."), retyped + "?edition=2", retyped + "#appendix", retyped.replace("/work/", "/Work/")]) {
    assert.equal(checkCitations(quote + " (" + distinct + ").", state).repaired.length, 0);
  }
});

test("numeric comparisons match complete values with or without thousands separators", () => {
  const passage = "At Station Q18 the inland survey documented exactly 125000 samples of quartz from the northern escarpment";
  const state = session(opened(minutes, passage));
  assert.equal(checkCitations("“" + passage.replace("125000", "125,000") + "” (" + retyped + ").", state).repaired.length, 1);
  for (const smaller of ["25,000", "12,500", "5,000", "-125,000", "125,000%"]) {
    assert.equal(checkCitations("“" + passage.replace("125000", smaller) + "” (" + retyped + ").", state).repaired.length, 0);
  }
});

test("replaying persisted receipts preserves reads, observed aliases, discovery and failure", () => {
  const alias = minutes + "/", missing = other + "/missing";
  const receipts = [opened(minutes, quote, {}, alias), opened(retyped, "", { httpStatus: 404 }), search([], [{ url: missing }])];
  const live = session(...receipts), resumed = session(...JSON.parse(JSON.stringify(receipts)));
  const answer = [minutes, alias, other, retyped, missing].join("\n");
  assert.deepEqual(checkCitations(answer, live), checkCitations(answer, resumed));
  assert.deepEqual(checkCitations(answer, resumed).unretrieved, [other, retyped, missing]);
});

test("the checker validates complete Markdown destinations and keeps qualifications outside their delimiters", () => {
  const prefix = "https://harbour.example/guide", full = prefix + "(v2)";
  const upper = full.replace("https:", "HTTPS:");
  for (const [markup, identity] of [
    ["[Report](" + full + ")", full], ["[Report](<" + full + '> "Title")', full],
    ["[Report](" + upper + ")", upper], ["[Report](" + prefix + "\\(v2\\))", full],
    ["<" + full + ">", full], ["[Report](" + full + "(appendix))", full + "(appendix)"],
  ]) {
    assert.equal(checkCitations(markup, session(opened(prefix))).answer, markup + NOTE);
    assert.deepEqual(checkCitations(markup, session(opened(identity))), { answer: markup, repaired: [], unretrieved: [] });
  }
});

test("operators and generic template text cannot identify a retyped document", () => {
  const measured = "At Station H31 the harbour inspection requires a measured depth < 30 metres before the eastern pier reopens";
  const generic = "Please contact our office for further information";
  for (const [page, claim] of [[measured, measured.replace("<", ">")], [generic, generic]]) {
    assert.deepEqual(checkCitations('“' + claim + '” (' + retyped + ").", session(opened(minutes, page))).repaired, []);
  }
  assert.equal(checkCitations('“' + measured + '” (' + retyped + ").", session(opened(minutes, measured))).repaired.length, 1);
});

test("legacy web context distinguishes received page content from a generated digest", () => {
  const receipts = { tool: "docdex_web_research", args: {}, status: "success", output: JSON.stringify({ web_context: [
    { url: minutes, content: quote }, { url: other, ai_digested_content: quote },
  ] }) };
  assert.deepEqual(checkCitations(minutes + "\n" + other, session(receipts)).unretrieved, [other]);
});

test("structured delivery preserves supported URL identifiers and refuses to rewrite an unsupported identifier or key", () => {
  const state = session(opened(minutes, quote, {}, other));
  const document = '{"source":"' + other + '","n":9007199254740993}';
  assert.equal(checkCitationDelivery(document, state, "json").answer, document);
  for (const input of ['{"id":"' + retyped + '"}', '{"' + retyped + '":true}', '["' + retyped + '"]']) {
    assert.throws(() => checkCitationDelivery(input, state, "json"), /unopened URL in a structured identifier/);
  }
  const text = "See [new record](" + retyped + ").";
  const once = checkCitationDelivery(text, state, "text").answer;
  assert.equal(once, "See [new record](" + retyped + ")" + NOTE + ".");
  assert.equal(checkCitationDelivery(once, state, "text").answer, once);
});

test("Markdown punctuation and escaped spaces in angle destinations cannot match an opened prefix", () => {
  const prefix = "https://harbour.example/archive";
  for (const [markup, url] of [
    ["[edition](" + prefix + "'s)", prefix + "'s"],
    ["[edition](<" + prefix + " v2>)", prefix + "%20v2"],
  ]) {
    assert.equal(checkCitations(markup, session(opened(prefix))).answer, markup + NOTE);
    assert.equal(checkCitations(markup, session(opened(url))).answer, markup);
  }
});

test("the JSON boundary is the complete identifier, including its final punctuation", () => {
  const exact = "https://archive.example/entry", state = session(opened(exact));
  for (const url of [exact + "!", exact + ".", exact + ",", exact + "?", exact + ";", exact + "(v2)"]) {
    for (const json of [JSON.stringify({ document: url }), JSON.stringify({ [url]: 2 })]) {
      assert.throws(() => checkCitationDelivery(json, state, "json"), /unopened URL in a structured identifier/);
      assert.equal(checkCitationDelivery(json, session(opened(url)), "json").answer, json);
    }
  }
});

test("JSON narrative repairs retain supported identifiers and unrelated bytes", () => {
  const alias = other, state = session(opened(minutes, quote, { canonicalUrl: alias }));
  const narrative = "See [record](" + alias + ").";
  const input = '{"note":"' + narrative + '","source":"' + alias + '","integer":9007199254740993}';
  const checked = checkCitationDelivery(input, state, "json");
  assert.equal(checked.answer, input.replace(narrative, narrative.replace(alias, minutes)));
  assert.deepEqual(checked.repaired, [{ cited: alias, opened: minutes }]);
});

test("a later successful read removes precisely the adjacent runtime warning", () => {
  const state = session(opened(minutes, quote, { canonicalUrl: other }));
  for (const url of [minutes, other]) {
    const checked = checkCitations("See [entry](" + url + ")" + NOTE + " (edition uncertain).", state);
    assert.equal(checked.answer, "See [entry](" + minutes + ") (edition uncertain).");
    assert.deepEqual(checked.unretrieved, []);
  }
  assert.equal(checkCitations(other + NOTE, session()).answer, other + NOTE);
});

test("reference citations qualify the visible use while preserving its declaration, destination and title", () => {
  const missing = "https://archive.example/missing", title = '"Survey"';
  for (const use of ["[the report][r]", "[r][]", "[r]"]) {
    for (const prefix of [true, false]) {
      const definition = "[r]: <" + missing + "> " + title;
      const render = (use: string) => prefix ? definition + "\n\nSee " + use + "." : "See " + use + ".\n\n" + definition;
      assert.equal(checkCitations(render(use), session()).answer, render(use + NOTE));
      assert.equal(checkCitations(render(use + NOTE), session(opened(missing))).answer, render(use));
    }
  }
  const definition = '[r]: ' + other + ' "Survey"';
  const result = checkCitations("See [report][r].\n\n" + definition, session(opened(minutes, quote, { canonicalUrl: other })));
  assert.deepEqual(result.repaired, [{ cited: other, opened: minutes }]);
  assert.ok(result.answer.startsWith('See [report](<' + minutes + '> "Survey").'));
});

test("multiline and nested Markdown labels keep valid destinations and titles when qualified or repaired", () => {
  const missing = "https://archive.example/missing";
  for (const label of ["[the\nreport]", "[the [archive]\nreport]"]) {
    const link = label + '(\n' + missing + ' "Survey")';
    assert.equal(checkCitations(link, session()).answer, link + NOTE);
    assert.equal(checkCitations(link + NOTE, session(opened(missing))).answer, link);
    assert.equal(checkCitations(link, session(opened(minutes, quote, { canonicalUrl: missing }))).answer, link.replace(missing, minutes));
  }
});

test("only the CommonMark definition applicable to a visible use can establish its receipt", () => {
  const real = "https://archive.example/missing", decoy = "https://archive.example/read";
  const source = "See [r].\n[r]: " + decoy + "\n\n[r]: " + real;
  const result = checkCitations(source, session(opened(decoy)));
  assert.deepEqual(result.unretrieved, [real]);
  assert.ok(result.answer.startsWith("See [r]" + NOTE + "."));
  const supported = checkCitations(source, session(opened(real), opened(decoy)));
  assert.equal(supported.answer, source);
});

test("literal code neither consumes a visible citation warning nor rewrites a reference example", () => {
  const missing = "https://archive.example/missing", definition = "\n\n[r]: " + missing;
  for (const code of ["Syntax: " + String.fromCharCode(96) + "[r]" + String.fromCharCode(96) + ". ",
    "    [r]\n\n", "~~~text\n[r]\n~~~\n\n"]) {
    const source = code + "See [r]." + definition;
    assert.equal(checkCitations(source, session()).answer, code + "See [r]" + NOTE + "." + definition);
    assert.equal(checkCitations(source, session(opened(minutes, quote, {}, missing))).answer,
      code + "See [r](<" + minutes + ">)." + definition);
  }
});

test("a complete address displayed as code keeps its spelling and puts qualification in prose", () => {
  const code = "`" + other + "!`";
  assert.equal(checkCitations(code, session(opened(other))).answer, code + NOTE);
  assert.equal(checkCitations(code + NOTE, session(opened(other + "!"))).answer, code);
  const alias = "`" + other + "`";
  assert.equal(checkCitations(alias, session(opened(minutes, quote, {}, other))).answer, alias);
  const example = "`visit(" + other + ")`";
  assert.equal(checkCitations(example, session()).answer, example);
});

test("escaped punctuation and character references in displayed prose qualify the complete address", () => {
  const raw = "https&#58;//archive.example/report\\(east\\)?part=1&amp;lang=en";
  const identity = "https://archive.example/report(east)?part=1&lang=en";
  const text = "See " + raw + ".";
  assert.equal(checkCitations(text, session()).answer, "See " + raw + NOTE + ".");
  assert.equal(checkCitations(text, session(opened(identity))).answer, text);
});

test("each unopened citation carries its qualification even when a code example repeats the address", () => {
  const example = "`" + other + "`", first = "[report](" + other + ")", repeated = "[again][r]";
  const definition = "\n\n[r]: " + other;
  for (const uses of [[example, first, repeated], [repeated, first, example]]) {
    const source = uses.join(". ") + "." + definition;
    const expected = uses.map(use => use + NOTE).join(". ") + "." + definition;
    const result = checkCitations(source, session());
    assert.equal(result.answer, expected);
    assert.deepEqual(result.unretrieved, [other]);
    assert.equal(checkCitations(expected, session()).answer, expected);
    assert.equal(checkCitations(expected, session(opened(other))).answer, source);
  }
});

test("rendered autolink and inline redirect destinations preserve opaque query keys and values", () => {
  for (const query of ["?a=1&b=2", "?a=1&amp;b=2", "?token=X%26Y&part=1&part=2", "?token=Q+Z&tail=%2B",
    "?sig=O'Brien&part=2", "?sig=O%27Brien&opaque=%2f%2F%2527"]) {
    const destination = minutes + query;
    const state = session(opened(destination, quote, {}, other));
    for (const use of ["<" + other + ">", "[report](<" + other + ">)", "[report](" + other + ")"]) {
      const checked = checkCitations(use, state);
      assert.deepEqual(checked.repaired, [{ cited: other, opened: destination }]);
      const paragraph = fromMarkdown(checked.answer).children[0];
      assert.ok(paragraph?.type === "paragraph");
      const link = paragraph.children[0];
      assert.ok(link?.type === "link");
      assert.equal(link.url, destination);
      assert.equal(checkCitations(checked.answer, state).answer, checked.answer);
    }
  }
});

test("a redirect that cannot fit inside a URI autolink retains its exact destination in an explicit link", () => {
  for (const bytes of [" ", "<x>", "\\ <x>"]) {
    const destination = minutes + "?sig=O'Brien" + bytes + "&opaque=%2f%2F";
    const checked = checkCitations("<" + other + ">", session(opened(destination, quote, {}, other)));
    const paragraph = fromMarkdown(checked.answer).children[0];
    assert.ok(paragraph?.type === "paragraph");
    const link = paragraph.children[0];
    assert.ok(link?.type === "link");
    assert.equal(link.url, destination);
    assert.deepEqual(checked.repaired, [{ cited: other, opened: destination }]);
  }
});

test("an unusable redirect destination cannot substitute a different URL for a citation", () => {
  const source = "<" + other + ">";
  const target = minutes + "?sig=one" + String.fromCharCode(0) + "two";
  const checked = checkCitations(source, session(opened(target, quote, {}, other)));
  assert.equal(checked.answer, source + NOTE);
  assert.deepEqual(checked.repaired, []);
});

test("an explicit redirect repair preserves the CommonMark hyperlink role beside punctuation and inline markup", () => {
  const target = minutes + "?value=a b", state = session(opened(target, quote, {}, other));
  const angle = "<" + other + ">";
  for (const [prefix, suffix, qualified] of [
    ["See !", ".", true], ["!", "!", true], ["See \\!", ".", false], ["See (", ").", false],
    ["Before [adjacent]", ".", false], ["**", "**", false], ["", " [sibling](https://archive.example/sibling)", false],
  ] as const) {
    const source = prefix + angle + suffix;
    const result = checkCitations(source, state);
    const paragraph = fromMarkdown(result.answer).children[0];
    assert.ok(paragraph?.type === "paragraph");
    const nodes = paragraph.children.flatMap(node => node.type === "strong" ? node.children : [node]);
    assert.ok(nodes.every(node => node.type !== "image"));
    const link = nodes.find(node => node.type === "link");
    assert.ok(link?.type === "link");
    assert.equal(link.url, qualified ? other : target);
    if (qualified) {
      assert.equal(result.answer, prefix + angle + NOTE + suffix);
      assert.deepEqual(result.repaired, []);
    } else {
      assert.deepEqual(result.repaired, [{ cited: other, opened: target }]);
    }
    assert.equal(checkCitations(result.answer, state).answer, result.answer);
  }
});
