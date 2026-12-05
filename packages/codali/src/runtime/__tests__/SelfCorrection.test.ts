import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { selfCorrections } from "../SelfCorrection.js";
import { SessionController, type SessionEvent } from "../SessionController.js";
import { orchestrationHash, type OrchestrationConfig } from "../../config/OrchestrationConfig.js";
import type { Provider, ProviderRequest, ProviderResponse } from "../../providers/ProviderTypes.js";

// Fresh variants written for the .48 self-correction check (camera footage retention,
// a print queue); none comes from a benchmark task.

const residueLine = "Thirty cameras at 6 GB a day need 180 GB… wait — 30 × 6 = 180 GB a day, so 14 days need 2,520 GB, call it 2.5 TB.";
const cleanLine = "Thirty cameras at 6 GB a day need 30 × 6 = 180 GB a day, so 14 days need 2,520 GB (about 2.5 TB).";

test("thinking aloud is found; ordinary prose with the same words is not", () => {
  const answer = [
    "## Sizing", residueLine,
    "Hmm, the index adds a little more. Actually, let me recompute the index: 2% of 2.5 TB is 50 GB.",
    "The disk is 4 TB, no — that's wrong — 8 TB per node.",
    "## Notes",
    "Average wait time at the gate is 40 s; workers wait for the lock and then wait until the batch closes. Let me know if the window changes.",
    "Actually, the queue drains faster at night. I mean-time-between-failures style figures are not used here; the mean wait is low.",
    "```python\n# wait — this comment is code, not prose\nhmm = 1\n```",
  ].join("\n");
  const found = selfCorrections(answer);
  assert.deepEqual(found.map(item => item.passage), [residueLine, "Hmm, the index adds a little more. Actually, let me recompute the index: 2% of 2.5 TB is 50 GB.", "The disk is 4 TB, no — that's wrong — 8 TB per node."]);
  assert.deepEqual(selfCorrections("Requests wait for a free worker; the wait-time target is 200 ms. Let me explain the queue: no request waits twice."), [],
    "wait for, wait-time, let me explain are prose");
});

const config = (maxModelCalls = 12): OrchestrationConfig => ({ schemaVersion: 1, profile: "test", providers: { local: { adapter: "openai-compatible", baseUrl: "http://127.0.0.1:1/v1" } },
  models: { model: { provider: "local", catalogId: "test", revision: "1", operations: ["chat.completions"], contextWindow: 32768, maxOutputTokens: 2048, supportsTools: true } },
  bindings: { lead: { candidates: ["model"] }, router: { useBinding: "lead" }, reviewer: { useBinding: "lead" } },
  interaction: { strategy: "adaptive", maxModelCalls, maxTotalTokens: 200000, timeoutMs: 1_800_000 } });
const reply = (content: string): ProviderResponse => ({ message: { role: "assistant", content }, usage: { inputTokens: 300, outputTokens: 20, totalTokens: 320 } });
const fixEdit = JSON.stringify({ edits: [{ find: residueLine, replace: cleanLine, reason: "thinking aloud" }] });

const run = async (t: test.TestContext, prompt: string, draft: string, answers: { audit?: (packet: Record<string, unknown>) => string; fix?: () => string }) => {
  const audits: ProviderRequest[] = [], fixes: ProviderRequest[] = [];
  const provider: Provider = { name: "fixture", supportsToolCalls: true, generate: async (request: ProviderRequest) => {
    const system = request.messages[0]?.content ?? "";
    if (system.startsWith("Solve the quantitative core")) return reply(JSON.stringify({ inputs: [], quantities: [] }));
    if (system.startsWith("Check the draft's arithmetic")) return reply(JSON.stringify({ figures: [], targets: [], conflicts: [] }));
    if (/Internal consistency audit/.test(system)) { audits.push(request); return reply(answers.audit?.(JSON.parse(request.messages[1].content)) ?? JSON.stringify({ edits: [] })); }
    if (system.startsWith("Edit a finished answer")) { fixes.push(request); return reply(answers.fix?.() ?? JSON.stringify({ edits: [] })); }
    return reply(draft);
  } };
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "codali-residue-")));
  const storage = await fs.mkdtemp(path.join(os.tmpdir(), "codali-residue-state-"));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); await fs.rm(storage, { recursive: true, force: true }); });
  const events: SessionEvent[] = [], cfg = config();
  const controller = new SessionController({ workspaceRoot: root, storageRoot: storage, resolved: { config: cfg, hash: orchestrationHash(cfg), source: "test" }, provider, docdex: false, userInstructionsPath: false, onEvent: event => events.push(event) });
  return { content: (await controller.interact(prompt)).content, events, audits, fixes };
};

test("a long design answer's thinking aloud goes to the audit it already gets, with no extra request", async t => {
  const prompt = "Design the retention scheme for a site's security cameras and explain the storage plan in detail.";
  const draft = ["## Storage", residueLine, "## Operations", "Footage rolls over nightly; the oldest day is deleted after the new day is verified, and every deletion is logged with its checksum. ".repeat(28).trim()].join("\n\n");
  const { content, events, audits, fixes } = await run(t, prompt, draft, { audit: packet => packet.selfCorrections ? fixEdit : JSON.stringify({ edits: [] }) });
  assert.equal(audits.length, 1);
  assert.deepEqual(JSON.parse(audits[0].messages[1].content).selfCorrections, [residueLine]);
  assert.match(audits[0].messages[0].content, /selfCorrections lists passages where the draft thinks aloud/);
  assert.equal(fixes.length, 0, "no extra request when the audit runs");
  assert.ok(content.includes(cleanLine) && !content.includes("wait —"));
  assert.equal(events.find(event => event.type === "self_correction_check"), undefined, "nothing left to check after the audit");
});

test("a long answer no audit reads gets one bounded clean-up of the listed passages only", async t => {
  const prompt = "How should I size storage for my print-shop's camera footage? Explain briefly.";
  const draft = ["## Storage", residueLine, "## Notes", "Keep a spare disk on the shelf and test a restore every quarter so a failed disk is a short outage. ".repeat(10).trim()].join("\n\n");
  const outside = { find: "Keep a spare disk on the shelf", replace: "Buy two spare disks", reason: "unrelated" };
  const { content, events, audits, fixes } = await run(t, prompt, draft, { fix: () => JSON.stringify({ edits: [JSON.parse(fixEdit).edits[0], outside] }) });
  assert.equal(audits.length, 0);
  assert.equal(fixes.length, 1);
  assert.deepEqual(JSON.parse(fixes[0].messages[1].content).selfCorrections, [residueLine]);
  assert.ok(content.includes(cleanLine) && !content.includes("wait —"));
  assert.ok(content.includes("Keep a spare disk on the shelf"), "an edit outside the listed passages is refused");
  assert.deepEqual(events.find(event => event.type === "self_correction_check")?.data.shownToAudit, 0);
  assert.equal(events.find(event => event.type === "self_correction_fix")?.data.remaining, 0);
});
