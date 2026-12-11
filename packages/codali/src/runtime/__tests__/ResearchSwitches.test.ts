import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionController, type SessionEvent, type SessionControllerOptions } from "../SessionController.js";
import { orchestrationHash, type ExperimentSwitches, type OrchestrationConfig } from "../../config/OrchestrationConfig.js";
import type { Provider, ProviderResponse } from "../../providers/ProviderTypes.js";
import { DocdexClient } from "../../docdex/DocdexClient.js";
import { ModelServiceError } from "../../providers/ModelServiceError.js";

// Fresh variants written for the experiment switches (a river-ferry timetable
// and a museum loan); none comes from a benchmark task.

const base: OrchestrationConfig = { schemaVersion: 1, profile: "test", providers: { local: { adapter: "openai-compatible", baseUrl: "http://127.0.0.1:1/v1" } }, models: { model: { provider: "local", catalogId: "test", revision: "1", operations: ["chat.completions"], contextWindow: 32768, maxOutputTokens: 2048, supportsTools: true } }, bindings: { lead: { candidates: ["model"] }, router: { useBinding: "lead" }, reviewer: { useBinding: "lead" } } };
const reply = (content: string): ProviderResponse => ({ message: { role: "assistant", content }, usage: { inputTokens: 300, outputTokens: 20, totalTokens: 320 } });
const configWith = (experiments: ExperimentSwitches | undefined, interaction: Partial<NonNullable<OrchestrationConfig["interaction"]>> = {}): OrchestrationConfig => {
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", maxModelCalls: 14, maxTotalTokens: 400000, timeoutMs: 1_800_000, ...interaction, ...(experiments ? { experiments } : {}) };
  return config;
};
const fixture = async (t: test.TestContext, provider: Provider, config: OrchestrationConfig, options: Partial<SessionControllerOptions> = {}) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "codali-research-switch-")));
  const storage = await fs.mkdtemp(path.join(os.tmpdir(), "codali-research-switch-state-"));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); await fs.rm(storage, { recursive: true, force: true }); });
  const events: SessionEvent[] = [];
  const controller = new SessionController({ workspaceRoot: root, storageRoot: storage, resolved: { config, hash: orchestrationHash(config), source: "test" }, provider, docdex: true, userInstructionsPath: false, onEvent: e => events.push(e), workingStyle: false, allowWeb: true, ...options });
  return { controller, events };
};
const search = (id: string, query: string) => ({ ...reply(""), toolCalls: [{ id, name: "codali", args: { name: "docdex_web_research", args: { query } } }] });
const docdex = (t: test.TestContext, page: (count: number) => { url: string; content: string }) => {
  const state = { searches: 0 };
  t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
  t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
  t.mock.method(DocdexClient.prototype, "webResearch", async () => ({ pages: [page(++state.searches)] }));
  return state;
};
const ferryPage = (count: number) => ({ url: `https://ferries.example/notice/${count}`, content: `Notice ${count}: the Orrin river ferry timetable changed in March 2027 and the operator published the winter crossing times afterwards.` });
const ferryPrompt = "Research the Orrin river ferry timetable change and give the date it took effect.";

test("researchMidRunDraft off: no draft is requested part-way, and the research goes on to its answer", async t => {
  for (const off of [false, true]) {
    const state = docdex(t, ferryPage);
    let calls = 0, drafts = 0;
    const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
      calls++;
      if (/Pause the research for one step/.test(request.messages.at(-1)!.content)) { drafts++; return reply("The Orrin river ferry timetable changed in March 2027 (https://ferries.example/notice/1). The operator published the winter crossing times afterwards (https://ferries.example/notice/2). The exact day the change took effect could not be verified from the pages read so far."); }
      if (/Evidence audit/.test(request.messages[0].content)) return reply(JSON.parse(request.messages.at(-1)!.content).draft);
      if (state.searches < 3) return search(`web${calls}`, `Orrin ferry timetable ${calls}`);
      return reply("The timetable changed on 8 March 2027 (https://ferries.example/notice/3).");
    } }, configWith(off ? { researchMidRunDraft: false } : undefined), { researchDraftShare: 0 });
    assert.match((await controller.interact(ferryPrompt)).content, /8 March 2027/);
    assert.equal(drafts, off ? 0 : 1);
    assert.equal(events.filter(event => event.type === "research_draft_saved").length, off ? 0 : 1);
    assert.deepEqual(events.filter(event => event.type === "research_draft_skipped").map(event => event.data.reason), off ? ["experiment_off"] : []);
    assert.equal(state.searches, 3);
    t.mock.restoreAll();
  }
});

test("researchMidRunDraft off: when the final answer cannot be written, the pages read are delivered as evidence, marked as not an answer", async t => {
  const state = docdex(t, ferryPage);
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    calls++;
    assert.doesNotMatch(request.messages.at(-1)!.content, /Pause the research/);
    if (state.searches < 3) return search(`web${calls}`, `Orrin ferry timetable ${calls}`);
    throw new ModelServiceError("service_unavailable", 504);
  } }, configWith({ researchMidRunDraft: false }), { researchDraftShare: 0 });
  const answer = (await controller.interact(ferryPrompt)).content;
  // Emergency delivery still happens, but with no draft to fall back on it is the evidence list.
  assert.match(answer, /^I could not finish writing the answer: the model service was unavailable/);
  assert.match(answer, /What follows is the evidence gathered, not an answer/);
  for (const count of [1, 2, 3]) assert.ok(answer.includes(`https://ferries.example/notice/${count}`));
  assert.match(answer, /timetable changed in March 2027/);
  assert.equal(events.find(event => event.type === "research_evidence_delivered")!.data.reason, "service_unavailable_504");
  assert.ok(!events.some(event => event.type === "research_draft_delivered" || event.type === "interaction_failed"));
});

test("researchStepDigest off: no source list and no requested-item reminder is added to a research step", async t => {
  const prompt = `Research the loan of the Halden tapestry and answer each point:
1. The date the loan agreement was signed.
2. The museum the tapestry is lent to.
3. The date the loan ends.`;
  const loanPage = (count: number) => ({ url: `https://museum.example/loans/${count}`, content: `Loan record ${count}: the Halden tapestry loan agreement was signed on ${count} May 2027 and the tapestry travels to the Brook Street Museum.` });
  for (const off of [false, true]) {
    const state = docdex(t, loanPage);
    let calls = 0, digests = 0, reminders = 0, kept = 0;
    const { controller } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
      calls++;
      const added = request.messages.filter(message => message.role === "user").map(message => message.content);
      if (added.some(content => content.startsWith("Evidence retained from this investigation"))) digests++;
      if (added.some(content => content.startsWith("Requested items, as decided from the request"))) reminders++;
      if (added.some(content => content.startsWith("Passages read earlier in this investigation"))) kept++;
      if (/Evidence audit/.test(request.messages[0].content)) return reply(JSON.parse(request.messages.at(-1)!.content).draft);
      if (state.searches < 5) return search(`web${calls}`, `Halden tapestry loan ${calls}`);
      return reply("- Signed: 1 May 2027 (https://museum.example/loans/1).\n- Lent to: the Brook Street Museum (https://museum.example/loans/1).\n- Loan ends: not found in the loan records read (https://museum.example/loans/5).");
    } }, configWith(off ? { researchStepDigest: false } : undefined));
    assert.match((await controller.interact(prompt)).content, /Brook Street Museum/);
    if (off) assert.deepEqual([digests, reminders], [0, 0]);
    else { assert.ok(digests >= 1, "the digest is there by default"); assert.ok(reminders >= 1, "the reminder is there by default"); }
    // Every page is still in the conversation, so nothing had to be carried.
    assert.equal(kept, 0);
    t.mock.restoreAll();
  }
});

test("researchAudit off: the answer is not audited against the passages, and its citations are still checked", async t => {
  for (const off of [false, true]) {
    docdex(t, ferryPage);
    let calls = 0, audits = 0;
    const draft = "The timetable changed in March 2027 (https://ferries.example/notice/1); the fares rose too (https://ferries.example/fares).";
    const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
      calls++;
      if (/Evidence audit/.test(request.messages[0].content)) { audits++; return reply(JSON.parse(request.messages.at(-1)!.content).draft); }
      return calls === 1 ? search("web", "Orrin ferry timetable change") : reply(draft);
    } }, configWith(off ? { researchAudit: false } : undefined));
    const answer = (await controller.interact(ferryPrompt)).content;
    assert.equal(audits, off ? 0 : 1);
    assert.deepEqual(events.filter(event => event.type === "research_answer_audit_skipped").map(event => event.data.reason), off ? ["experiment_off"] : []);
    // The page that was read is cited plainly; the one that was not is labelled, audit or no audit.
    assert.match(answer, /notice\/1\); the fares rose too \(https:\/\/ferries\.example\/fares \(link not opened in this session\)\)/);
    assert.equal(events.filter(event => event.type === "citation_check").length, 1);
    t.mock.restoreAll();
  }
});
