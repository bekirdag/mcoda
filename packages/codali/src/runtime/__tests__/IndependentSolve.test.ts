import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { evaluateWithUnits, type AnswerCheck } from "../FigureCheck.js";
import { compareWithDraft, parseDraftQuantities, parseIndependentSolve, unusedInputs } from "../IndependentSolve.js";
import { SessionController, type SessionEvent } from "../SessionController.js";
import { orchestrationHash, type OrchestrationConfig } from "../../config/OrchestrationConfig.js";
import type { Provider, ProviderRequest, ProviderResponse } from "../../providers/ProviderTypes.js";

// Fresh variants written for the .48 blind-solve fix (an e-book re-encryption
// job, a kiln-firing pipeline, a conveyor stop envelope); none comes from a benchmark task.

const libraryPrompt = "Plan a nightly re-encryption job for a library of 3,000 e-books (2 MB each) lent to 120,000 readers; each reader has 45 e-books on their shelf on average. "
  + "Each day 0.2% of readers close their account, and every e-book on a closed reader's shelf must be re-encrypted within 24 h. The current plan is one worker that re-encrypts 400 e-books per hour.";
const librarySolve = JSON.stringify({
  inputs: [
    { name: "books", value: 3000, unit: "books", quote: "3,000 e-books", role: "given" },
    { name: "readers", value: 120000, unit: "readers", quote: "120,000 readers", role: "given" },
    { name: "shelf", value: 45, unit: "books/reader", quote: "45 e-books on their shelf", role: "given" },
    { name: "close_rate", value: 0.2, unit: "%/day", quote: "0.2% of readers close their account", role: "given" },
    { name: "worker_rate", value: 400, unit: "books/h", quote: "one worker that re-encrypts 400 e-books per hour", role: "plan" },
  ],
  quantities: [
    { name: "closures_per_day", meaning: "readers closing per day", expression: "readers * close_rate", unit: "readers/day" },
    { name: "closures_per_book_per_day", meaning: "closing readers that hold a given e-book, per e-book per day", expression: "closures_per_day * shelf / books", unit: "1/day" },
    { name: "touched_fraction", meaning: "share of e-books needing re-encryption each night", expression: "1 - exp(-closures_per_book_per_day * 1[day])", unit: "" },
    { name: "hours_needed", meaning: "hours one worker needs per night", expression: "touched_fraction * books / worker_rate", unit: "h" },
  ],
});

test("counted things are units when asked: a per-book rate divided by readers fails the check", () => {
  const wrong = "45[books/reader] * 240[readers/day] / 120000[readers]", right = "240[readers/day] * 45[books/reader] / 3000[books]";
  assert.throws(() => evaluateWithUnits(wrong, "1/day", true), /units/);
  assert.equal(Number(evaluateWithUnits(right, "1/day", true).toFixed(6)), 3.6);
  // Without counted units (the figure extractor's mode) both evaluate, as before.
  assert.equal(Number(evaluateWithUnits(wrong, "1/day").toFixed(6)), 0.09);
  assert.equal(Number(evaluateWithUnits("12[files] * 3[files]", "files^2", true).toFixed(6)), 36);
  // A noun phrase counts its last noun: closing readers are readers.
  assert.equal(Number(evaluateWithUnits(right, "closing readers/reader/day", true).toFixed(6)), 3.6);
});

test("the solve is evaluated by name with units, in any order, and a quote the request lacks is an assumption", () => {
  const reply = JSON.stringify({ inputs: [...JSON.parse(librarySolve).inputs, { name: "overhead", value: 10, unit: "%", quote: "10% overhead", role: "given" }],
    quantities: [{ name: "late", meaning: "uses a later one", expression: "hours_needed * 2", unit: "h" }, ...JSON.parse(librarySolve).quantities,
      { name: "bad", meaning: "per book divided by readers", expression: "shelf * closures_per_day / readers", unit: "1/day" }] });
  const solve = parseIndependentSolve(reply, libraryPrompt)!;
  const value = (name: string) => solve.quantities.find(item => item.name === name);
  assert.equal(Number(value("closures_per_book_per_day")!.value!.toFixed(6)), 3.6);
  assert.ok(Math.abs(value("hours_needed")!.value! - 0.97268 * 3000 / 400) < 0.01);
  assert.ok(Math.abs(value("late")!.value! - 2 * value("hours_needed")!.value!) < 1e-9);
  // Counted things that do not cancel do not drop the quantity (solves name them loosely: phones for updates); it is marked.
  assert.equal(Number(value("bad")!.value!.toFixed(6)), 0.09);
  assert.equal(value("bad")!.countsDisagree, true);
  assert.equal(value("hours_needed")!.countsDisagree, undefined);
  assert.deepEqual(value("hours_needed")!.uses.sort(), ["books", "close_rate", "readers", "shelf", "worker_rate"]);
  assert.equal(solve.inputs.find(item => item.name === "overhead")!.assumed, true);
  assert.equal(parseIndependentSolve("not json", libraryPrompt), undefined);
});

test("the draft's figures are compared by quantity name: a model error is a disagreement, an absent figure is unstated", () => {
  const draft = "Each e-book sees 45 × 240 / 120,000 = 0.09 closing readers per day. One worker needs 7.3 hours.";
  const solve = parseIndependentSolve(librarySolve, libraryPrompt)!;
  const found = parseDraftQuantities(JSON.stringify({ quantities: [
    { name: "closures_per_book_per_day", stated: 0.09, unit: "per day", claim: "Each e-book sees 45 × 240 / 120,000 = 0.09 closing readers per day" },
    { name: "hours_needed", stated: 7.3, unit: "hours", claim: "One worker needs 7.3 hours" },
    { name: "touched_fraction", stated: null, unit: "", claim: "" },
    { name: "closures_per_day", stated: 240, unit: "", claim: "a sentence the draft does not contain" },
  ] }), draft);
  assert.deepEqual(found.map(item => item.name), ["closures_per_book_per_day", "hours_needed"]);
  const result = compareWithDraft(solve, found);
  assert.deepEqual(result.disagreements.map(item => [item.name, item.draftValue, item.independentValue]), [["closures_per_book_per_day", 0.09, 3.6]]);
  assert.deepEqual(result.disagreements[0].inputs.map(item => item.name).sort(), ["books", "close_rate", "readers", "shelf"]);
  assert.equal(result.compared, 2);
  assert.deepEqual(result.unstated.map(item => item.name), ["closures_per_day", "touched_fraction"]);
});

// Fresh variants for the .48 solve-evaluation fix: a sensor fleet's storage and a bakery's van fleet.
test("a conversion written into the expression with a declared result unit is applied once, and the other reading is not a dispute", () => {
  const prompt = "A fleet of 2 million sensors each sends one 250-byte reading every 10 minutes. Size the daily storage.";
  const solve = parseIndependentSolve(JSON.stringify({ inputs: [
    { name: "sensors", value: 2000000, unit: "sensors", quote: "2 million sensors", role: "given" },
    { name: "reading_bytes", value: 250, unit: "bytes/reading", quote: "250-byte reading", role: "given" },
    { name: "interval", value: 10, unit: "minutes", quote: "every 10 minutes", role: "given" },
  ], quantities: [
    { name: "readings_per_day", meaning: "readings per sensor per day", expression: "24 * 60 / interval", unit: "readings/day" },
    { name: "daily_gb", meaning: "storage per day", expression: "sensors * readings_per_day * reading_bytes / 1e9", unit: "GB/day" },
    { name: "daily_gb_units", meaning: "storage per day, units only", expression: "sensors * readings_per_day * reading_bytes", unit: "GB/day" },
  ] }), prompt)!;
  const value = (name: string) => solve.quantities.find(item => item.name === name)!;
  assert.equal(value("readings_per_day").value, 144);
  assert.equal(Number(value("daily_gb").value!.toFixed(6)), 72);
  assert.equal(Number(value("daily_gb_units").value!.toFixed(6)), 72);
  const compared = compareWithDraft(solve, [
    { name: "daily_gb", stated: 72, unit: "GB/day", claim: "the fleet stores 72 GB per day" },
    { name: "daily_gb_units", stated: 72000, unit: "MB/day", claim: "the fleet stores 72 GB per day" },
  ]);
  assert.deepEqual(compared.disagreements, []);
  assert.equal(compared.compared, 2);
  // A draft off by exactly a prefix step from an expression whose units read two ways is the unit handling, not a dispute;
  // a draft off by another factor still is one.
  const ambiguous = { ...solve, quantities: [{ ...value("daily_gb"), value: 72, alternative: 72e-9 }] };
  assert.deepEqual(compareWithDraft(ambiguous, [{ name: "daily_gb", stated: 72000, unit: "GB/day", claim: "x" }]).disagreements, []);
  assert.deepEqual(compareWithDraft(ambiguous, [{ name: "daily_gb", stated: 30, unit: "GB/day", claim: "x" }]).disagreements.map(item => item.independentValue), [72]);
});

test("a typical solve evaluates: rounding functions, fractions and percent, loosely named counted things, remarks in units", () => {
  const prompt = "A bakery gets 1,800 orders a day, 12% are cancelled; a van carries 40 orders per trip and a route takes 90 minutes; the depot is open 16 hours; the current fleet is 6 vans.";
  const reply = JSON.stringify({ inputs: [
    { name: "orders_per_day", value: 1800, unit: "orders/day", quote: "1,800 orders a day", role: "given" },
    { name: "cancel_rate", value: 0.12, unit: "fraction", quote: "12% are cancelled", role: "given" },
    { name: "van_capacity", value: 40, unit: "orders/trip", quote: "40 orders per trip", role: "given" },
    { name: "route_minutes", value: 90, unit: "minutes", quote: "a route takes 90 minutes", role: "given" },
    { name: "open_hours", value: 16, unit: "hours", quote: "open 16 hours", role: "given" },
    { name: "fleet", value: 6, unit: "vans", quote: "6 vans", role: "plan" },
    { name: "buffer_minutes", value: 15, unit: "minutes (assumed)", quote: "", role: "given" },
  ], quantities: [
    { name: "orders_served", meaning: "orders delivered per day", expression: "orders_per_day * (1 - cancel_rate)", unit: "orders/day" },
    { name: "trips_needed", meaning: "van trips per day", expression: "ceil(orders_served / van_capacity)", unit: "trips/day" },
    { name: "trips_per_van", meaning: "trips one van makes in a day", expression: "floor(open_hours * 60 / route_minutes)", unit: "trips" },
    { name: "vans_needed", meaning: "vans needed", expression: "ceil(trips_needed * 1[day] / trips_per_van)", unit: "vans" },
    { name: "van_utilisation", meaning: "share of van trips used", expression: "trips_needed * 1[day] / (vans_needed * trips_per_van)", unit: "%" },
    { name: "spare_vans", meaning: "vans of the current fleet left over", expression: "max(0, fleet - vans_needed)", unit: "vans" },
    { name: "route_with_buffer", meaning: "route time with buffer", expression: "route_minutes + buffer_minutes", unit: "minutes (incl. buffer)" },
  ] });
  const solve = parseIndependentSolve(reply, prompt)!;
  const values = Object.fromEntries(solve.quantities.map(item => [item.name, item.value === undefined ? item.error : Number(item.value.toFixed(6))]));
  assert.deepEqual(values, { orders_served: 1584, trips_needed: 40, trips_per_van: 10, vans_needed: 4, van_utilisation: 100, spare_vans: 2, route_with_buffer: 105 });
});

test("a stated input that no derived figure of the draft uses is reported", () => {
  const prompt = "A conveyor moves crates at 2 m/s. A light curtain detects a blocked crate within 300 ms, the controller acts on its next 150 ms scan cycle, and the belt then decelerates at 4 m/s^2. Size the guard zone.";
  const solve = parseIndependentSolve(JSON.stringify({ inputs: [
    { name: "speed", value: 2, unit: "m/s", quote: "crates at 2 m/s", role: "given" },
    { name: "detect", value: 300, unit: "ms", quote: "within 300 ms", role: "given" },
    { name: "scan", value: 150, unit: "ms", quote: "next 150 ms scan cycle", role: "given" },
    { name: "decel", value: 4, unit: "m/s^2", quote: "decelerates at 4 m/s^2", role: "given" },
  ], quantities: [{ name: "stop_distance", meaning: "worst-case travel before standstill", expression: "speed * (detect + scan) + speed^2 / (2 * decel)", unit: "m" }] }), prompt)!;
  assert.ok(Math.abs(solve.quantities[0].value! - 1.4) < 1e-9);
  const check: AnswerCheck = { figures: [
    { claim: "travel during detection 0.6 m", expression: "2[m/s] * 0.3[s]", stated: 0.6, unit: "m", matches: true, computed: 0.6 },
    { claim: "braking 0.5 m", expression: "2^2 / (2*4)", stated: 0.5, unit: "m", matches: true, computed: 0.5 },
    { claim: "guard zone 1.1 m", expression: "0.6[m] + 0.5[m]", stated: 1.1, unit: "m", matches: true, computed: 1.1 },
  ], targets: [], conflicts: [] };
  assert.deepEqual(unusedInputs(solve, check).map(input => input.name), ["scan"]);
  assert.deepEqual(unusedInputs(solve, { ...check, figures: check.figures.slice(0, 2) }), [], "too few figures to judge");
});

// ---- Flow: the blind solve inside the long-answer audit ----------------------

const config = (): OrchestrationConfig => ({ schemaVersion: 1, profile: "test", providers: { local: { adapter: "openai-compatible", baseUrl: "http://127.0.0.1:1/v1" } },
  models: { model: { provider: "local", catalogId: "test", revision: "1", operations: ["chat.completions"], contextWindow: 32768, maxOutputTokens: 2048, supportsTools: true } },
  bindings: { lead: { candidates: ["model"] }, router: { useBinding: "lead" }, reviewer: { useBinding: "lead" } },
  interaction: { strategy: "adaptive", maxModelCalls: 12, maxTotalTokens: 200000, timeoutMs: 1_800_000 } });
const reply = (content: string): ProviderResponse => ({ message: { role: "assistant", content }, usage: { inputTokens: 300, outputTokens: 20, totalTokens: 320 } });
const libraryDraft = [
  "## Load", "Each e-book sees 45 × 240 / 120,000 = 0.09 closing readers per day, so about 8.6% of e-books (258) need re-encryption each night.",
  "## Plan", "The current single worker at 400 e-books per hour finishes the nightly batch in about 0.65 hours, so the plan fits comfortably.",
  "## Operations", "Each run records the shelf entries it rewrote, retries a failed e-book once and alerts on a second failure. ".repeat(30).trim(),
].join("\n\n");
const draftFigures = [
  { claim: "Each e-book sees 45 × 240 / 120,000 = 0.09 closing readers per day", expression: "45 * 240 / 120000", stated: 0.09, unit: "" },
  { claim: "about 8.6% of e-books (258)", expression: "3000 * 8.6[%]", stated: 258, unit: "" },
  { claim: "finishes the nightly batch in about 0.65 hours", expression: "258 / 400[1/h]", stated: 0.65, unit: "h" },
];
const lookupReply = JSON.stringify({ figures: draftFigures, targets: [], conflicts: [], quantities: [
  { name: "closures_per_book_per_day", stated: 0.09, unit: "per day", claim: "Each e-book sees 45 × 240 / 120,000 = 0.09 closing readers per day" },
  { name: "touched_fraction", stated: 8.6, unit: "%", claim: "about 8.6% of e-books (258) need re-encryption each night" },
  { name: "hours_needed", stated: 0.65, unit: "h", claim: "finishes the nightly batch in about 0.65 hours" },
] });
const fixedDraft = libraryDraft.replace("Each e-book sees 45 × 240 / 120,000 = 0.09 closing readers per day, so about 8.6% of e-books (258) need re-encryption each night.",
  "Each e-book is on 45 × 120,000 / 3,000 = 1,800 shelves, so it sees 240 × 45 / 3,000 = 3.6 closing readers per day and about 97% of e-books (2,918) need re-encryption each night.")
  .replace("finishes the nightly batch in about 0.65 hours, so the plan fits comfortably.", "needs about 7.3 hours a night for 2,918 e-books, which fits the 24 h window.");
const fixEdits = JSON.stringify({ edits: [
  { find: "Each e-book sees 45 × 240 / 120,000 = 0.09 closing readers per day, so about 8.6% of e-books (258) need re-encryption each night.",
    replace: "Each e-book is on 45 × 120,000 / 3,000 = 1,800 shelves, so it sees 240 × 45 / 3,000 = 3.6 closing readers per day and about 97% of e-books (2,918) need re-encryption each night.", reason: "per-book rate divides by books" },
  { find: "finishes the nightly batch in about 0.65 hours, so the plan fits comfortably.", replace: "needs about 7.3 hours a night for 2,918 e-books, which fits the 24 h window.", reason: "follows" },
] });
const recheck = JSON.stringify({ figures: [
  { claim: "it sees 240 × 45 / 3,000 = 3.6 closing readers per day", expression: "240 * 45 / 3000", stated: 3.6, unit: "" },
  { claim: "needs about 7.3 hours a night for 2,918 e-books", expression: "2918 / 400[1/h]", stated: 7.3, unit: "h" },
], targets: [], conflicts: [] });

/** `audit` answers each audit request from its packet, as a model that corrects only what it is shown would. */
const scripted = (solveReply: string, checkReplies: string[], audit: (packet: Record<string, unknown>) => string) => {
  const solves: ProviderRequest[] = [], checks: ProviderRequest[] = [], audits: ProviderRequest[] = [];
  const provider: Provider = { name: "fixture", supportsToolCalls: true, generate: async (request: ProviderRequest) => {
    const system = request.messages[0]?.content ?? "";
    if (system.startsWith("Solve the quantitative core")) { solves.push(request); return reply(solveReply); }
    if (system.startsWith("Check the draft's arithmetic")) { checks.push(request); return reply(checkReplies[Math.min(checks.length, checkReplies.length) - 1]); }
    if (/Internal consistency audit/.test(system)) { audits.push(request); return reply(audit(JSON.parse(request.messages[1].content))); }
    return reply(libraryDraft);
  } };
  return { provider, solves, checks, audits };
};
const run = async (t: test.TestContext, provider: Provider, postDraft?: "single", prompt = libraryPrompt) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "codali-solve-")));
  const storage = await fs.mkdtemp(path.join(os.tmpdir(), "codali-solve-state-"));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); await fs.rm(storage, { recursive: true, force: true }); });
  const chosen = config();
  if (postDraft) chosen.interaction = { ...chosen.interaction!, experiments: { postDraft } };
  const events: SessionEvent[] = [], resolved = { config: chosen, hash: orchestrationHash(chosen), source: "test" };
  const controller = new SessionController({ workspaceRoot: root, storageRoot: storage, resolved, provider, docdex: false, userInstructionsPath: false, onEvent: event => events.push(event) });
  return { content: (await controller.interact(prompt)).content, events };
};

test("a draft built on a wrong model is corrected: the blind solve disputes its confirmed figures, which the audit may then change", async t => {
  // The audit corrects the per-book rate only when a check puts it in question (in the
  // unfixed runtime the draft's own formula confirmed it and nothing did).
  const script = scripted(librarySolve, [lookupReply, recheck], packet => packet.independentChecks ? fixEdits : JSON.stringify({ edits: [] }));
  const { content, events } = await run(t, script.provider);
  assert.equal(content, fixedDraft);
  // The solve saw the request only, never the draft.
  assert.equal(script.solves.length, 1);
  assert.deepEqual(JSON.parse(script.solves[0].messages[1].content), { request: libraryPrompt });
  assert.doesNotMatch(JSON.stringify(script.solves[0].messages), /0\.09|closing readers|single worker/);
  // The extractor got the quantity names and meanings, never the solve's values.
  const lookup = JSON.parse(script.checks[0].messages[1].content).quantities as Array<Record<string, unknown>>;
  assert.deepEqual(lookup.map(item => item.name), ["closures_per_day", "closures_per_book_per_day", "touched_fraction", "hours_needed"]);
  assert.ok(lookup.every(item => item.value === undefined));
  assert.doesNotMatch(script.checks[0].messages[1].content, /3\.6\b|0\.97|7\.29/);
  assert.match(script.checks[0].messages[0].content, /quantities: for each entry/);
  assert.doesNotMatch(script.checks[1].messages[0].content, /quantities: for each entry/, "the re-check does not repeat the lookup");
  const packet = JSON.parse(script.audits[0].messages[1].content);
  assert.deepEqual((packet.independentChecks as Array<{ name: string; independentValue: number }>).map(item => [item.name, item.independentValue]),
    [["closures_per_book_per_day", 3.6], ["touched_fraction", 0.972676], ["hours_needed", 7.29507]]);
  // 0.09 and 0.65 are disputed, so not protected; 258 stays listed and is freed because the edit changes its input 8.6.
  assert.deepEqual((packet.verifiedFigures as Array<{ stated: number }>).map(item => item.stated), [258]);
  assert.deepEqual(packet.requestValues, { statedPlan: ["one worker that re-encrypts 400 e-books per hour"] });
  assert.match(script.audits[0].messages[0].content, /independentChecks lists quantities/);
  const check = events.find(event => event.type === "independent_check");
  assert.equal(check?.data.compared, 3);
  assert.equal(events.find(event => event.type === "consistency_answer_audit")?.data.refusedEdits, 0);
});

test("a dispute reaches the audit as two derivations to check, with both formulas, and the solve may itself be wrong", async t => {
  const script = scripted(librarySolve, [lookupReply, recheck], () => JSON.stringify({ edits: [] }));
  await run(t, script.provider);
  const packet = JSON.parse(script.audits[0].messages[1].content);
  const first = (packet.independentChecks as Array<Record<string, unknown>>)[0];
  assert.equal(first.check, "two derivations disagree; check which is right");
  assert.equal(first.draftExpression, "45 * 240 / 120000");
  assert.equal(first.independentExpression, "closures_per_day * shelf / books");
  assert.ok(Array.isArray(first.independentInputs));
  assert.match(script.audits[0].messages[0].content, /independent derivation may itself be wrong \(it can leave out a stated input/);
  assert.match(script.audits[0].messages[0].content, /a question, not an established error/);
});

test("the audit keeps given plan values apart from requirements and leaves the user's policy values open", async t => {
  const script = scripted(librarySolve, [lookupReply, recheck], () => JSON.stringify({ edits: [] }));
  await run(t, script.provider);
  const system = script.audits[0].messages[0].content;
  assert.match(system, /never proceed with an option that breaks an explicit requirement/);
  assert.match(system, /is a given the answer may show to be insufficient and change, not a requirement to keep/);
  assert.match(system, /user's own policy decision[^.]*is not invented/);
  assert.match(system, /never by shrinking a safety margin|requestValues quotes values of the request by role/);
});

test("without a dispute the draft's confirmed per-book rate stays protected against an edit", async t => {
  const plainCheck = JSON.stringify({ figures: draftFigures, targets: [], conflicts: [] });
  const script = scripted(JSON.stringify({ inputs: [], quantities: [] }), [plainCheck], () => fixEdits);
  const { content, events } = await run(t, script.provider);
  assert.match(content, /= 0\.09 closing readers per day/);
  assert.ok(Number(events.find(event => event.type === "consistency_answer_audit")?.data.refusedEdits) >= 1);
});

test("the blind solve is not run when its result could not be used", async t => {
  // Fresh variant: forklift charging. The solve's disputes reach the audit only
  // through the draft's figure check; a solve that check cannot follow is waste.
  const prompt = "A depot runs 14 forklifts, each drawing 2.5 kWh per hour over a 9-hour shift; chargers deliver 6 kW. How many chargers does overnight charging within 8 hours need? Explain the plan in detail.";
  const fewFigures = ["## Chargers", "Seven chargers cover the overnight window with room to spare.", "## Plan", "Stagger the plugs so no charger sits idle, rotate the trucks that finish their shift first, and log every charge. ".repeat(30).trim()].join("\n\n");
  const manyFigures = ["## Chargers", "Each truck uses 2.5 × 9 = 22.5 kWh, so 14 trucks need 315 kWh; one charger gives 6 × 8 = 48 kWh, so 315 / 48 = 6.6, round up to 7 chargers.", "## Plan", "Stagger the plugs so no charger sits idle, rotate the trucks that finish their shift first, and log every charge. ".repeat(30).trim()].join("\n\n");
  const attempt = async (draft: string, maxModelCalls: number) => {
    let solves = 0;
    const provider: Provider = { name: "fixture", supportsToolCalls: true, generate: async (request: ProviderRequest) => {
      const system = request.messages[0]?.content ?? "";
      if (system.startsWith("Solve the quantitative core")) { solves++; return reply(JSON.stringify({ inputs: [], quantities: [] })); }
      if (system.startsWith("Check the draft's arithmetic")) return reply(JSON.stringify({ figures: [], targets: [], conflicts: [] }));
      if (/Internal consistency audit/.test(system)) return reply(JSON.stringify({ edits: [] }));
      return reply(draft);
    } };
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "codali-solve-")));
    const storage = await fs.mkdtemp(path.join(os.tmpdir(), "codali-solve-state-"));
    t.after(async () => { await fs.rm(root, { recursive: true, force: true }); await fs.rm(storage, { recursive: true, force: true }); });
    const events: SessionEvent[] = [], cfg = config();
    cfg.interaction = { ...cfg.interaction!, maxModelCalls };
    const controller = new SessionController({ workspaceRoot: root, storageRoot: storage, resolved: { config: cfg, hash: orchestrationHash(cfg), source: "test" }, provider, docdex: false, userInstructionsPath: false, onEvent: event => events.push(event) });
    await controller.interact(prompt);
    return { solves, skipped: events.find(event => event.type === "independent_solve_skipped")?.data.reason };
  };
  // Under 8 figures in the draft: no figure check, so no solve.
  assert.deepEqual(await attempt(fewFigures, 12), { solves: 0, skipped: "draft_figures" });
  // One model call left after the draft: the solve would take it and the check could not follow.
  assert.deepEqual(await attempt(manyFigures, 2), { solves: 0, skipped: "remaining_shared_budget" });
  // With room for both, the solve runs.
  assert.equal((await attempt(manyFigures, 12)).solves, 1);
});

test("an unusable solve costs one request and the audit runs as before", async t => {
  const plainCheck = JSON.stringify({ figures: draftFigures, targets: [], conflicts: [] });
  const script = scripted("I would first compute the per-book rate.", [plainCheck], () => JSON.stringify({ edits: [] }));
  const { content, events } = await run(t, script.provider);
  assert.equal(content, libraryDraft);
  assert.equal(script.solves.length, 1); assert.equal(script.audits.length, 1);
  assert.doesNotMatch(script.checks[0].messages[0].content, /quantities: for each entry/);
  assert.equal(events.find(event => event.type === "independent_solve_failed")?.data.message, "reply is not a solve");
  assert.deepEqual((JSON.parse(script.audits[0].messages[1].content).verifiedFigures as Array<{ stated: number }>).map(item => item.stated), [0.09, 258, 0.65]);
});

test("a figure check that returns no lookup is recorded, and in a single round its quantities are not called unstated", async t => {
  // The check reply has figures but no "quantities" entry: nothing was compared with the solve.
  const noLookup = JSON.stringify({ figures: draftFigures, targets: [], conflicts: [] });
  for (const mode of [undefined, "single"] as const) {
    const labeled = JSON.stringify({ inputs: [{ name: "shelf_count", value: 14, quote: "Shelf count is 14." }],
      quantities: [{ name: "two_rows", expression: "shelf_count + shelf_count" }] });
    const script = scripted(mode ? labeled : librarySolve, [noLookup], () => JSON.stringify({ edits: [] }));
    const { content, events } = await run(t, script.provider, mode, mode ? libraryPrompt + " Shelf count is 14." : libraryPrompt);
    assert.equal(content, libraryDraft);
    const check = events.find(event => event.type === "independent_check")!;
    assert.deepEqual([check.data.lookupMissing, check.data.compared], [true, 0]);
    const packet = JSON.parse(script.audits[0].messages[1].content);
    // By default the audit is still told every solved quantity is unstated; in a single round it is told nothing it does not know.
    if (mode) assert.equal(packet.unstatedQuantities, undefined);
    else assert.ok(Array.isArray(packet.unstatedQuantities) && packet.unstatedQuantities.length > 0);
  }
});
