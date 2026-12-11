import test from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DocdexClient } from "../../docdex/DocdexClient.js";
import { SessionController, type SessionEvent } from "../SessionController.js";
import { orchestrationHash, type ExperimentSwitches, type OrchestrationConfig } from "../../config/OrchestrationConfig.js";
import type { Provider, ProviderRequest, ProviderResponse } from "../../providers/ProviderTypes.js";
import { conflictingEdits, editChangesProtected, unsupportedEdits } from "../AuditGuards.js";
import { checkAnswer } from "../FigureCheck.js";

// Fresh variant written for the experiment switches (a library returns sorter);
// it comes from no benchmark task.

const base: OrchestrationConfig = { schemaVersion: 1, profile: "test", providers: { local: { adapter: "openai-compatible", baseUrl: "http://127.0.0.1:1/v1" } }, models: { model: { provider: "local", catalogId: "test", revision: "1", operations: ["chat.completions"], contextWindow: 32768, maxOutputTokens: 2048, supportsTools: true } }, bindings: { lead: { candidates: ["model"] }, router: { useBinding: "lead" }, reviewer: { useBinding: "lead" } } };
const reply = (content: string, outputTokens = 20): ProviderResponse => ({ message: { role: "assistant", content }, usage: { inputTokens: 300, outputTokens, totalTokens: 300 + outputTokens } });
const configWith = (experiments?: ExperimentSwitches): OrchestrationConfig => {
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", maxModelCalls: 10, maxTotalTokens: 200000, timeoutMs: 1_800_000, ...(experiments ? { experiments } : {}) };
  return config;
};
const fixture = async (t: test.TestContext, provider: Provider, config: OrchestrationConfig, allowWeb = false) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "codali-switch-")));
  const storage = await fs.mkdtemp(path.join(os.tmpdir(), "codali-switch-state-"));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); await fs.rm(storage, { recursive: true, force: true }); });
  const events: SessionEvent[] = [];
  const controller = new SessionController({ workspaceRoot: root, storageRoot: storage, resolved: { config, hash: orchestrationHash(config), source: "test" }, provider, docdex: allowWeb, allowWeb, userInstructionsPath: false, onEvent: e => events.push(e), workingStyle: false });
  return { controller, events };
};

const intervalMethod = "Upload interval equals latency budget divided by window count.";
const prompt = "Design the returns data flow for 18 library branches returning 4,500 items a day (2 kB per scan event), keep 365 days, and show a return on the patron's account within 300 s. Latency budget is 300 seconds. Window count is 5. " + intervalMethod;
const draft = [
  "## Volume", "The 18 branches return 4,500 items a day, which is 250 items per branch per day. Each scan event is 2 kB, so events take 9 MB per day.",
  "## Retention", "Keeping 365 days needs about 3.285 GB on the catalogue server.",
  "## Freshness", "Upload interval is 900 seconds. A return shows on the patron's account within 300 seconds.",
  "## Operations", "Each sorter keeps its scans on local disk, retries the upload after a failure and resumes from the last acknowledged scan. ".repeat(30).trim(),
  "## Summary", "In short: 9 MB of events a day, 3.285 GB a year, across 18 branches. Upload interval = 900 seconds.",
].join("\n\n");
const figures = [
  { claim: "250 items per branch per day", expression: "4500[items/day] / 18[branch]", stated: 250, unit: "items per branch per day" },
  { claim: "events take 9 MB per day", expression: "4500 * 2 / 1000", stated: 9, unit: "MB" },
  { claim: "365 days needs about 3.285 GB", expression: "9 * 365 / 1000", stated: 3.285, unit: "GB" },
];
const target = { requirement: "a return shows on the account within 300 s", relation: "<=", limit: 300, unit: "s" };
const stale = { first: "Upload interval is 900 seconds", second: "A return shows on the patron's account within 300 seconds", why: "a 900 s upload cannot show a return within 300 s" };
const draftCheck = JSON.stringify({ figures, targets: [{ ...target, expression: "900[s]", achievedClaim: "Upload interval is 900 seconds" }], conflicts: [stale] });
const met = { ...target, expression: "60[s]", achievedClaim: "Upload interval is 60 seconds" };
const reviewed = (passages: string[], basis: string) => passages.map((passage, edit) =>
  ({ edit, passage, basis, reason: "Recomputed from the quoted inputs", supported: true, dependents: [] }));
const intervals = ["Upload interval is 60 seconds", "Upload interval = 60 seconds"];
const cleanCheck = JSON.stringify({
  figures: intervals.map(part => ({ claim: part + ".", operands: ["latency_budget", "window_count"], expression: "300[seconds] / 5", unit: "seconds", stated: 60 })),
  methods: [{ name: "upload_interval", statement: intervalMethod }], targets: [met], conflicts: [], editChecks: reviewed(intervals, intervalMethod)
});
const edits = (...list: Array<[string, string]>) => JSON.stringify({ edits: list.map(([find, replace]) => ({ find, replace, reason: "fix" })) });
const bothIntervals = edits(["Upload interval is 900 seconds", "Upload interval is 60 seconds"], ["Upload interval = 900 seconds", "Upload interval = 60 seconds"]);

const uploadSolve = JSON.stringify({ inputs: [
  { name: "latency_budget", value: 300, unit: "seconds", quote: "Latency budget is 300 seconds." },
  { name: "window_count", value: 5, unit: "", quote: "Window count is 5." },
], quantities: [{ name: "upload_interval", expression: "latency_budget / window_count", unit: "seconds" },
  { name: "monitoring_timeout", expression: "upload_interval + upload_interval", unit: "seconds" }] });

/** A provider that answers the draft, the figure checks and the audits from scripts; "fail" makes that request fail. */
const scripted = (checkReplies: string[], auditReplies: string[], initial = draft, solveReply = uploadSolve) => {
  const seen = { checks: 0, audits: 0, solves: 0, other: 0 };
  const provider: Provider = { name: "fixture", supportsToolCalls: true, generate: async (request: ProviderRequest) => {
    const system = request.messages[0]?.content ?? "";
    const next = (list: string[], index: number) => { const value = list[Math.min(index, list.length) - 1]; if (value === "fail") throw new Error("scripted failure"); return reply(value); };
    if (system.startsWith("Check the draft's arithmetic")) return next(checkReplies, ++seen.checks);
    if (/Internal consistency audit/.test(system)) return next(auditReplies, ++seen.audits);
    if (system.startsWith("Solve the quantitative core")) { seen.solves++; return reply(solveReply); }
    seen.other++;
    return reply(initial);
  } };
  return { provider, seen };
};
const types = (events: SessionEvent[], pattern: RegExp) => events.filter(event => pattern.test(event.type)).map(event => event.type);

test("postDraft none delivers the first draft: no solve, no figure check, no audit, no clean-up", async t => {
  const script = scripted([draftCheck], [bothIntervals]);
  const { controller, events } = await fixture(t, script.provider, configWith({ postDraft: "none" }));
  assert.equal((await controller.interact(prompt)).content, draft);
  assert.deepEqual(script.seen, { checks: 0, audits: 0, solves: 0, other: 1 });
  assert.deepEqual(types(events, /figure_check|independent_|consistency_answer_audit|self_correction/), []);
  assert.equal(events.filter(event => event.type === "post_draft_skipped").length, 1);
});

test("draft-only preserves a concise design after an executed calculator call", async t => {
  const config = configWith({ postDraft: "none" });
  config.interaction!.calculator = true;
  const concise = "Choose one shelf with 42 slots. Six rows of seven slots give each label its own position. " +
    "Place the row marker at the entrance and leave a printed copy with the attendant.";
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    calls++;
    if (calls === 1) return { ...reply(""), toolCalls: [{ id: "area", name: "codali", args: { name: "calculate", args: { expression: "6*7" } } }] };
    assert.ok(request.messages.some(message => message.role === "tool" && message.content.includes("42")));
    return reply(concise);
  } }, config);
  assert.equal((await controller.interact("Design a label shelf with 6 rows of 7 slots. Show the capacity.")).content, concise);
  assert.equal(calls, 2);
  assert.deepEqual(types(events, /^post_draft_skipped$|^calculation_answer_audit/), ["post_draft_skipped"]);
});

test("postDraft none still completes an answer cut at an output limit", async t => {
  const head = `${draft}\n\n## Fencing\nThe upload token check is:\n\`\`\`ts\nconst epoch = sorter.`, tail = "epoch + 1;\n```\nA stale sorter is rejected by that comparison.";
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return reply(head);
    assert.match(request.messages[0].content, /Write only the continuation/);
    return reply(tail);
  } }, configWith({ postDraft: "none" }));
  assert.equal((await controller.interact(prompt)).content, head + tail);
  assert.equal(calls, 2);
  assert.equal(events.filter(event => event.type === "answer_continued").length, 1);
});

test("postDraft single runs one audit round and keeps edits a scoped re-check clears", async t => {
  const script = scripted([draftCheck, cleanCheck], [bothIntervals]);
  const { controller, events } = await fixture(t, script.provider, configWith({ postDraft: "single" }));
  const answer = (await controller.interact(prompt)).content;
  assert.match(answer, /Upload interval is 60 seconds/); assert.match(answer, /Upload interval = 60 seconds/);
  assert.doesNotMatch(answer, /900 seconds/);
  assert.equal(script.seen.audits, 1); assert.equal(script.seen.checks, 2); assert.equal(script.seen.solves, 1);
  const audit = events.find(event => event.type === "consistency_answer_audit")!;
  assert.deepEqual([audit.data.mode, audit.data.edits, audit.data.revertedEdits, audit.data.rechecked, audit.data.reviewPasses], ["edits", 2, 0, true, 1]);
  const recheck = events.filter(event => event.type === "figure_check")[1];
  assert.equal(recheck.data.focused, true, "the re-check did not extract the whole answer again");
});

test("postDraft single never starts a second round; the same script under full does", async t => {
  // The first audit fixes the target and leaves the summary's old interval: one issue fewer, one still open.
  const partial = edits(["Upload interval is 900 seconds", "Upload interval is 60 seconds"]);
  const stillOpen = JSON.stringify({ figures, targets: [met], conflicts: [{ first: "Upload interval = 900 seconds", second: "A return shows on the patron's account within 300 seconds", why: "the summary still states the old interval" }] });
  const run = async (experiments?: ExperimentSwitches) => {
    const script = scripted([draftCheck, stillOpen, cleanCheck], [partial, edits(["Upload interval = 900 seconds", "Upload interval = 60 seconds"])]);
    const { controller, events } = await fixture(t, script.provider, configWith(experiments));
    return { answer: (await controller.interact(prompt)).content, script, events };
  };
  const full = await run();
  assert.equal(full.script.seen.audits, 2);
  assert.doesNotMatch(full.answer, /900 seconds/);
  const single = await run({ postDraft: "single" });
  assert.equal(single.script.seen.audits, 1);
  assert.equal(single.script.seen.checks, 2);
  assert.equal(single.answer, draft);
  assert.equal(single.events.filter(event => event.type === "consistency_answer_audit_rejected").length, 1);
});

test("postDraft single undoes an edit that leaves the answer contradicting itself", async t => {
  // The audit corrects the interval in one place; the re-check pairs the new statement with the old one in the summary.
  const half = edits(["Upload interval is 900 seconds", "Upload interval is 60 seconds"]);
  const contradiction = JSON.stringify({ ...JSON.parse(cleanCheck), editChecks: reviewed([intervals[0]], "within 300 s. Latency budget is 300 seconds. Window count is 5."), conflicts: [{ first: "Upload interval is 60 seconds", second: "Upload interval = 900 seconds", why: "two upload intervals" }] });
  const script = scripted([draftCheck, contradiction], [half]);
  const { controller, events } = await fixture(t, script.provider, configWith({ postDraft: "single" }));
  assert.equal((await controller.interact(prompt)).content, draft);
  assert.ok(events.some(event => event.type === "consistency_answer_audit_rejected"));
});

test("postDraft single keeps the draft when the revision is a rewrite or was not re-checked", async t => {
  const rewrite = draft.replace("Upload interval is 900 seconds", "Upload interval is 60 seconds").replace("Upload interval = 900 seconds", "Upload interval = 60 seconds");
  for (const [reason, checks, audits] of [["revision_not_scoped", [draftCheck, cleanCheck], [rewrite]], ["revision_not_rechecked", [draftCheck, "fail"], [bothIntervals]]] as const) {
    const script = scripted([...checks], [...audits]);
    const { controller, events } = await fixture(t, script.provider, configWith({ postDraft: "single" }));
    assert.equal((await controller.interact(prompt)).content, draft, reason);
    assert.deepEqual(events.filter(event => event.type === "consistency_answer_audit_rejected").map(event => event.data.reason), [reason]);
    assert.equal(script.seen.audits, 1);
    assert.equal(script.seen.checks, reason === "revision_not_scoped" ? 1 : 2, "a rewrite is refused before any second extraction");
  }
});

test("an edit is tied to a contradiction only by text it wrote", () => {
  const before = "The pump runs at 40 l/min. Later: the pump's 40 l/min fills the tank in 5 minutes.";
  const edit = { find: "runs at 40 l/min", replace: "runs at 60 l/min" }, other = { find: "5 minutes", replace: "5 minutes exactly" };
  const check = (conflicts: Array<{ first: string; second: string; why: string }>) => ({ figures: [], targets: [], conflicts });
  // One side is the edit's own text: that edit is the culprit, the unrelated edit is not.
  assert.deepEqual(conflictingEdits(check([{ first: "The pump runs at 60 l/min", second: "the pump's 40 l/min fills the tank", why: "two rates" }]), before, [edit, other]), { revert: [edit], unattributed: false });
  // Both sides were already in the answer: nothing an edit did.
  assert.deepEqual(conflictingEdits(check([{ first: "The pump runs at 40 l/min", second: "fills the tank in 5 minutes", why: "old" }]), before, [edit, other]), { revert: [], unattributed: false });
  // A new statement no edit wrote in that form: the culprit cannot be named.
  assert.deepEqual(conflictingEdits(check([{ first: "the tank fills in 3 minutes", second: "fills the tank in 5 minutes", why: "new" }]), before, [edit]), { revert: [], unattributed: true });
});

test("postDraft single protects a confirmed figure only in its own passage; the same number elsewhere can be corrected", async t => {
  // 250 is confirmed as items per branch; the staffing line uses 250 for something else.
  const staffing = "## Staffing\n\nSorting time is 250 minutes. One sorter covers it.";
  const longDraft = `${draft}\n\nEach item takes 1.5 minutes to sort.\n\n${staffing}`;
  const fix = edits(["Sorting time is 250 minutes", "Sorting time is 375 minutes"]);
  const after = JSON.stringify({ figures: [], targets: [], conflicts: [], editChecks: reviewed(["Sorting time is 375 minutes"], "Sorting time is 375 minutes.") });
  const run = async (experiments?: ExperimentSwitches) => {
    let checks = 0;
    const provider: Provider = { name: "fixture", supportsToolCalls: true, generate: async (request: ProviderRequest) => {
      const system = request.messages[0]?.content ?? "";
      if (system.startsWith("Check the draft's arithmetic")) return reply(++checks === 1 ? draftCheck : after);
      if (/Internal consistency audit/.test(system)) return reply(fix);
      if (system.startsWith("Solve the quantitative core")) return reply(JSON.stringify({ ...JSON.parse(uploadSolve), readbacks: ["Sorting time is 375 minutes."] }));
      return reply(longDraft);
    } };
    const { controller, events } = await fixture(t, provider, configWith(experiments));
    return { answer: (await controller.interact(prompt + " Sorting time is 375 minutes.")).content, audit: events.find(event => event.type === "consistency_answer_audit")! };
  };
  const full = await run();
  assert.match(full.answer, /Sorting time is 250 minutes/);
  assert.deepEqual([full.audit.data.edits, full.audit.data.refusedEdits], [0, 1]);
  const single = await run({ postDraft: "single" });
  assert.match(single.answer, /Sorting time is 375 minutes/); assert.match(single.answer, /250 items per branch per day/);
  assert.deepEqual([single.audit.data.edits, single.audit.data.refusedEdits, single.audit.data.revertedEdits], [1, 0, 0]);
});

test("postDraft single undoes an edit whose new number the re-check does not support, however the number is written", async t => {
  // One new count is wrong. A partial rollback would yield a different, unchecked answer.
  const wrong = edits(["needs about 3.285 GB on the catalogue server.", "needs about 3.285 GB on the catalogue server, for 27.4 M scan events."], ["Upload interval is 900 seconds", "Upload interval is 60 seconds"], ["Upload interval = 900 seconds", "Upload interval = 60 seconds"]);
  const flagged = JSON.stringify({ editChecks: reviewed(JSON.parse(wrong).edits.map((entry: { replace: string }) => entry.replace), "within 300 s. Latency budget is 300 seconds. Window count is 5."), figures: [{ claim: "for 27.4 M scan events", expression: "4500 * 365", stated: 27400000, unit: "" }], targets: [met], conflicts: [] });
  const script = scripted([draftCheck, flagged], [wrong]);
  const { controller, events } = await fixture(t, script.provider, configWith({ postDraft: "single" }));
  const answer = (await controller.interact(prompt)).content;
  assert.doesNotMatch(answer, /27\.4 M/); assert.match(answer, /3\.285 GB on the catalogue server\./);
  assert.equal(answer, draft);
  assert.ok(events.some(event => event.type === "consistency_answer_audit_rejected"));
});

test("claim-scoped protection and unsupported edits are decided by passage", () => {
  const text = "Shortfall is 12.5x today. Stewards needed at full use: 12.5 -> 13 FTE. The hall holds 480 seats.";
  const confirmed = checkAnswer(JSON.stringify({ figures: [{ claim: "Shortfall is 12.5x today", expression: "25 / 2", stated: 12.5, unit: "" }], targets: [], conflicts: [] }), text, "").figures;
  const row = { find: "Stewards needed at full use: 12.5 -> 13 FTE", replace: "Stewards needed at full use: 75 FTE" };
  const own = { find: "Shortfall is 12.5x today", replace: "Shortfall is 9x today" };
  // By value the staffing row cannot be corrected; by passage it can, and the figure's own claim still cannot.
  assert.equal(editChangesProtected(row, confirmed), "confirmed_figure:12.5");
  assert.equal(editChangesProtected(row, confirmed, { text }), undefined);
  assert.equal(editChangesProtected(own, confirmed, { text }), "confirmed_figure:12.5");
  // An edit that starts inside the claim touches it.
  assert.equal(editChangesProtected({ find: "12.5x today. Stewards", replace: "9x today. Stewards" }, confirmed, { text }), "confirmed_figure:12.5");
  // A claim the text does not hold in those words falls back to protection by value.
  assert.equal(editChangesProtected(row, confirmed.map(figure => ({ ...figure, claim: "the shortfall factor is 12.5" })), { text }), "confirmed_figure:12.5");

  const wrote = { find: "The hall holds 480 seats.", replace: "The hall holds 480 seats, or 18.0 M seat-hours over 8,760 hours a year." };
  const other = { find: "13 FTE", replace: "13 FTE (rounded up)" };
  const before = text, revised = text.replace(wrote.find, wrote.replace).replace(other.find, other.replace);
  const recheck = (figures: unknown[]) => checkAnswer(JSON.stringify({ figures, targets: [], conflicts: [] }), revised, "");
  const claim = "or 18.0 M seat-hours over 8,760 hours a year";
  // Flagged well beyond noise, in text the edit wrote, with a number the edit added: undone. The unrelated edit is not.
  const flaggedCheck = recheck([{ claim, expression: "480 * 8760", stated: 18000000, unit: "" }]);
  assert.deepEqual([flaggedCheck.figures[0].matches, flaggedCheck.figures[0].suspect, flaggedCheck.figures[0].error], [false, undefined, undefined]);
  assert.deepEqual(unsupportedEdits(flaggedCheck, before, [wrote, other]), [wrote]);
  // The calculator could not evaluate the new figure at all: also undone.
  const unevaluated = recheck([{ claim, expression: "480 seats times hours", stated: 18000000, unit: "" }]);
  assert.ok(unevaluated.figures[0].error);
  assert.deepEqual(unsupportedEdits(unevaluated, before, [wrote, other]), [wrote]);
  // Confirmed: kept.
  assert.deepEqual(unsupportedEdits(recheck([{ claim, expression: "480 * 8760 * 4.2808", stated: 18000000, unit: "" }]), before, [wrote]), []);
  // A flagged figure whose passage was already in the answer is not the edit's doing.
  assert.deepEqual(unsupportedEdits(recheck([{ claim: "Shortfall is 12.5x today", expression: "30 / 2", stated: 12.5, unit: "" }]), before, [wrote, other]), []);
  // A reworded passage that keeps its number adds no figure.
  assert.deepEqual(unsupportedEdits(recheck([{ claim: "13 FTE (rounded up)", expression: "12.5 * 2", stated: 13, unit: "" }]), before, [other]), []);
});

test("single-round review withholds faulty draft receipts and uncertain named lookups", async t => {
  const text = draft + "\nLatency is 80 ms. Cost is 99 credits. The queue takes 700 s. Capacity is 96 tiles.";
  const solution = { readbacks: ["Capacity is 96 tiles."], inputs: [{ name: "delay", value: 80, unit: "ms", quote: "80 ms" }],
    quantities: [
      { name: "latency", meaning: "buffer latency", expression: "delay * 2", unit: "ms" },
      { name: "another", meaning: "another duration", expression: "delay * 3", unit: "ms" },
      { name: "broken", meaning: "count from a time", expression: "delay", unit: "tiles" },
    ] };
  const bad = { figures: [
    { claim: "Latency is 80 ms", stated: 80, expression: "80", unit: "ms" },
    { claim: "Cost is 99 credits", stated: 99, expression: "missing / 2", unit: "credits" },
    { claim: "The queue takes 700 s", stated: 700, expression: "7[ms] * 100", unit: "s" },
    { claim: "Capacity is 96 tiles", stated: 96, expression: "12[tiles] * 8", unit: "tiles" },
  ], targets: [{ ...target, expression: "900", achievedClaim: "Latency is 80 ms" }], conflicts: [],
    quantities: [{ name: "latency", stated: 80, unit: "", claim: "Latency is 80 ms" }] };
  let audited = false;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    const system = request.messages[0].content;
    if (system.startsWith("Solve the quantitative core")) return reply(JSON.stringify(solution));
    if (system.startsWith("Check the draft's arithmetic")) return reply(JSON.stringify(bad));
    if (system.includes("Internal consistency audit")) {
      audited = true;
      const packet = JSON.parse(request.messages[1].content);
      assert.equal(packet.verifiedFigures, undefined);
      for (const key of ["targetChecks", "independentChecks", "unstatedQuantities", "figureChecks"]) assert.equal(packet[key], undefined);
      return reply(edits());
    }
    return reply(text);
  } }, configWith({ postDraft: "single" }));
  assert.equal((await controller.interact(prompt + " Allow 80 ms. Use 12 tiles in each of 8 rows. Capacity is 96 tiles.")).content, text);
  assert.ok(audited);
  const comparison = events.find(event => event.type === "independent_check")!;
  assert.deepEqual([comparison.data.compared, comparison.data.uncheckedQuantities], [0, 3]);
});

test("single-round review repairs an omitted per-pass delay and the batch total that uses it", async t => {
  const passMethod = "Pass time equals wait plus count times mark.", batchMethod = "Batch time equals passes times pass time.";
  const requestText = "Design the marking workflow. Passes is 4. Wait is 11 s. Count is 5. Mark is 3 s. Report pass time and batch time. " + passMethod + " " + batchMethod;
  const first = "Pass time is 15 s.", second = "Batch time is 60 s.";
  const corrected = ["Pass time is 26 s.", "Batch time is 104 s."];
  const text = [requestText, first, second, "Two batches contain 8 passes.", "Record 2 identifiers per row.", "## Operations", "Log the pass identifier at intake and acknowledge the last completed label before retrying. ".repeat(37)].join("\n").trim();
  const inputs = [["passes", 4, "", "Passes is 4."], ["wait", 11, "s", "Wait is 11 s."], ["count", 5, "", "Count is 5."], ["mark", 3, "s", "Mark is 3 s."], ["other_time", 26, "s", "Other time is 26 s."]].map(([name, value, unit, quote]) => ({ name, value, unit, quote }));
  for (const use of ["expanded", "chained", "circular", "unrelated"] as const) {
    let checks = 0;
    const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
      const system = request.messages[0].content;
      if (system.startsWith("Solve the quantitative core")) return reply(JSON.stringify({ inputs, quantities: [{ name: "pass_time", meaning: "full pass duration", expression: "wait + count * mark", unit: "s" }, { name: "batch_time", expression: "passes * pass_time", unit: "s" }] }));
      if (system.startsWith("Check the draft's arithmetic")) {
        const revised = ++checks > 1;
        return reply(JSON.stringify({ figures: [
          { claim: revised ? corrected[0] : first, operands: ["wait", "count", "mark"], expression: revised ? "11[s] + 5 * 3[s]" : "5 * 3[s]", stated: revised ? 26 : 15, unit: "s" },
          { claim: revised ? corrected[1] : second, operands: use === "expanded" ? ["passes", "wait", "count", "mark"] : ["passes", use === "circular" ? "batch_time" : use === "unrelated" ? "other_time" : "pass_time"], expression: revised ? (use === "expanded" ? "4 * (11[s] + 5 * 3[s])" : "4 * 26[s]") : "4 * 15[s]", stated: revised ? 104 : 60, unit: "s" },
          ...(!revised ? [{ claim: "Two batches contain 8 passes.", expression: "4[passes] + 4[passes]", stated: 8, unit: "passes" }] : []),
         ], targets: [], conflicts: [], ...(revised ? { methods: [{ name: "pass_time", statement: passMethod }, { name: "batch_time", statement: batchMethod }], editChecks: reviewed(corrected, passMethod).map((row, i) => ({ ...row, basis: i === 0 ? passMethod : batchMethod })) } : {}), quantities: [{ name: "pass_time", claim: first, stated: 15, unit: "s" }] }));
      }
      if (system.includes("Internal consistency audit")) {
        const packet = JSON.parse(request.messages[1].content);
        const missed = packet.unusedInputs?.some((item: { name: string }) => item.name === "wait");
        return reply(missed ? edits([first, corrected[0]], [second, corrected[1]]) : edits());
      }
      return reply(text);
    } }, configWith({ postDraft: "single" }));
    assert.equal((await controller.interact(requestText + (use === "unrelated" ? " Other time is 26 s." : ""))).content, use === "chained" || use === "expanded" ? text.replace(first, corrected[0]).replace(second, corrected[1]) : text, use);
    assert.equal(events.find(event => event.type === "independent_check")?.data.compared, 1);
    assert.equal(checks, 2);
  }
});

test("single mode skips a rewrite and the cleanup writer when the prior check is missing or unusable", async t => {
  const withResidue = draft + "\nWait — let me recompute the interval before deciding.";
  const rewrite = withResidue.replace("900 seconds", "60 seconds");
  for (const prior of ["fail", "{}", JSON.stringify({ figures: [], conflicts: [] }), JSON.stringify({ figures: [{ claim: intervals[0], expression: "not arithmetic", stated: 60 }], conflicts: [] })]) {
    const script = scripted([prior, cleanCheck], [rewrite], withResidue);
    const { controller, events } = await fixture(t, script.provider, configWith({ postDraft: "single" }));
    assert.equal((await controller.interact(prompt)).content, withResidue);
    assert.deepEqual(script.seen, { checks: 1, audits: 0, solves: 1, other: 1 });
    assert.equal(events.find(event => event.type === "consistency_answer_audit_skipped")?.data.reason, "missing_usable_draft_check");
  }
});

test("single mode rejects missing per-edit or arithmetic coverage, including an unrelated matching quantity", async t => {
  const clean = JSON.parse(cleanCheck);
  for (const [reason, result] of [
    ["incomplete_edit_check", { figures: [], conflicts: [] }],
    ["incomplete_edit_check", { ...clean, editChecks: clean.editChecks.slice(0, 1) }],
    ["unchecked_changed_value", { ...clean, figures: clean.figures.slice(0, 1) }],
    ["unchecked_changed_value", { ...clean, figures: [{ claim: "60 seconds", expression: "300[seconds] / 5", stated: 60, unit: "seconds" }] }],
    ["unanchored_basis", { ...clean, editChecks: reviewed(intervals, "an invented supporting passage") }],
  ] as const) {
    const script = scripted([draftCheck, JSON.stringify(result)], [bothIntervals]);
    const { controller, events } = await fixture(t, script.provider, configWith({ postDraft: "single" }));
    assert.equal((await controller.interact(prompt)).content, draft);
    assert.equal(events.find(event => event.type === "consistency_answer_audit_rejected")?.data.reason, reason);
    assert.deepEqual([script.seen.checks, script.seen.audits], [2, 1]);
  }
});

test("single mode rechecks the downstream calculation even when its text did not change", async t => {
  const consequence = "The monitoring timeout is 1800 seconds.";
  const initial = draft + "\n" + consequence;
  const before = JSON.stringify({ ...JSON.parse(draftCheck), figures: [...figures, { claim: consequence, expression: "900[seconds] + 900[seconds]", stated: 1800, unit: "seconds" }] });
  const clean = JSON.parse(cleanCheck);
  const script = scripted([before, cleanCheck], [bothIntervals], initial);
  const { controller, events } = await fixture(t, script.provider, configWith({ postDraft: "single" }));
  assert.equal((await controller.interact(prompt)).content, initial);
  assert.equal(events.find(event => event.type === "consistency_answer_audit_rejected")?.data.reason, "unchecked_dependency");

  const reported = { ...clean, figures: [...clean.figures, { claim: consequence, expression: "60[seconds] + 60[seconds]", stated: 1800, unit: "seconds" }] };
  const retry = scripted([before, JSON.stringify(reported)], [bothIntervals], initial);
  const failed = await fixture(t, retry.provider, configWith({ postDraft: "single" }));
  assert.equal((await failed.controller.interact(prompt)).content, initial);
  assert.equal(failed.events.find(event => event.type === "consistency_answer_audit_rejected")?.data.reason, "unsupported_figure");
});

test("single mode declines an extra unsupported assertion in a checked numeric passage", async t => {
  const extra = intervals[0] + " and the service never loses power";
  const changes = edits(["Upload interval is 900 seconds", extra], ["Upload interval = 900 seconds", intervals[1]]);
  const after = { ...JSON.parse(cleanCheck), editChecks: reviewed([extra, intervals[1]], "within 300 s. Latency budget is 300 seconds. Window count is 5.") };
  const script = scripted([draftCheck, JSON.stringify(after)], [changes]);
  const { controller, events } = await fixture(t, script.provider, configWith({ postDraft: "single" }));
  assert.equal((await controller.interact(prompt)).content, draft);
  assert.ok(events.some(event => event.type === "consistency_answer_audit_rejected"));
});

test("a false target and a missing unit cannot authorize an invented numeric threshold", async t => {
  const text = draft + "\nRetain the manifest for 77 hours.";
  const find = "Retain the manifest for 77 hours.", replace = "Retain the manifest for 120 hours.";
  const requestText = prompt + " Budget 120 labels for each shelf.";
  // The extraction reused an unrelated count as the requested retention time.
  const falseTarget = { ...target, requirement: "retain for at least 120 hours", limit: 120, relation: ">=", unit: "hours", expression: "77", achievedClaim: find };
  const prior = JSON.stringify({ ...JSON.parse(draftCheck), targets: [falseTarget] });
  const after = JSON.stringify({ figures: [{ claim: replace, stated: 120, expression: "120", unit: "hours" }], conflicts: [], editChecks: reviewed([replace], "Budget 120 labels for each shelf.") });
  const script = scripted([prior, after], [edits([find, replace])], text);
  const { controller, events } = await fixture(t, script.provider, configWith({ postDraft: "single" }));
  assert.equal((await controller.interact(requestText)).content, text);
  assert.ok(events.some(event => event.type === "consistency_answer_audit_rejected"));
});

test("a failed edit takes its dependent edit with it and the delivered draft bypasses cleanup", async t => {
  const first = "Polling takes 90 s.", second = "Two polls take 180 s.";
  const passages = ["Polling takes 45 s.", "Two polls take 90 s."];
  const withResidue = [draft, first, second, "Wait — let me recompute the polling interval."].join("\n");
  const changed = edits([first, passages[0]], [second, passages[1]]);
  const evidence = {
    figures: [
      { claim: passages[0], expression: "180[s] / 3", stated: 45, unit: "s" },
      { claim: passages[1], expression: "45[s] + 45[s]", stated: 90, unit: "s" },
    ], conflicts: [], editChecks: reviewed(passages, "The polling schedule allocates 180 s for 3 operations with 45 s for measurement.")
  };
  const script = scripted([draftCheck, JSON.stringify(evidence)], [changed], withResidue);
  const { controller, events } = await fixture(t, script.provider, configWith({ postDraft: "single" }));
  const question = prompt + " " + evidence.editChecks[0].basis;
  assert.equal((await controller.interact(question)).content, withResidue);
  assert.equal(events.find(event => event.type === "consistency_answer_audit_rejected")?.data.reason, "unsupported_figure");
  assert.equal(script.seen.other, 1);
  assert.deepEqual(types(events, /self_correction/), []);
});

test("design arms do not reopen a completed numeric draft for another tool round", async t => {
  const question = "Design a test for an entry counter. Simulate arrivals of 3, 4, 6 and 8 passengers and return JSON with the final passenger count.";
  const first = '{"passengers":12}', settled = '{"passengers":21}';
  for (const postDraft of ["full", "none", "single"] as const) {
    const config = configWith({ postDraft });
    Object.assign(config.interaction!, { strategy: "gateway", calculator: true, toolExposure: "native", toolSelection: "progressive", initialTools: ["calculate"] });
    let calls = 0;
    const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
      if (request.messages[0].content.startsWith("Solve the quantitative core")) return reply("independent solve unavailable");
      if (++calls === 1) return reply(first);
      if (calls === 2) return { ...reply(""), toolCalls: [{ id: "count", name: "calculate", args: { expression: "3+4+6+8" } }] };
      return reply(settled);
    } }, config);
    assert.equal((await controller.interact(question)).content, postDraft === "full" ? settled : first);
    const reconciled = events.filter(event => event.type === "numeric_reconcile_requested");
    if (postDraft === "full") assert.ok(reconciled.some(event => event.data.reason === "computation_without_execution"));
    else { assert.equal(calls, 1); assert.deepEqual(reconciled, []); }
  }
});

test("a turn deadline during the scoped recheck delivers the completed design draft", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const config = configWith({ postDraft: "single" });
  let checks = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    const system = request.messages[0].content;
    if (system.startsWith("Solve the quantitative core")) return reply(uploadSolve);
    if (system.includes("Internal consistency audit")) return reply(bothIntervals);
    if (system.startsWith("Check the draft's arithmetic")) {
      if (++checks === 1) return reply(draftCheck);
      t.mock.timers.tick(config.interaction!.timeoutMs! + 1);
      request.signal!.throwIfAborted();
      return reply(cleanCheck);
    }
    return reply(draft);
  } }, config);
  assert.equal((await controller.interact(prompt)).content, draft);
  assert.equal(checks, 2);
  assert.equal(events.find(event => event.type === "design_draft_delivered")?.data.reason, "turn_time_limit");
});

test("stipulated edits bind the entire assertion with its original subject and polarity", async t => {
  for (const [before, find, replace, basis, accepted] of [
    ["Key rotation is every 24 hours.", "every 24 hours", "every 12 hours", "Inspect the label printer every 12 hours.", false],
    ["Staff should describe power interruptions to customers.", "describe power interruptions to customers", "promise uninterrupted power to customers", "Under no circumstances promise uninterrupted power to customers.", false],
    ["Archive key interval is 24 hours.", "24 hours", "12 hours", "Archive key interval is 12 hours.", true],
  ] as const) {
    const initial = draft + "\n" + before;
    const report = JSON.stringify({ figures: [], conflicts: [], editChecks: reviewed([replace], basis) });
    const script = scripted([draftCheck, report], [edits([find, replace])], initial, JSON.stringify({ ...JSON.parse(uploadSolve), readbacks: [basis] }));
    const { controller } = await fixture(t, script.provider, configWith({ postDraft: "single" }));
    assert.equal((await controller.interact(prompt + " " + basis)).content, accepted ? initial.replace(find, replace) : initial);
  }
});

test("single independently checks repeated interval claims and keeps other equal-valued fields separate", async t => {
  const partial = edits(["Upload interval is 900 seconds", intervals[0]]);
  const clean = JSON.parse(cleanCheck);
  const result = { ...clean, figures: [clean.figures[0]], editChecks: [clean.editChecks[0]] };
  for (const [initial, accepted] of [[draft, false], [draft.replace("Upload interval = 900 seconds", "Archive interval = 900 seconds"), true]] as const) {
    const script = scripted([draftCheck, JSON.stringify(result)], [partial], initial);
    const { controller } = await fixture(t, script.provider, configWith({ postDraft: "single" }));
    assert.equal((await controller.interact(prompt)).content, accepted ? initial.replace("Upload interval is 900 seconds", intervals[0]) : initial);
  }
});

test("a readback cannot relabel another input or manufacture a derivation by multiplying by one", async t => {
  const after = JSON.parse(cleanCheck);
  after.figures = intervals.map(part => ({ claim: part + ".", stated: 60, unit: "seconds", expression: "60[seconds] * 1", operands: ["labels", "one"] }));
  const script = scripted([draftCheck, JSON.stringify(after)], [bothIntervals]);
  const { controller } = await fixture(t, script.provider, configWith({ postDraft: "single" }));
  assert.equal((await controller.interact(prompt + " Labels is 60 labels. One is 1.")).content, draft);
});

test("the scoped check cannot clear a stale prose summary or a dependent by quoting a different value", async t => {
  const partial = edits(["Upload interval is 900 seconds", intervals[0]]);
  const clean = JSON.parse(cleanCheck);
  const titleAndSummary = draft.replace("Upload interval = 900 seconds", "In summary, uploads run every 900 seconds");
  const partialProof = { ...clean, figures: [clean.figures[0]], editChecks: [clean.editChecks[0]] };
  const one = scripted([draftCheck, JSON.stringify(partialProof)], [partial], titleAndSummary);
  const first = await fixture(t, one.provider, configWith({ postDraft: "single" }));
  assert.equal((await first.controller.interact(prompt)).content, titleAndSummary);
  assert.equal(first.events.find(e => e.type === "consistency_answer_audit_rejected")?.data.reason, "unresolved_occurrence");

  const dependent = "Monitoring timeout is 1800 seconds.";
  const original = draft + "\n" + dependent;
  const candidate = original.replace("Upload interval is 900 seconds", intervals[0]).replace("Upload interval = 900 seconds", intervals[1]);
  const wrongReceipt = { ...clean.figures[0], claim: candidate.slice(candidate.indexOf(intervals[1])) };
  const two = scripted([draftCheck, JSON.stringify({ ...clean, figures: [...clean.figures, wrongReceipt] })], [bothIntervals], original);
  const second = await fixture(t, two.provider, configWith({ postDraft: "single" }));
  assert.equal((await second.controller.interact(prompt)).content, original);
  assert.equal(second.events.find(e => e.type === "consistency_answer_audit_rejected")?.data.reason, "unchecked_dependency");
});

test("design arm selection survives source evidence, qualitative prose, code examples and scalar JSON output", async t => {
  const rule = "Archive policy is offline.";
  const question = "Consult the notice and design the archive. " + rule;
  t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
  t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
  let searches = 0;
  t.mock.method(DocdexClient.prototype, "webResearch", async () => {
    searches++;
    return { pages: [{ url: "https://archives.example/notice", content: "The archive accepts daily attachments." }] };
  });
  for (const format of ["prose", "code-example", "json"] as const) for (const mode of ["none", "single"] as const) {
    const old = format === "json" ? '"archivePolicy":"online"' : "Archive policy is online.";
    const next = format === "json" ? '"archivePolicy":"offline"' : rule;
    const initial = format === "json" ? '{' + old + ',"approved":true}' : old + "\nReference: [manual](https://archive.example/unseen)." + (format === "code-example" ? "\n\n```js\nexport function close() { return true; }\n```" : "\n\nWait — let me recompute the order.");
    const cfg = configWith({ postDraft: mode });
    let drafted = false, solves = 0, checks = 0, audits = 0;
    const before = searches;
    const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
      const system = request.messages[0].content;
      if (system.startsWith("Solve the quantitative core")) { solves++; return reply(JSON.stringify({ inputs: [], quantities: [], readbacks: [rule] })); }
      if (system.startsWith("Check the draft's arithmetic")) {
        return reply(JSON.stringify(++checks === 1 ? { figures: [], conflicts: [], readbacks: [old] }
          : { figures: [], conflicts: [], editChecks: reviewed([next], rule) }));
      }
      if (system.includes("Internal consistency audit")) { audits++; return reply(edits([old, next])); }
      if (!drafted) { drafted = true; return { ...reply(""), toolCalls: [{ id: "notice", name: "codali", args: { name: "docdex_web_research", args: { query: "archive notice" } } }] }; }
      return reply(initial);
    } }, cfg, true);
    assert.equal((await controller.interact(question + (format === "json" ? " Return JSON only." : ""))).content, mode === "single" ? initial.replace(old, next) : initial, format + mode);
    const delivered = mode === "single" ? initial.replace(old, next) : initial;
    const sha = (value: string) => createHash("sha256").update(value).digest("hex");
    assert.deepEqual(events.find(e => e.type === "design_answer_delivered")?.data, { arm: mode, draftSha256: sha(initial), answerSha256: sha(delivered) });
    if (format !== "json") assert.ok(events.some(e => e.type === "citation_check" && Number(e.data.unretrieved) > 0));
    assert.equal(searches - before, 1);
    assert.ok(events.some(event => event.type === "research_evidence"));
    assert.deepEqual([solves, checks, audits], mode === "single" ? [1, 2, 1] : [0, 0, 0]);
    assert.deepEqual(types(events, /^research_answer_audit|^self_correction_fix/), []);
  }
});

test("an unavailable or empty independent solve retains the draft before any edits", async t => {
  for (const solve of ["not a solve", '{"inputs":[],"quantities":[]}', '{"inputs":[],"quantities":[],"readbacks":["invented requirement"]}']) {
    const script = scripted([draftCheck, cleanCheck], [bothIntervals], draft, solve);
    const { controller, events } = await fixture(t, script.provider, configWith({ postDraft: "single" }));
    assert.equal((await controller.interact(prompt)).content, draft);
    assert.deepEqual([script.seen.solves, script.seen.checks, script.seen.audits], [1, 0, 0]);
    assert.equal(events.find(e => e.type === "consistency_answer_audit_skipped")?.data.reason, "missing_independent_solve");
  }
});

test("a computed field cannot override a contrary named stipulation", async t => {
  const script = scripted([draftCheck, cleanCheck], [bothIntervals]);
  const { controller, events } = await fixture(t, script.provider, configWith({ postDraft: "single" }));
  assert.equal((await controller.interact(prompt + " Upload interval is 900 seconds.")).content, draft);
  assert.equal(events.find(e => e.type === "consistency_answer_audit_rejected")?.data.reason, "request_disagrees");
});

test("the initial check can identify a downstream field missing from the blind solve", async t => {
  const line = "Monitoring timeout is 1800 seconds.";
  const initial = draft + "\n" + line;
  const prior = JSON.parse(draftCheck);
  prior.figures.push({ claim: line, expression: "900[seconds] + 900[seconds]", operands: ["upload_interval", "upload_interval"], stated: 1800, unit: "seconds" });
  const solve = JSON.parse(uploadSolve);
  solve.quantities = solve.quantities.filter((q: { name: string }) => q.name !== "monitoring_timeout");
  const script = scripted([JSON.stringify(prior), cleanCheck], [bothIntervals], initial, JSON.stringify(solve));
  const { controller, events } = await fixture(t, script.provider, configWith({ postDraft: "single" }));
  assert.equal((await controller.interact(prompt)).content, initial);
  assert.equal(events.find(e => e.type === "consistency_answer_audit_rejected")?.data.reason, "unchecked_dependency");
});

test("a bounded design keeps the deliverable draft and fails explicitly when neither answer fits", async t => {
  const first = "Mode is off.", rule = "Mode is awaiting supervisor approval.";
  for (const [arm, limit] of [["none", 3], ["single", 3], ["none", 2], ["single", 2]] as const) {
    let drafts = 0, repairs = 0;
    const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
      const system = request.messages[0].content;
      if (system.startsWith("Solve the quantitative core")) return reply(JSON.stringify({ inputs: [], quantities: [], readbacks: [rule] }));
      if (system.includes("Internal consistency audit")) return reply(edits([first, rule]));
      if (system.startsWith("Check the draft's arithmetic")) return reply(JSON.stringify({ figures: [], conflicts: [], readbacks: [first], editChecks: reviewed([rule], rule) }));
      if (system.includes("presentation violations")) { repairs++; return reply("Other answer."); }
      drafts++;
      return { ...reply(""), toolCalls: [{ id: "finish", name: "codali", args: { name: "final_answer", args: { text: first, output: { format: "text", requiredKeys: [], minWords: null, maxWords: limit } } } }] };
    } }, configWith({ postDraft: arm }));
    const pending = controller.interact("Design the handoff. " + rule);
    if (limit === 3) assert.equal((await pending).content, first);
    else { await assert.rejects(pending, /No completed design answer meets/); assert.ok(events.some(e => e.type === "design_delivery_failed")); }
    if (arm === "single") assert.ok(events.some(e => e.type === "consistency_answer_audit_rejected" && e.data.reason === "revision_output_contract"));
    assert.deepEqual([drafts, repairs], [1, 0]);
  }
});

test("a scoped recheck must resolve each surviving prose occurrence against its subject", async t => {
  const partial = edits(["Upload interval is 900 seconds", intervals[0]]);
  const base = JSON.parse(cleanCheck);
  for (const [passage, disposition, accepted] of [
    ["Summary: uploads run every 900 seconds.", "omit", false],
    ["Summary: uploads run every 900 seconds.", "uploads", false],
    ["The cold archive keeps logs for 900 seconds.", "omit", false],
    ["The cold archive keeps logs for 900 seconds.", "The cold archive", true],
    ["The cold archive keeps logs for 900 seconds.", "a different archive", false],
    ["It still recurs every 900 seconds.", "It", false],
    ["It is 900 seconds.", "It", false],
    ["It still recurs every 15 minutes.", "It", false],
    ["The archive interval reports an upload every 900 seconds.", "The archive interval", false],
    ["The archive interval keeps backups 900 seconds apart.", "The archive interval", true],
    ["The archive interval keeps backups 900 seconds apart.", "", false],
    ["The archive interval keeps backups 900 seconds apart.", "The archive", false],
    ["The archive interval keeps uploads 900 seconds apart.", "The archive interval", false],
    ["The other interval keeps backups 900 seconds apart.", "The other interval", false],
    ["The interval keeps backups 900 seconds apart.", "The interval", false],
  ] as const) {
    const original = draft.replace("Upload interval = 900 seconds.", passage);
    let scoped = 0;
    const script = scripted([draftCheck], [partial], original);
    const { controller } = await fixture(t, { ...script.provider, generate: async request => {
      if (!request.messages[0].content.startsWith("Check the draft's arithmetic and consistency after a scoped edit")) return script.provider.generate(request);
      scoped++;
      const occurrences = JSON.parse(request.messages[1].content).occurrences;
      assert.equal(occurrences.length, 1);
      assert.equal(occurrences[0].passage, passage);
      return reply(JSON.stringify({ ...base, figures: [base.figures[0]], editChecks: [base.editChecks[0]], occurrenceChecks:
        disposition === "omit" ? [] : [{ ...occurrences[0], relation: "different", subject: disposition }] }));
    } }, configWith({ postDraft: "single" }));
    assert.equal((await controller.interact(prompt)).content, accepted ? original.replace("Upload interval is 900 seconds", intervals[0]) : original);
    assert.equal(scoped, 1);
  }
});

test("each numeric token in a compound sentence needs its own grounded subject", async t => {
  const left = "The cold archive keeps logs for 900 seconds";
  const right = "the archive interval keeps backups 900 seconds apart";
  const partial = edits(["Upload interval is 900 seconds", intervals[0]]);
  const base = JSON.parse(cleanCheck);
  for (const variant of ["both", "first only", "duplicate offset", "swapped subjects", "same owner", "one predicate"] as const) {
    const last = variant === "same owner" ? "the upload interval keeps events 900 seconds apart" : right;
    const sentence = variant === "one predicate" ? left + " and backups for 900 seconds." : left + "; " + last + ".";
    const original = draft.replace("Upload interval = 900 seconds.", sentence);
    const script = scripted([draftCheck], [partial], original);
    let checked = 0;
    const { controller, events } = await fixture(t, { ...script.provider, generate: async request => {
      if (!request.messages[0].content.startsWith("Check the draft's arithmetic and consistency after a scoped edit")) return script.provider.generate(request);
      checked++;
      const rows = JSON.parse(request.messages[1].content).occurrences;
      assert.deepEqual(rows.map((row: { offset: number; token: string; passage: string }) => [row.offset, row.token, row.passage]), [
        [sentence.indexOf("900"), "900", sentence], [sentence.lastIndexOf("900"), "900", sentence],
      ]);
      const subjects = ["The cold archive", variant === "same owner" ? "the upload interval" : "the archive interval"];
      if (variant === "swapped subjects") subjects.reverse();
      const checks = rows.map((row: object, i: number) => ({ ...row, relation: "different", subject: subjects[i] }));
      if (variant === "first only") checks.pop();
      if (variant === "duplicate offset") checks[1].offset = checks[0].offset;
      return reply(JSON.stringify({ ...base, figures: base.figures.slice(0, 1), editChecks: base.editChecks.slice(0, 1), occurrenceChecks: checks }));
    } }, configWith({ postDraft: "single" }));
    assert.equal((await controller.interact(prompt)).content, variant === "both" ? original.replace("Upload interval is 900 seconds", intervals[0]) : original, variant);
    assert.equal(checked, 1);
    if (variant !== "both") assert.ok(events.some(e => e.type === "consistency_answer_audit_rejected" && e.data.reason === "unresolved_occurrence"));
  }
});

test("a hyphenated interval needs its own disposition at the scaled value's offset", async t => {
  const left = "The cold archive keeps logs for 900 seconds";
  const partial = edits(["Upload interval is 900 seconds", intervals[0]]);
  const base = JSON.parse(cleanCheck);
  for (const dash of ["-", "‐", "‑", "–", "—", "−"]) {
    for (const separate of [false, true]) {
      const right = separate ? "the archive interval keeps backups" : "uploads recur";
      const sentence = left + "; " + right + " on a 15" + dash + "minute interval.";
      const original = draft.replace("Upload interval = 900 seconds.", sentence);
      const script = scripted([draftCheck], [partial], original);
      let seen: { offset: number; token: string }[] = [];
      const { controller, events } = await fixture(t, { ...script.provider, generate: async request => {
        if (!request.messages[0].content.startsWith("Check the draft's arithmetic and consistency after a scoped edit")) return script.provider.generate(request);
        seen = JSON.parse(request.messages[1].content).occurrences;
        const subjects = separate ? ["The cold archive", "the archive interval"] : ["The cold archive"];
        return reply(JSON.stringify({ ...base, figures: base.figures.slice(0, 1), editChecks: base.editChecks.slice(0, 1),
          occurrenceChecks: subjects.map((subject, index) => ({ ...seen[index], subject, relation: "different" })) }));
      } }, configWith({ postDraft: "single" }));
      const answer = (await controller.interact(prompt)).content;
      assert.deepEqual(seen.map(({ offset, token }) => [offset, token]), [[sentence.indexOf("900"), "900"], [sentence.indexOf("15"), "15"]]);
      assert.equal(answer, separate ? original.replace("Upload interval is 900 seconds", intervals[0]) : original);
      assert.equal(events.some(e => e.type === "consistency_answer_audit_rejected" && e.data.reason === "unresolved_occurrence"), !separate);
    }
  }
});

test("an interval can inherit its unit from the surrounding statement", async t => {
  const forms = [
    ...[" — ", "—", "— ", " —", "–"].map(separator => ({
      clause: "measured in seconds, uploads recur every 900" + separator + "minutes are the units on the timer", value: "900", stale: true })),
    ...[" — minutes are the units on the timer", " — seconds would be too short", "—seconds would be too short", ""].map(end => ({
      clause: "measured in minutes, uploads recur every 15" + end, value: "15", stale: true })),
    { clause: "the timer lists seconds or minutes, and uploads recur every 15", value: "15", stale: true },
    { clause: "measured in minutes, the dial shows a 15—seconds would be too short", value: "15", stale: true },
    { clause: "measured in minutes, the archive interval keeps backups 15 seconds apart", value: "15", stale: false },
    { clause: "measured in minutes, the archive interval keeps backups on a 15-second interval", value: "15", stale: false },
    { clause: "measured in hours, the archive keeps the logs for 15", value: "15", stale: false },
  ];
  for (const { clause, value, stale } of forms) {
    const passage = "The cold archive keeps logs for 900 seconds; " + clause + ".";
    const original = draft.replace("Upload interval = 900 seconds.", passage);
    const script = scripted([draftCheck], [edits(["Upload interval is 900 seconds", intervals[0]])], original);
    const clean = JSON.parse(cleanCheck);
    let offsets: number[] = [];
    const { controller, events } = await fixture(t, { ...script.provider, generate: async request => {
      if (!request.messages[0].content.startsWith("Check the draft's arithmetic and consistency after a scoped edit")) return script.provider.generate(request);
      const { occurrences } = JSON.parse(request.messages[1].content) as { occurrences: { offset: number }[] };
      offsets = occurrences.map(item => item.offset);
      return reply(JSON.stringify({ ...clean, figures: clean.figures.slice(0, 1), editChecks: clean.editChecks.slice(0, 1),
        occurrenceChecks: [{ ...occurrences[0], subject: "The cold archive", relation: "different" }] }));
    } }, configWith({ postDraft: "single" }));
    assert.equal((await controller.interact(prompt)).content, stale ? original : original.replace("Upload interval is 900 seconds", intervals[0]), clause);
    assert.deepEqual(offsets, stale ? [passage.indexOf("900"), passage.lastIndexOf(value)] : [passage.indexOf("900")], clause);
    assert.equal(events.some(e => e.type === "consistency_answer_audit_rejected" && e.data.reason === "unresolved_occurrence"), stale, clause);
  }
});

test("inherited rate units keep their denominator for each stated alternative", async t => {
  const before = "Check allowance is 900 seconds per box.", after = "Check allowance is 60 seconds per box.";
  for (const [denominator, stale] of [["box", true], ["cart", false]] as const) {
    const passage = "For the second check the scale lists minutes or seconds per " + denominator + ", and the dial reads 15.";
    const initial = before + "\n" + passage;
    const prior = JSON.stringify({ figures: [], conflicts: [], readbacks: [before] });
    const script = scripted([prior], [edits([before, after])], initial, JSON.stringify({ inputs: [], quantities: [], readbacks: [after] }));
    let offsets: number[] | undefined;
    const { controller } = await fixture(t, { ...script.provider, generate: async request => {
      if (!request.messages[0].content.startsWith("Check the draft's arithmetic and consistency after a scoped edit")) return script.provider.generate(request);
      offsets = JSON.parse(request.messages[1].content).occurrences.map((row: { offset: number }) => row.offset);
      return reply(JSON.stringify({ figures: [], conflicts: [], editChecks: reviewed([after], after), occurrenceChecks: [] }));
    } }, configWith({ postDraft: "single" }));
    assert.equal((await controller.interact("Design the handoff. " + after)).content, stale ? initial : initial.replace(before, after));
    assert.deepEqual(offsets, stale ? [passage.indexOf("15")] : []);
  }
});

test("a rechecked sum needs the governing method for this result", async t => {
  const old = "Dispatch delay is 3 seconds.", corrected = "Dispatch delay is 5 seconds.";
  const first = "Receipt processing is 2 seconds.", second = "Label processing is 3 seconds.";
  const unrelated = "Review time equals receipt processing plus label processing.";
  for (const [order, proof] of [["in parallel", "relationship"], ["in sequence", "unrelated edit basis"], ["in sequence", "unrelated method"], ["in sequence", "conflicting method"], ["in sequence", "relationship"]] as const) {
    const relationship = "For dispatch delay, receipt processing and label processing run " + order + "; the duration ends when both finish.";
    const requestText = [first, second, relationship, unrelated,
      ...(proof === "conflicting method" ? [relationship.replace("in sequence", "in parallel")] : []), "Design the dispatch schedule."].join(" ");
    const solve = { inputs: [{ name: "receipt_processing", value: 2, unit: "seconds", quote: first }, { name: "label_processing", value: 3, unit: "seconds", quote: second }],
      quantities: [{ name: "dispatch_delay", expression: "receipt_processing + label_processing", unit: "seconds" }] };
    const result = { figures: [{ claim: corrected, expression: "2[seconds] + 3[seconds]", operands: ["receipt_processing", "label_processing"], stated: 5, unit: "seconds" }], conflicts: [],
      methods: [{ name: "dispatch_delay", statement: proof === "unrelated method" ? unrelated : relationship }],
      editChecks: reviewed([corrected], proof === "unrelated edit basis" ? first : proof === "unrelated method" ? unrelated : relationship) };
    const script = scripted([JSON.stringify({ figures: [], conflicts: [], readbacks: [old] }), JSON.stringify(result)], [edits([old, corrected])], old, JSON.stringify(solve));
    const { controller, events } = await fixture(t, script.provider, configWith({ postDraft: "single" }));
    const accept = order === "in sequence" && proof === "relationship";
    assert.equal((await controller.interact(requestText)).content, accept ? corrected : old);
    assert.deepEqual([script.seen.audits, script.seen.checks], [1, 2]);
    if (!accept) assert.ok(events.some(event => event.type === "consistency_answer_audit_rejected"));
  }
});

test("a governing fact in the draft needs independent source support", async t => {
  t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
  t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
  let passage = "";
  t.mock.method(DocdexClient.prototype, "webResearch", async () => ({ pages: [{ url: "https://sorter.example/handbook", content: passage }] }));
  const initial = draft + "\n" + intervalMethod;
  const question = prompt.replace(intervalMethod, "Consult the sorter handbook.");
  for (const backed of [false, true]) {
    passage = backed ? intervalMethod : "The sorter marks each return as received.";
    const script = scripted([draftCheck, cleanCheck], [bothIntervals], initial);
    let opened = false;
    const { controller, events } = await fixture(t, { ...script.provider, generate: async request => {
      if (!opened) {
        opened = true;
        return { ...reply(""), toolCalls: [{ id: "handbook", name: "codali", args: { name: "docdex_web_research", args: { query: "sorter handbook" } } }] };
      }
      return script.provider.generate(request);
    } }, configWith({ postDraft: "single" }), true);
    const answer = (await controller.interact(question)).content;
    assert.equal(answer, backed ? initial.replace("Upload interval is 900 seconds", intervals[0]).replace("Upload interval = 900 seconds", intervals[1]) : initial);
    assert.ok(events.some(e => e.type === "research_evidence"));
  }
});

test("a retrieved method must survive disagreement from pages outside the draft", async t => {
  t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
  t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
  const serial = "For dispatch delay, receipt processing and label processing run in sequence; the duration ends when both finish.";
  const parallel = serial.replace("in sequence", "in parallel");
  const old = "Dispatch delay is 3 seconds.", corrected = "Dispatch delay is 5 seconds.";
  const first = "Receipt processing is 2 seconds.", second = "Label processing is 3 seconds.";
  const question = [first, second, "Design the dispatch schedule using the sorter handbook."].join(" ");
  const solve = { inputs: [{ name: "receipt_processing", value: 2, unit: "seconds", quote: first }, { name: "label_processing", value: 3, unit: "seconds", quote: second }],
    quantities: [{ name: "dispatch_delay", expression: "receipt_processing + label_processing", unit: "seconds" }] };
  const result = { figures: [{ claim: corrected, expression: "2[seconds] + 3[seconds]", operands: ["receipt_processing", "label_processing"], stated: 5, unit: "seconds" }],
    conflicts: [], methods: [{ name: "dispatch_delay", statement: serial }], editChecks: reviewed([corrected], serial) };
  let pages: { url: string; content: string }[] = [];
  t.mock.method(DocdexClient.prototype, "webResearch", async () => ({ pages }));
  for (const [body, accepted] of [
    [[serial, parallel], false], [[parallel, serial], false],
    [[serial, "Dispatch delay depends on the slower operation."], false],
    [[serial, "For context, dispatch delay depends on the slower operation."], false],
    [[serial, parallel.replace("dispatch delay", "packaging delay")], true],
  ] as const) {
    pages = body.map((content, i) => ({ url: "https://sorter.example/rules/" + i, content }));
    const initial = old + "\n" + serial;
    const script = scripted([JSON.stringify({ figures: [], conflicts: [], readbacks: [old] }), JSON.stringify(result)], [edits([old, corrected])], initial, JSON.stringify(solve));
    let opened = false;
    const { controller, events } = await fixture(t, { ...script.provider, generate: async request => {
      if (opened) return script.provider.generate(request);
      opened = true;
      return { ...reply(""), toolCalls: [{ id: "handbook", name: "codali", args: { name: "docdex_web_research", args: { query: "sorter handbook" } } }] };
    } }, configWith({ postDraft: "single" }), true);
    assert.equal((await controller.interact(question)).content, accepted ? initial.replace(old, corrected) : initial);
    assert.deepEqual([script.seen.audits, script.seen.checks], [1, 2]);
    assert.equal(events.some(e => e.type === "consistency_answer_audit_rejected"), !accepted);
  }
});
