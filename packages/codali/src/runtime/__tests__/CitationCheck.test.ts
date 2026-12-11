import test from "node:test";
import assert from "node:assert/strict";
import { checkCitations, linkKey, markUnretrievedLinks, refusedOpen } from "../CitationCheck.js";

const NOTE = " (link not opened in this session)";
// Fresh fixtures: a harbour board that files its minutes under a dated path.
const minutes = "https://harbourboard.example/meetings/board-minutes/2026/03/17-18/";
const minutesText = "Board meeting, 17-18 March 2026. The board approved the dredging tender of 4,250,000 kroner and set the next meeting for 9 June 2026.";
const session = (extra: string[] = []) => ({
  retrieved: new Set([minutes, "https://harbourboard.example/meetings/", ...extra].map(linkKey)),
  pages: [{ url: minutes, text: minutesText }],
});

test("one address has one key however it is spelled", () => {
  const key = linkKey("https://harbourboard.example/reports/annual%2Dreview");
  for (const same of ["http://www.harbourboard.example/reports/annual-review/", "https://HarbourBoard.example/reports/annual-review#summary", "https://harbourboard.example:443/reports/annual%2dreview"]) assert.equal(linkKey(same), key, same);
  // An escaped reserved character is part of the address; only the case of its escape is not.
  assert.equal(linkKey("https://a.example/x%2fy"), linkKey("https://a.example/x%2Fy"));
  assert.notEqual(linkKey("https://a.example/x%2Fy"), linkKey("https://a.example/x/y"));
  assert.notEqual(linkKey("https://a.example/list?page=2"), linkKey("https://a.example/list?page=3"));
});

test("a cited address that was retrieved is left alone, exactly or under an equivalent spelling", () => {
  const answer = `The tender was approved on 17-18 March 2026 (${minutes}). See also http://www.harbourboard.example/meetings.`;
  assert.deepEqual(checkCitations(answer, session()), { answer, unretrieved: [], repaired: [] });
});

test("the address of a read page retyped with other separators is replaced by the page's own, when the citing line is in that page", () => {
  const cited = "https://harbourboard.example/meetings/board-minutes/2026-03-17-18/";
  const answer = `- The board approved the dredging tender of 4,250,000 kroner ([minutes](${cited})).\n- Next meeting: 9 June 2026, per ${cited}.`;
  const result = checkCitations(answer, session());
  assert.equal(result.answer, `- The board approved the dredging tender of 4,250,000 kroner ([minutes](${minutes})).\n- Next meeting: 9 June 2026, per ${minutes}.`);
  assert.deepEqual(result.repaired, [{ cited, opened: minutes }]);
  assert.deepEqual(result.unretrieved, []);
  // A figure written without its separators on the page still counts as the same figure.
  const plain = { ...session(), pages: [{ url: minutes, text: minutesText.replace("4,250,000", "4250000") }] };
  assert.equal(checkCitations(`Tender: 4,250,000 kroner (${cited}).`, plain).repaired.length, 1);
});

test("likeness of two addresses alone repairs nothing", () => {
  const cited = "https://harbourboard.example/meetings/board-minutes/2026-03-17-18/";
  // The citing line has no date, figure or quotation that the page also has.
  for (const answer of [`The board discussed dredging (${cited}).`, `The tender was approved on 3 April 2026 (${cited}).`]) {
    const result = checkCitations(answer, session());
    assert.deepEqual(result.repaired, [], answer);
    assert.deepEqual(result.unretrieved, [cited]);
    assert.equal(result.answer, answer.replace(cited, `${cited}${NOTE}`));
  }
  // The anchor must be on the citing line, not elsewhere in the answer.
  const apart = `The tender was approved on 17-18 March 2026.\nSource: ${cited}`;
  assert.deepEqual(checkCitations(apart, session()).repaired, []);
});

test("a different document, two candidates, a page only listed and a refused address all keep the label", () => {
  const line = (url: string) => `The board approved the tender of 4,250,000 kroner on 17-18 March 2026 (${url}).`;
  const labelled = (url: string, input: Parameters<typeof checkCitations>[1]) => {
    const result = checkCitations(line(url), input);
    assert.deepEqual(result.repaired, [], url); assert.deepEqual(result.unretrieved, [url]);
    assert.equal(result.answer, line(`${url}${NOTE}`));
  };
  // A near match that is another document: one number differs, or a word is missing.
  labelled("https://harbourboard.example/meetings/board-minutes/2026/03/17-19/", session());
  labelled("https://harbourboard.example/meetings/minutes/2026/03/17-18/", session());
  labelled("https://harbourboard.example/meetings/board-minutes/2026/03/17-18/?lang=en", session());
  // The same words on another host.
  labelled("https://portauthority.example/meetings/board-minutes/2026/03/17-18/", session());
  const cited = "https://harbourboard.example/meetings/board-minutes/2026-03-17-18/";
  // Two retrieved addresses share the cited one's words and numbers: which was meant is not known.
  labelled(cited, session(["https://harbourboard.example/meetings/board-minutes/2026/03-17/18/"]));
  // The only candidate was listed in a result but its text never arrived.
  labelled(cited, { retrieved: session().retrieved, pages: [] });
  labelled(cited, { retrieved: session().retrieved, pages: [{ url: minutes, text: "   " }] });
  // The cited address itself was requested and refused.
  labelled(cited, { ...session(), failed: new Set([linkKey(cited)]) });
});

test("a link in nothing retrieved is labelled once, and no pages means no repair", () => {
  const retrieved = new Set([linkKey("https://www.example.org/spec/")]);
  const answer = "See [the spec](https://example.org/spec). Also [a memo](https://invented.test/memo) and https://invented.test/memo.";
  const marked = markUnretrievedLinks(answer, retrieved);
  assert.deepEqual(marked.unretrieved, ["https://invented.test/memo"]);
  assert.equal(marked.answer, `See [the spec](https://example.org/spec). Also [a memo](https://invented.test/memo)${NOTE} and https://invented.test/memo.`);
});

test("a result with an error status is a refused open", () => {
  assert.equal(refusedOpen(JSON.stringify({ url: "https://a.example/x", httpStatus: 404, content: "Not found" })), true);
  assert.equal(refusedOpen(JSON.stringify({ url: "https://a.example/x", httpStatus: 200, content: "Text" })), false);
  assert.equal(refusedOpen(JSON.stringify({ pages: [] })), false);
  assert.equal(refusedOpen("plain text"), false);
});
