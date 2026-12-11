import test from "node:test";
import assert from "node:assert/strict";
import { ResearchFallbackEvidence, selectCheckpoint, checkpointAnswer, checkpointSources, draftAnchors, researchPacket, selectResearchEvidence, type ResearchPacket } from "../ResearchEvidence.js";

test("draft anchors are exact quotes and specific figures, not years or small numbers", () => {
  const anchors = draftAnchors('s 63D: “Civil penalty: 30,000 penalty units” under F2025L00889, made in 2025, section 12, on 10 Dec.');
  assert.ok(anchors.includes("civil penalty: 30,000 penalty units"));
  assert.ok(anchors.includes("30,000")); assert.ok(anchors.includes("f2025l00889"));
  assert.ok(!anchors.includes("2025")); assert.ok(!anchors.includes("12")); assert.ok(!anchors.includes("10"));
});

test("the audit sees the passage behind a quoted draft claim even among many more relevant-looking pages", () => {
  // Cycle 5 research 42: 67 passages, 9 shown, the quoted penalty passage left out.
  const draft = 'The ban applies to age-restricted platforms. s 63D: "Civil penalty: 30,000 penalty units". Platforms must take reasonable steps.';
  const filler = Array.from({ length: 40 }, (_, index) => ({ source: `https://example.org/news-${index}`, query: "age restricted platforms reasonable steps",
    passage: ("Age-restricted social media platforms must take reasonable steps to prevent age-restricted users. ").repeat(25) + index, tool: "browser_read" }));
  const penalty = { source: "https://legislation.example/act", passage: 'Section 63D. Civil penalty: 30,000 penalty units. (2) Before making rules the Minister must consult.', tool: "browser_read" };
  const selected = selectResearchEvidence([...filler, penalty], "Australia social media minimum age ban penalties platforms", draft, 12000);
  assert.ok(selected.some(packet => packet.source === penalty.source));
  assert.ok(JSON.stringify(selected).length <= 12000);
});

test("failed queries and HTTP errors cannot displace actual source passages", () => {
  assert.equal(researchPacket("browser_read", { query: "missing" }, '{"matchFound":false,"url":"https://example.org"}'), undefined);
  assert.equal(researchPacket("browser_open", {}, '{"httpStatus":404,"url":"https://example.org","content":"Not found"}'), undefined);
  const packet = researchPacket("browser_read", { query: "writers" }, JSON.stringify({ url: "https://example.org/a", content: "One writer at a time.", httpStatus: 200, evidenceNotice: "metadata" }));
  assert.deepEqual(packet, { source: "https://example.org/a", passage: "One writer at a time.", tool: "browser_read", query: "writers", httpStatus: 200 });
});

test("bounded audit preserves relevant early evidence and distinct sources instead of FIFO", () => {
  const packets: ResearchPacket[] = [
    { source: "https://example.org/a", passage: "Writers serialize while readers keep a snapshot.", query: "writer snapshot", tool: "browser_read" },
    { source: "https://example.org/b", passage: "Retry the entire transaction after serialization failure.", query: "retry", tool: "browser_read" },
    ...Array.from({ length: 20 }, (_, index) => ({ source: "https://example.org/a", passage: ("Unrelated navigation and background appendix. ").repeat(30) + index, tool: "browser_read" })),
  ];
  const selected = selectResearchEvidence(packets, "Compare writers, readers and transaction retries", "Writers serialize. Retry the entire transaction.", 2000);
  assert.ok(selected.some(packet => packet.passage === packets[0].passage));
  assert.ok(selected.some(packet => packet.source === "https://example.org/b"));
  assert.ok(JSON.stringify(selected).length <= 2000);
  assert.equal(selectResearchEvidence([packets[0], packets[0]], "writers", "").length, 1);
});

test("audit evidence retains bounded browser handles and pagination for real follow-up reads", () => {
  const packet = researchPacket('browser_read', {}, JSON.stringify({ url: 'https://example.org/reference', content: 'Source passage.',
    snapshotId: 'actual-session-handle', offset: 2400, nextOffset: 4800, totalChars: 12000 }));
  assert.ok(packet);
  const selected = selectResearchEvidence([packet], 'Source', 'passage');
  assert.equal(selected[0].snapshotId, 'actual-session-handle');
  assert.equal(selected[0].nextOffset, 4800); assert.equal(selected[0].offset, 2400); assert.equal(selected[0].totalChars, 12000);
  const invalid = researchPacket('browser_read', {}, JSON.stringify({ url: 'https://example.org', content: 'End.', snapshotId: 'x'.repeat(129), offset: -1, nextOffset: null, totalChars: 1000001 }));
  assert.equal(invalid?.snapshotId, undefined); assert.equal(invalid?.offset, undefined); assert.equal(invalid?.totalChars, undefined);
  assert.equal(invalid?.nextOffset, null);
});

test("a findings table whose status cells mark gaps leaves those rows open", async () => {
  const { openResearchPoints } = await import("../ResearchEvidence.js");
  const draft = `## Inland waterway toll reform
| Measure | Status | Source |
|---|---|---|
| Toll schedule for barges over 110 m | Published 3 March | Ministry gazette |
| Exemption for emergency vessels | **Not established** | — |
| Date the revenue-sharing rule takes effect | Not found in this research | — |
| Number of locks covered | Unconfirmed | trade press only |
| Rate cap for 2027 | TBD | — |
| Bridge 9 | Open | operator site |
| Dispute over lock 4 fees | Unresolved | court register |

The toll schedule applies from 1 May.`;
  const open = openResearchPoints(draft);
  assert.deepEqual(open, [
    "Exemption for emergency vessels — Not established",
    "Date the revenue-sharing rule takes effect — Not found in this research",
    "Number of locks covered — Unconfirmed — trade press only",
    "Rate cap for 2027 — TBD",
  ]);
  // A finished table has none, including statuses that read like gap words.
  assert.deepEqual(openResearchPoints("| Item | Value |\n|---|---|\n| Not established | 4 |\n| Ferry | Open |\n| Appeal | Not found admissible |"), []);
});

test("the points a draft leaves open are read from its own words", async () => {
  const { openResearchPoints } = await import("../ResearchEvidence.js");
  const draft = `## Kashiwazaki-Kariwa restart
- Unit 6 restarted on 21 January 2026 (TEPCO release).
- **Commercial operation date:** could not be verified from a primary source.
- The 2 June 2026 amendment is alleged by two news sites; the gazette page was not found during this research.

| Item | Value |
| Final 2026 budget | No official figure was found |

The Bundesrat vote count remains unclear. The court's reasoning is set out in paragraphs 40 to 52 of the judgment, which this answer quotes directly and at length so that the reader can follow each step without opening the source, and nothing in that passage is disputed.`;
  const open = openResearchPoints(draft);
  assert.equal(open.length, 4);
  assert.match(open[0], /^Commercial operation date: could not be verified/);
  assert.match(open[1], /alleged by two news sites/);
  assert.match(open[2], /No official figure was found/);
  assert.equal(open[3], "The Bundesrat vote count remains unclear.");
  // A finished answer has none; ordinary uses of similar words are not admissions.
  assert.deepEqual(openResearchPoints("Unit 6 restarted on 21 January 2026. The regulator found the plan adequate and confirmed the date."), []);
  // Finished sentences an independent review got sent back by the first version of the rule.
  for (const finished of ["The indictment alleged wire fraud; the jury convicted on all counts.", "Dark mode is not available on the free plan.", "The audit reported that no evidence was found of data exfiltration.",
    "The API returns 404 when the record is not found in the index.", "Two of the complaints remain unresolved before the tribunal.", "The cause of the 1908 event remains unknown to science.",
    "The appeal was not found admissible.", "Allegedly, the firm knew; the regulator later established that it did."]) assert.deepEqual(openResearchPoints(finished), [], finished);
  // Admissions about the research itself, in the forms a model actually writes.
  for (const admitted of ["I couldn't verify the exact date.", "The filing number cannot be confirmed from the registry.", "We were unable to locate the gazette notice.", "The page failed to open and its figure is unverified.", "No primary source was found for the 47-per-month figure."]) assert.equal(openResearchPoints(admitted).length, 1, admitted);
  assert.equal(openResearchPoints(Array.from({ length: 20 }, (_, index) => `Item ${index} could not be confirmed.`).join("\n")).length, 8);
});

test("the evidence report names each page read with one short excerpt, never a long quotation", async () => {
  const { evidenceReport } = await import("../ResearchEvidence.js");
  const long = "The Federal Aviation Administration capped production of the aircraft at 38 a month on 4 March 2026 after the audit found repeated lapses in tool control, parts traceability, torque records and supplier oversight across three plants, and said the cap would remain until all 27 corrective actions were verified on site. " + "Background paragraph about the company history. ".repeat(40);
  const packets: ResearchPacket[] = [
    { source: "https://regulator.example/orders/14", passage: long, tool: "browser_open" },
    { source: "https://regulator.example/orders/14", passage: "Contact the press office for more information about this order and its publication.", tool: "browser_read" },
    { source: "docdex_web_research", tool: "docdex_web_research", query: "production cap", passage: JSON.stringify({ query: "production cap", pages: [{ url: "https://news.example/cap", content: "Reuters reported the production cap of 38 aircraft a month on 4 March 2026.\nAnalysts expect \"months\" of delay." }, { url: "https://short.example/x", content: "tiny" }] }).slice(0, 300) },
    { source: "calculate", tool: "calculate", passage: "{\"result\":38}" },
  ];
  const report = evidenceReport(packets, "When did the regulator cap production, and at what level?", "the model service was unavailable (service unavailable 504)")!;
  assert.match(report, /^I could not finish writing the answer: the model service was unavailable \(service unavailable 504\)\. What follows is the evidence gathered, not an answer/);
  // One entry per page read, the most relevant sentence first; a truncated search result still yields its page.
  assert.deepEqual([...report.matchAll(/^\d+\. (\S+)$/gm)].map(match => match[1]).sort(), ["https://news.example/cap", "https://regulator.example/orders/14"]);
  assert.match(report, /capped production of the aircraft at 38 a month on 4 March 2026/);
  for (const excerpt of report.matchAll(/^ {3}"(.*)"$/gm)) assert.ok(excerpt[1].replace(/ …$/, "").split(" ").length <= 25, excerpt[1]);
  assert.doesNotMatch(report, /Background paragraph|press office|tiny/);
  assert.equal(evidenceReport([{ source: "calculate", tool: "calculate", passage: "{\"result\":38}" }], "q", "r"), undefined);
});

test("a reworded web search is recognised as the same search, a different subject or body is not", async () => {
  const { sameSearch } = await import("../ResearchEvidence.js");
  // Fresh variant: a harbour authority's dredging permit and a ferry timetable.
  assert.equal(sameSearch("Orrin Harbour Authority dredging permit approval date", "Orrin Harbour Authority dredging permit approval date announced press release"), true);
  assert.equal(sameSearch("Orrin Harbour dredging permit approval", "\"dredging permit\" approval Orrin Harbour site:orrinharbour.example"), true);
  // Same body, other sub-question; same question, other body.
  assert.equal(sameSearch("Orrin Harbour Authority dredging permit approval date", "Orrin Harbour Authority winter ferry timetable 2026"), false);
  assert.equal(sameSearch("Orrin Harbour dredging permit approval", "Kessel Port dredging permit approval"), false);
  // Too few shared terms to call two queries the same.
  assert.equal(sameSearch("tide tables", "tide tables"), false);
});

test("searches for different sub-questions of one topic are different searches", async () => {
  const { sameSearch } = await import("../ResearchEvidence.js");
  // Fresh variant: one long topic prefix, a different last word each time.
  const topic = "Norrland rail freight corridor EU CEF funding";
  assert.equal(sameSearch(`${topic} recipients`, `${topic} timeline`), false);
  assert.equal(sameSearch(`${topic} amount`, `${topic} amount 2027`), false);
  assert.equal(sameSearch(`${topic}`, `${topic} environmental appeal`), false);
  // Rewordings stay one search: filler words, quotes, site: and plurals.
  assert.equal(sameSearch(`${topic} recipients`, `"${topic}" recipient announced official press release`), true);
  assert.equal(sameSearch(`${topic} recipients`, `${topic} recipients site:cinea.example.eu`), true);
  assert.equal(sameSearch("Norrland corridor funding approval date", "Norrland corridor funding approved dates announcement"), true);
});

test("only passages that are no longer in the conversation are repeated to the model", async () => {
  const { evidenceOutsideTranscript } = await import("../ResearchEvidence.js");
  const kept: ResearchPacket = { source: "https://harbour.example/notices/31", tool: "browser_open", passage: "Notice 31.\nThe dredging permit for the north channel was approved by the board on 9 April 2026 and takes effect on 1 May 2026, subject to the \"seasonal window\" set out in schedule B." };
  const lost: ResearchPacket = { source: "https://harbour.example/notices/12", tool: "browser_open", passage: "Notice 12. The ferry timetable for the winter season adds a fourth daily crossing from 3 November and removes the late Sunday sailing until the pier works are finished." };
  // The tool message in the conversation is a JSON envelope around the page JSON: escaped twice.
  const page = JSON.stringify({ url: kept.source, title: "Notice 31", content: kept.passage });
  const transcript = ["Research the north channel permit.", JSON.stringify({ tool: "browser_open", ok: true, content: page, truncated: false })];
  assert.deepEqual(evidenceOutsideTranscript([kept, lost], transcript), [lost]);
  assert.deepEqual(evidenceOutsideTranscript([kept, lost], [...transcript, lost.passage]), []);
});

test("evidence read after a draft is listed for delivery with it, short and marked as unchecked", async () => {
  const { postDraftFindings } = await import("../ResearchEvidence.js");
  const later: ResearchPacket[] = [{ source: "https://harbour.example/board/minutes-2026-04", tool: "browser_open", passage: "Board minutes. Item 4: the board approved the north channel dredging permit on 9 April 2026 with a seasonal window from May to September. Item 5: any other business." }];
  const text = postDraftFindings(later, "When was the north channel dredging permit approved, and what window applies?")!;
  assert.match(text, /^---\nFound after the answer above was written\./);
  assert.match(text, /1\. https:\/\/harbour\.example\/board\/minutes-2026-04\n {3}"Item 4: the board approved the north channel dredging permit on 9 April 2026/);
  assert.match(text, /not been checked against the answer above/);
  assert.equal(postDraftFindings([{ source: "calculate", tool: "calculate", passage: "{\"result\":4}" }], "q"), undefined);
});

test("gaps written as bullets, bold labels, tables or status headers are open points", async () => {
  const { openResearchPoints } = await import("../ResearchEvidence.js");
  // Four ways a draft marks an unanswered item; none uses the older wordings.
  const draft = `### Glacier monitoring network
- Station count in 2025: 41 stations (network report).
- Funding round result: **Not yet established from the agency's own pages.**
- **Board chair:** pending verification
- The 2026 field calendar was found in search, not yet opened.
- I have not retrieved the annual report for 2024.

| Item | Status |
|---|---|
| Data licence | CC BY 4.0 |
| Calibration audit date | Not yet retrieved |

MISSING: the name of the lead contractor.
Pending confirmation of the second site.`;
  const open = openResearchPoints(draft, 20);
  for (const expected of [/Funding round result/, /Board chair/, /2026 field calendar/, /annual report for 2024/, /Calibration audit date/, /lead contractor/, /second site/]) {
    assert.ok(open.some(point => expected.test(point)), `${expected} in ${JSON.stringify(open)}`);
  }
  assert.ok(!open.some(point => /41 stations|CC BY/.test(point)));
  // Facts about the world that use similar words stay settled.
  for (const finished of ["A date for the hearing has not been set by the court.", "The bridge opened on 3 May 2025; the toll is still pending before the council.", "Status: in force since 1 July 2024."]) {
    assert.deepEqual(openResearchPoints(finished), [], finished);
  }
});

test("the items a request asks for come from its structure, not from a fixed wording", async () => {
  const { requestedItems } = await import("../ResearchEvidence.js");
  const numbered = requestedItems(`Look into the canal lock modernisation programme and answer with sources:
1. The date the basin authority approved phase two.
2. Which contractor holds the gate replacement contract; its contract value.
3. Whether the night-navigation ban is still in force.
   Note any exemptions.
4. The next public consultation meeting.
Keep it under 600 words and cite primary sources.`);
  assert.deepEqual(numbered.map(item => item.text), ["The date the basin authority approved phase two", "Which contractor holds the gate replacement contract", "its contract value",
    "Whether the night-navigation ban is still in force. Note any exemptions", "The next public consultation meeting"]);
  assert.deepEqual(numbered.map(item => item.timed), [true, false, false, true, true]);
  const inline = requestedItems("For the 2027 regional hospital merger, give (a) the regulator's clearance date, (b) the name of the merged trust, (c) the number of beds and (d) whether the maternity unit closes.");
  assert.deepEqual(inline.map(item => item.text), ["the regulator's clearance date", "the name of the merged trust", "the number of beds", "whether the maternity unit closes"]);
  const series = requestedItems("For the coastal wind farm, state the grid connection date, the turbine supplier, the installed capacity and whether the export cable was delayed.");
  assert.equal(series.length, 4);
  const nested = requestedItems("Find these:\n- Licences by each regulator:\n  - Norway licence date\n  - Iceland licence date\n- The appeal outcome\n- Use a table.");
  assert.deepEqual(nested.map(item => item.text), ["Licences by each regulator: Norway licence date", "Licences by each regulator: Iceland licence date", "The appeal outcome"]);
  const questions = requestedItems("When did the cable car reopen? Who runs it now? What does a return ticket cost?");
  assert.equal(questions.length, 3);
  // A single question is not tracked item by item.
  assert.deepEqual(requestedItems("Research the treaty and give the date it entered into force."), []);
});

test("each requested item is answered, unsupported, admitted or absent, judged against the pages read", async () => {
  const { requestedItems, researchLedger, unreadCitations, ledgerGuidance } = await import("../ResearchEvidence.js");
  const request = `Research the mountain railway concession:
1. The date the ministry renewed the concession.
2. The operator's name.
3. Whether the summit extension has been approved.
4. The annual passenger count for 2025.
5. The next fare review date.`;
  const items = requestedItems(request);
  assert.equal(items.length, 5);
  const packets = [
    { source: "https://ministry.example/decisions/2026-14", tool: "browser_open", passage: "Decision 2026/14: the concession was renewed on 9 March 2026 for Alpbahn Holding AG for twenty years." },
    { source: "docdex_web_research", tool: "docdex_web_research", query: "mountain railway passengers 2025",
      passage: JSON.stringify({ pages: [{ url: "https://stats.example/rail/2025", content: "Mountain railways carried 412,500 passengers in 2025, up from 398,000." }],
        discoveries: [{ url: "https://planning.example/summit-extension", title: "Summit extension decision", visited: false }] }) },
  ];
  const draft = `## Concession
- Renewed on 9 March 2026 (https://ministry.example/decisions/2026-14).
- Operator: Alpbahn Holding AG.
- Summit extension: approved by the planning board (https://planning.example/summit-extension).
- Passenger count 2025: 412,500.`;
  const ledger = researchLedger(items, { answer: draft, packets, attempts: [{ query: "mountain railway fare review" }], request });
  assert.deepEqual(ledger.map(entry => entry.state), ["answered", "answered", "unsupported", "answered", "absent"]);
  assert.deepEqual(ledger[4].attempts, ['"mountain railway fare review"']);
  // The extension link was only listed by a search, never opened.
  const seen = new Set(["https://planning.example/summit-extension", "https://ministry.example/decisions/2026-14"]);
  assert.deepEqual(unreadCitations(draft, seen, new Set(["https://ministry.example/decisions/2026-14"])), ["https://planning.example/summit-extension"]);
  const guidance = ledgerGuidance(ledger, ["https://planning.example/summit-extension"])!;
  assert.match(guidance, /^5 items requested, 3 settled\./);
  assert.ok(guidance.indexOf("The next fare review date") < guidance.indexOf("summit extension"));
  assert.match(guidance, /Cited but never opened[\s\S]*planning\.example\/summit-extension/);
  // A gap the answer admits in a label is open even though its line has a link.
  const admitted = researchLedger(items, { answer: `${draft}\n- Next fare review: not yet established from the ministry's pages.`, packets, request });
  assert.equal(admitted[4].state, "admitted");
  // Before any answer: what was searched for, and what not.
  const before = researchLedger(items, { packets, attempts: [{ query: "railway concession renewal ministry" }, { url: "https://stats.example/rail/passenger-count-2025" }], request });
  assert.deepEqual(before.map(entry => entry.state), ["researched", "unresearched", "unresearched", "researched", "unresearched"]);
});

test("instructions about the answer are not items, and an answer in another language is not read as leaving items out", async () => {
  const { requestedItems, researchLedger, ledgerGuidance } = await import("../ResearchEvidence.js");
  // Fresh variant: an observatory refurbishment, answered in German as asked.
  const request = `Research the Lindqvist observatory refurbishment:
- the date the county council approved the refurbishment
- the architecture firm chosen for it
- the planned reopening date
- Answer in German, under 300 words.`;
  const items = requestedItems(request);
  assert.deepEqual(items.map(item => item.text), ["the date the county council approved the refurbishment", "the architecture firm chosen for it", "the planned reopening date"]);
  for (const form of ["- Write it in French.", "- Reply in a formal tone, at most 200 words.", "- Answer in Spanish, as a table."]) {
    assert.equal(requestedItems(`Look into the dam:\n- its height\n- its owner\n${form}`).length, 2, form);
  }
  const packets = [{ source: "https://county.example/observatory/decision-88", tool: "browser_open",
    passage: "Decision 88: the county council approved the observatory refurbishment on 14 May 2026. The commission went to Halvorsen & Brekke Architects. Reopening is planned for 1 September 2027." }];
  const answer = `## Sternwarte Lindqvist
- Genehmigung: Der Kreisrat hat die Sanierung am 14. Mai 2026 beschlossen (https://county.example/observatory/decision-88).
- Architekturbüro: Halvorsen & Brekke Architects.
- Wiedereröffnung: geplant zum 1. September 2027.`;
  const attempts = [{ query: "Lindqvist observatory refurbishment council approval" }, { url: "https://county.example/observatory/decision-88" }];
  const ledger = researchLedger(items, { answer, packets, attempts, request });
  assert.equal(ledger.filter(entry => entry.state === "absent").length, 0);
  assert.equal(ledgerGuidance(ledger), undefined);
});

test("an item the answer leaves out is recorded as absent, with what was tried for it", async () => {
  const { requestedItems, researchLedger } = await import("../ResearchEvidence.js");
  // Fresh variant: a footbridge, one item left out of an English answer.
  const request = "For the Varrow footbridge, give the opening date, the main contractor, the span length and whether the toll was abolished.";
  const items = requestedItems(request);
  assert.equal(items.length, 4);
  const packets = [{ source: "https://varrow.example/bridge", tool: "browser_open", passage: "The Varrow footbridge opened on 2 June 2025. Main contractor: Pellam Civil. Span 182 m." }];
  const answer = "The Varrow footbridge opened on 2 June 2025 (https://varrow.example/bridge). The main contractor was Pellam Civil. Its span length is 182 m.";
  const ledger = researchLedger(items, { answer, packets, attempts: [{ query: "Varrow footbridge opening" }], request });
  assert.equal(ledger[3].state, "absent");
  assert.deepEqual(ledger[3].attempts, []);
});

test("an emergency finding preserves the condition before a source line wrap", () => {
  const url = "https://museum.example/hours";
  const output = (offset: number) => JSON.stringify({ url, offset, content: "Only during the exhibition,\nthe reading room opens on Sundays. Regular weekday hours continue.",
    httpStatus: 200, evidenceStatus: "retrieved" });
  const answer = (offset: number, quote: string) => checkpointAnswer(checkpointSources("browser_read", output(offset)), "When is the room open?", [],
    JSON.stringify({ findings: [{ page: 0, item: 0, quote }] }));
  assert.equal(answer(0, "the reading room opens on Sundays."), undefined);
  assert.equal(answer(15, "the reading room opens on Sundays."), undefined);
  assert.match(answer(0, "Only during the exhibition, the reading room opens on Sundays.") ?? "", /Only during the exhibition/);
  assert.equal(answer(15, "Regular weekday hours continue."), undefined);
});

test("an emergency quotation from a conditional section retains its heading", () => {
  const quote = "Entry costs seven credits for each adult.";
  const pages = checkpointSources("browser_open", JSON.stringify({ url: "https://fee.example/rules", evidenceStatus:"retrieved", httpStatus:200,
    sectionContext:["Hypothetical fees if the application is approved"], content: quote }));
  const answer = checkpointAnswer(pages, "What does entry cost?", [], JSON.stringify({findings:[{page:0,item:0,quote}]}));
  assert.match(answer!, /Hypothetical fees if the application is approved[\s\S]*Entry costs seven credits/);
});

test("a complete sentence below a separately punctuated scope line carries that condition", () => {
  const quote = "Entry costs seven credits for each adult.";
  const pages = checkpointSources("browser_open", JSON.stringify({ url:"https://fee.example/scope", evidenceStatus:"retrieved", httpStatus:200,
    content:"Terms only if the pending measure passes.\n" + quote }));
  assert.match(checkpointAnswer(pages,"What does entry cost?",[],JSON.stringify({findings:[{page:0,item:0,quote}]}))!, /only if the pending measure passes[\s\S]+Entry costs seven credits/);
});

test("a later offset window qualifies the earlier checkpoint even when no full sentence can be selected", () => {
  const emergency = new ResearchFallbackEvidence(), url = "https://works.example/status";
  const reading = (content:string, offset = 0) => JSON.stringify({url, content, offset, httpStatus:200, evidenceStatus:"retrieved"});
  const fact = "The earlier rate was seven credits per visitor.";
  emergency.observe("browser_open",reading(fact)); emergency.markCheckpoint();
  const checkpoint = `“${fact}” (${url})\n\nResearch stopped before I could verify the rest of the request. Only the findings above were established.`;
  emergency.observe("browser_read",reading(fact));
  assert.equal(emergency.delivery(checkpoint,"visitor fee"),checkpoint);
  assert.deepEqual(emergency.observe("browser_read",reading("withdraws that notice and sets nine credits.",500)),[]);
  const corrected = emergency.delivery(checkpoint,"visitor fee");
  assert.match(corrected,/provisional[\s\S]*nine credits/);
  assert.doesNotMatch(corrected,/seven credits|Only the findings above were established/);
});

test("short verified receipts can supply an emergency evidence report", () => {
  const emergency = new ResearchFallbackEvidence(), url = "https://works.example/time";
  emergency.observe("browser_open", JSON.stringify({url, httpStatus:200, evidenceStatus:"retrieved",content:"Gates open at noon."}));
  assert.ok(emergency.report("When do gates open?", "research stopped")?.includes(`“Gates open at noon.” (${url})`));
});

test("checkpoint quotations retain the entire governing source paragraph across physical layouts", () => {
  const url = "https://museum.example/fees";
  const condition = "These figures apply only if the council approves the proposal.";
  const price = "Entry costs seven credits for each adult.";
  const select = (content: string, offset = 0) => checkpointAnswer(checkpointSources("browser_read",
    JSON.stringify({ url, content, offset, evidenceStatus: "retrieved", httpStatus: 200 })), "What does entry cost?", [],
    JSON.stringify({ findings: [{ page: 0, item: 0, quote: price }] }));
  for (const text of [condition + " " + price, condition + "\n\n" + price, condition.replace("the council", "the\ncouncil") + "\n" + price]) {
    assert.ok(select(text)?.includes(`“${condition} ${price}” (${url})`));
  }
  assert.ok(select(price + "\n\n" + condition)?.includes(`“${price} ${condition}”`));
  assert.equal(select(condition + " This proposal was prepared at the most recent public meeting of the museum board. " + price), undefined);
  assert.equal(select("council approves the proposal. " + price, 28), undefined);
  assert.equal(select("ends here.\n\n" + price, 28), undefined);
});

test("per-finding receipt positions preserve an intervening correction and a later unrelated window", () => {
  const evidence = new ResearchFallbackEvidence();
  const url = "https://museum.example/fees", hours = "https://museum.example/hours";
  const price = "Entry costs seven credits for each adult.", correction = "The seven-credit notice is withdrawn. Entry now costs nine credits.";
  const opening = "The museum opens at noon on Sundays.";
  const read = (source: string, content: string, offset = 0) => evidence.observe("browser_read",
    JSON.stringify({ url: source, content, offset, snapshotId: "page", httpStatus: 200, evidenceStatus: "retrieved" }));
  const pages = [...read(url, price), ...read(url, correction), ...read(hours, opening)];
  const selection = selectCheckpoint(pages, "Give admission fees and hours.", [], JSON.stringify({ findings: [
    { page: 0, item: 0, quote: price }, { page: 2, item: 0, quote: opening },
  ] }));
  assert.ok(selection);
  assert.deepEqual(selection.receipts, [{ source: url, position: 1 }, { source: hours, position: 3 }]);
  evidence.markCheckpoint(selection.receipts);
  for (const append of [false, true]) {
    if (append) read(url, "Lost property is collected at reception.", 800);
    const answer = evidence.delivery(selection.text, "Give admission fees and hours.");
    assert.match(answer, /provisional/);
    assert.ok(answer.includes(correction));
    assert.ok(answer.includes(opening));
    assert.doesNotMatch(answer, /Entry costs seven credits|Only the findings above were established/);
  }
});

test("a short receipt preserves distant qualifications and the distinct prices of sibling sections", () => {
  const url = "https://theatre.example/charges";
  const price = "Entry costs seven credits for each adult.";
  const select = (content: string) => checkpointAnswer(checkpointSources("browser_open", JSON.stringify({
    url, content, httpStatus: 200, evidenceStatus: "retrieved",
  })), "What is the current adult charge?", [], JSON.stringify({ findings: [{ page: 0, item: 0, quote: price }] }));
  const condition = "These rates apply only during rehearsals.", units = "The amounts are per person.";
  assert.ok(select([condition, units, price].join("\n\n"))?.includes(`“${condition} ${units} ${price}” (${url})`));
  for (const title of [(value: string) => "## " + value, (value: string) => `- heading "${value}" [level=2]`]) {
    const blocks = [title("Rehearsals"), "Passes are free.", title("Public performances"), price];
    assert.ok(select(blocks.join("\n\n"))?.includes(`“${blocks.join("\n")}” (${url})`));
  }
  assert.equal(select([condition, "The amounts are stated per person for all participating groups and their guests.", units, price].join("\n\n")), undefined);
});
