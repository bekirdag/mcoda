import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionController, type SessionEvent } from "../SessionController.js";
import { orchestrationHash, type OrchestrationConfig } from "../../config/OrchestrationConfig.js";
import type { Provider, ProviderRequest, ProviderResponse } from "../../providers/ProviderTypes.js";
import { applyAnswerEdits, parseAnswerEditList } from "../AnswerEdits.js";
import { editsToRevert, flaggedFigures, introducedFailures } from "../AuditGuards.js";
import { checkAnswer, checkFigures } from "../FigureCheck.js";

// Fresh variants written for the .48 audit-mechanics fixes (a cold-room pump
// plan, a video-clip archive, a sensor gateway, a map-tile renderer); none
// comes from a benchmark task.

// ---- D1: tolerant edit parsing and typography-folded matching ----

test("an edit list that lost its closing brackets or was cut inside its last edit keeps every complete edit", () => {
  const two = '{"edits":[{"find":"pump A runs 6 h","replace":"pump A runs 8 h","reason":"duty"},{"find":"pump B idles","replace":"pump B stands by","reason":"wording"}]';
  for (const reply of [two, `${two.slice(0, -1)}`, `${two}`.replace(/\]$/u, ",{\"find\":\"pump C"), `\`\`\`json\n${two}}\nThat is all.\n\`\`\``]) {
    const parsed = parseAnswerEditList(reply);
    assert.ok(parsed, reply);
    assert.deepEqual(parsed.edits.map(edit => edit.replace), ["pump A runs 8 h", "pump B stands by"], reply);
    assert.equal(parsed.recovered, true);
  }
  assert.equal(parseAnswerEditList(`${two}}`)?.recovered, false, "a valid list is not marked recovered");
  assert.equal(parseAnswerEditList('{"edits":[{"find":"pump A","replace":"pu'), undefined, "no complete edit: not an edit list");
});

test("an edit whose find uses ASCII hyphens, spaces and quotes still matches a draft written with typographic ones", () => {
  const draft = "The cold room runs a 3‑stage pump on a 24‑hour cycle.\nThe “quiet” mode holds 4 °C for 2–3 hours.\nThe operator’s log is checked daily.";
  const result = applyAnswerEdits(draft, [
    { find: "a 3-stage pump on a 24-hour cycle", replace: "a 3-stage pump on a 12-hour cycle" },
    { find: 'The "quiet" mode holds 4 °C for 2-3 hours.', replace: 'The "quiet" mode holds 4 °C for 1-2 hours.' },
    { find: "The operator's log", replace: "The shift lead's log" },
  ]);
  assert.deepEqual(result.skipped, []);
  assert.equal(result.text, "The cold room runs a 3-stage pump on a 12-hour cycle.\nThe \"quiet\" mode holds 4 °C for 1-2 hours.\nThe shift lead's log is checked daily.");
  // Folding does not make a passage match once where it occurs twice.
  assert.equal(applyAnswerEdits("A 2‑way valve and a 2–way valve.",[{ find: "2-way valve", replace: "3-way valve" }]).skipped[0].reason, "ambiguous");
});

// ---- D2: revert only a verified regression of a figure the edit touched ----

const archiveRequest = "6,000 clips per day at 250 MB each, keep 30 days";
const archiveText = "About 2.4 TB is ingested per day. Keeping 30 days needs 45 TB. A 200 GB SSD cache holds the newest clips.";
const archiveCheck = checkAnswer(JSON.stringify({ figures: [
  { claim: "About 2.4 TB is ingested per day", expression: "6000 * 250[MB]", stated: 2.4, unit: "TB" },
  { claim: "Keeping 30 days needs 45 TB", expression: "1.5[TB/day] * 30[days]", stated: 45, unit: "TB" },
] }), archiveText, archiveRequest);

test("a correct fix is not undone because the re-check wrote the figure in binary units, nor an edit that only shares an input number", () => {
  const fix = { find: "About 2.4 TB is ingested", replace: "About 1.5 TB is ingested" }, cache = { find: "A 200 GB SSD cache", replace: "A 250 GB SSD cache" };
  // Re-check expressions that no normalisation explains: 1.45 (a mis-built expression using
  // numbers of the text, 3% off) and a unit-factor slip.
  for (const expression of ["(6000 - 200) * 250 / 1000 / 1000", "6000 * 250 / 1000"]) {
    const after = checkAnswer(JSON.stringify({ figures: [{ claim: "About 1.5 TB is ingested per day", expression, stated: 1.5 }] }), archiveText, archiveRequest);
    assert.equal(flaggedFigures(after).length, 1, expression);
    const failures = introducedFailures(after, archiveText, archiveCheck, [fix, cache]);
    assert.deepEqual(editsToRevert([fix, cache], failures), [], expression);
  }
  // An imprecise fix that moved the figure towards the calculator stays (still open for another round).
  const closer = checkAnswer(JSON.stringify({ figures: [{ claim: "About 1.7 TB is ingested per day", expression: "6000 * 250 / 1000 / 1000", stated: 1.7 }] }), archiveText, archiveRequest);
  assert.deepEqual(introducedFailures(closer, archiveText, archiveCheck, [{ ...fix, replace: "About 1.7 TB is ingested" }, cache]).revert, []);
  // One that moved it away is undone, and only that one.
  const worse = { ...fix, replace: "About 3.1 TB is ingested" };
  const away = checkAnswer(JSON.stringify({ figures: [{ claim: "About 3.1 TB is ingested per day", expression: "6000 * 250 / 1000 / 1000", stated: 3.1 }] }), archiveText, archiveRequest);
  assert.deepEqual(introducedFailures(away, archiveText, archiveCheck, [worse, cache]).revert, [worse]);
});

test("a confirmed figure written differently by the re-check is not a regression unless an edit changed one of its inputs", () => {
  const text = "The gateway handles 400 sensors at 5 readings a minute, so 2,000 readings a minute. Each batch is 50 readings.";
  const before = checkAnswer(JSON.stringify({ figures: [{ claim: "so 2,000 readings a minute", expression: "400 * 5", stated: 2000 }] }), text, "400 sensors");
  // The re-check mis-builds the expression with the number an unrelated edit wrote (40 per batch).
  const unrelated = { find: "Each batch is 50 readings.", replace: "Each batch is 40 readings." };
  const noisy = checkAnswer(JSON.stringify({ figures: [{ claim: "so 2,000 readings a minute", expression: "400 * 5 + 40 * 5", stated: 2000 }] }), text.replace("50 readings", "40 readings"), "400 sensors");
  assert.equal(flaggedFigures(noisy).length, 1);
  assert.deepEqual(introducedFailures(noisy, text, before, [unrelated]).revert, []);
  const input = { find: "at 5 readings a minute", replace: "at 6 readings a minute" };
  const stale = checkAnswer(JSON.stringify({ figures: [{ claim: "so 2,000 readings a minute", expression: "400 * 6", stated: 2000 }] }), text, "400 sensors");
  assert.deepEqual(introducedFailures(stale, text, before, [input, unrelated]).revert, [input]);
});

test("a target read in a neighbouring unit by the re-check is not newly missed", () => {
  const text = "A tile renders in 0.55 s, inside the 1 s target. The render queue holds 40 tiles.";
  const target = { requirement: "render a tile within 1 s", relation: "<=", limit: 1, unit: "s", achievedClaim: "A tile renders in 0.55 s" };
  const before = checkAnswer(JSON.stringify({ figures: [], targets: [{ ...target, expression: "0.55[s]" }] }), text, "");
  const edit = { find: "A tile renders in 0.55 s", replace: "A tile renders in 0.55 s (cold cache)" };
  const shifted = checkAnswer(JSON.stringify({ figures: [], targets: [{ ...target, expression: "550", achievedClaim: "A tile renders in 0.55 s (cold cache)" }] }), text, "");
  assert.deepEqual(introducedFailures(shifted, text, before, [edit]).revert, []);
  const slower = { find: "A tile renders in 0.55 s", replace: "A tile renders in 1.4 s" };
  const missed = checkAnswer(JSON.stringify({ figures: [], targets: [{ ...target, expression: "1.4[s]", achievedClaim: "A tile renders in 1.4 s" }] }), text, "");
  assert.deepEqual(introducedFailures(missed, text, before, [slower]).revert, [slower]);
});

// ---- D3: percent and unit noise of the extractor ----

test("percentages, hand-written conversions and binary prefixes in an expression do not flag a right figure", () => {
  const source = "The pump fleet: 360 of 960 pumps are idle, 37.5%. 3% of 52.5 TB is spare. Uplink 400 Mbit/s carries 50 MB/s. 2,048 files of 512 MB are 1.05 TB, or 1 TiB.";
  const results = checkFigures([
    { claim: "37.5% idle", expression: "360 / 960", stated: 37.5, unit: "%" },
    { claim: "3% of 52.5 TB is spare", expression: "3[%] * 52.5[TB] / 100", stated: 1.575, unit: "TB" },
    { claim: "400 Mbit/s carries 50 MB/s", expression: "400[Mbit/s] / 8", stated: 50, unit: "MB/s" },
    { claim: "2,048 files of 512 MB are 1.05 TB", expression: "2048 * 512[MB] / 1024 / 1024", stated: 1.05, unit: "TB" },
    { claim: "2,048 files of 512 MB are 1.05 TB", expression: "2048 * 512[MB]", stated: 1.05, unit: "TiB" },
  ], source);
  assert.deepEqual(results.map(result => [result.matches, result.normalised]), [[true, "percent"], [true, "percent"], [true, "double_conversion"], [true, "double_conversion"], [true, "binary_decimal"]]);
  // A real error is still flagged: 25% where the inputs give 37.5%, and 3 TB/day where they give 1.5.
  const [percent, size] = checkFigures([
    { claim: "25% idle", expression: "360 / 960", stated: 25, unit: "%" },
    { claim: "3 TB per day", expression: "6000 * 250[MB] / 1000", stated: 3, unit: "TB" },
  ], `${source} 25% idle. 6,000 clips of 250 MB, 3 TB per day.`);
  assert.equal(percent.matches, false); assert.equal(size.matches, false);
});

// ---- Flow: the consistency audit on a fresh design ----

const base: OrchestrationConfig = { schemaVersion: 1, profile: "test", providers: { local: { adapter: "openai-compatible", baseUrl: "http://127.0.0.1:1/v1" } }, models: { model: { provider: "local", catalogId: "test", revision: "1", operations: ["chat.completions"], contextWindow: 32768, maxOutputTokens: 2048, supportsTools: true } }, bindings: { lead: { candidates: ["model"] }, router: { useBinding: "lead" }, reviewer: { useBinding: "lead" } } };
const reply = (content: string): ProviderResponse => ({ message: { role: "assistant", content }, usage: { inputTokens: 300, outputTokens: 20, totalTokens: 320 } });
const designConfig = () => { const config = structuredClone(base); config.interaction = { strategy: "adaptive", maxModelCalls: 10, maxTotalTokens: 200000, timeoutMs: 1_800_000 }; return config; };
const run = async (t: test.TestContext, checkReplies: string[], auditReplies: string[], draft: string, prompt: string) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "codali-mech-")));
  const storage = await fs.mkdtemp(path.join(os.tmpdir(), "codali-mech-state-"));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); await fs.rm(storage, { recursive: true, force: true }); });
  const checks: Array<{ system: string; payload: Record<string, unknown> }> = [], audits: Array<Record<string, unknown>> = [], events: SessionEvent[] = [];
  const provider: Provider = { name: "fixture", supportsToolCalls: true, generate: async (request: ProviderRequest) => {
    const system = request.messages[0]?.content ?? "";
    if (system.startsWith("Check the draft's arithmetic")) { checks.push({ system, payload: JSON.parse(request.messages[1].content) }); return reply(checkReplies[Math.min(checks.length, checkReplies.length) - 1]); }
    if (/Internal consistency audit/.test(system)) { audits.push(JSON.parse(request.messages[1].content)); return reply(auditReplies[Math.min(audits.length, auditReplies.length) - 1]); }
    return reply(draft);
  } };
  const config = designConfig();
  const controller = new SessionController({ workspaceRoot: root, storageRoot: storage, resolved: { config, hash: orchestrationHash(config), source: "test" }, provider, docdex: false, userInstructionsPath: false, onEvent: e => events.push(e) });
  const answer = (await controller.interact(prompt)).content;
  return { answer, checks, audits, events };
};

const clipPrompt = "Design storage for a clip archive: 6,000 clips per day at 250 MB each, keep 30 days, and backfill the 600 TB legacy library at 2 TB per day.";
const clipDraft = [
  "## Ingest", "The archive receives 6,000 clips per day at 250 MB each, so about 2.4 TB is ingested per day.",
  "## Retention", "Keeping 30 days needs about 45 TB on the object store.",
  "## Backfill", "Backfilling the 600 TB legacy library at 2 TB per day takes about 4 months.",
  "## Cache", "A 200 GB SSD cache holds the newest clips. Clips are indexed once a night. New clips are searchable within 10 minutes.",
  "## Operations", "Each uploader retries with backoff, verifies the checksum and records the object key before acknowledging. ".repeat(30).trim(),
].join("\n\n");
const clipCheck = JSON.stringify({ figures: [
  { claim: "so about 2.4 TB is ingested per day", expression: "6000 * 250[MB]", stated: 2.4, unit: "TB" },
  { claim: "Keeping 30 days needs about 45 TB", expression: "1.5[TB/day] * 30[days]", stated: 45, unit: "TB" },
  { claim: "takes about 4 months", expression: "600[TB] / 2[TB/day]", stated: 4, unit: "months" },
], targets: [], conflicts: [{ first: "Clips are indexed once a night.", second: "New clips are searchable within 10 minutes.", why: "a nightly index cannot make clips searchable in 10 minutes" }] });
const editList = (...list: Array<[string, string]>) => JSON.stringify({ edits: list.map(([find, replace]) => ({ find, replace, reason: "fix" })) });

test("a fix survives a noisy re-check, an edit sharing an input number stays, and a second round takes what is still open", async t => {
  // The re-check lists only the edited passage, written 1024-based without units (1.43 against 1.5).
  const recheck = JSON.stringify({ figures: [{ claim: "so about 1.5 TB is ingested per day", expression: "6000 * 250 / 1024 / 1024", stated: 1.5, unit: "TB" }], targets: [], conflicts: [] });
  const { answer, checks, audits, events } = await run(t, [clipCheck, recheck], [editList(
    ["so about 2.4 TB is ingested per day", "so about 1.5 TB is ingested per day"],
    ["A 200 GB SSD cache", "A 250 GB SSD cache"],
    ["Clips are indexed once a night.", "Clips are indexed every 5 minutes."]), JSON.stringify({ edits: [] })], clipDraft, clipPrompt);
  assert.match(answer, /about 1\.5 TB is ingested/); assert.match(answer, /250 GB SSD cache/); assert.match(answer, /indexed every 5 minutes/);
  assert.equal(events.find(event => event.type === "consistency_answer_audit")?.data.revertedEdits, 0);
  assert.equal(audits.length, 2, "the backfill figure the first audit left is handed to a second round");
  assert.deepEqual((audits[1].figureChecks as Array<{ stated: number }>).map(item => item.stated), [4]);
  // D4: the re-check was focused on the edited passages; the earlier results stood for the rest.
  assert.match(checks[1].system, /This is a re-check after edits/);
  assert.deepEqual(checks[1].payload.changedPassages, ["so about 1.5 TB is ingested per day", "A 250 GB SSD cache", "Clips are indexed every 5 minutes."]);
  assert.deepEqual(checks[1].payload.removedValues, [2.4, 200]);
  const recheckEvent = events.filter(event => event.type === "figure_check")[1];
  assert.equal(recheckEvent?.data.focused, true); assert.equal(recheckEvent?.data.extracted, 1); assert.equal(recheckEvent?.data.figures, 3);
});

test("an audit reply that lost its final brace still applies its edits to a draft written with non-breaking hyphens", async t => {
  const draft = clipDraft.replace("A 200 GB SSD cache", "A 200‑GB SSD cache").replace("once a night", "once a night (a 6‑hour job)");
  const reply = editList(["so about 2.4 TB is ingested per day", "so about 1.5 TB is ingested per day"],
    ["A 200-GB SSD cache", "A 250-GB SSD cache"], ["Clips are indexed once a night (a 6-hour job).", "Clips are indexed every 5 minutes."]).slice(0, -1);
  const recheck = JSON.stringify({ figures: [{ claim: "so about 1.5 TB is ingested per day", expression: "6000 * 250[MB]", stated: 1.5, unit: "TB" }], targets: [], conflicts: [] });
  const { answer, events } = await run(t, [clipCheck, recheck], [reply, JSON.stringify({ edits: [] })], draft, clipPrompt);
  assert.match(answer, /about 1\.5 TB/); assert.match(answer, /250-GB SSD cache/); assert.match(answer, /indexed every 5 minutes/);
  const audit = events.find(event => event.type === "consistency_answer_audit");
  assert.equal(audit?.data.edits, 3); assert.equal(audit?.data.skippedEdits, 0); assert.equal(audit?.data.recoveredEdits, true);
});
