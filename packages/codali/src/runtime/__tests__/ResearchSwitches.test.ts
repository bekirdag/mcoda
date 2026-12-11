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
  return { controller, events, root, storage };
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

for (const budget of [3, 14]) test(`thin delivers a cited finding on final generation failure with a ${budget}-call budget`, async t => {
  const prompt = "Research the river crossing.\n1. When did the new ferry timetable start?\n2. What is the fare for a bicycle?";
  const url = "https://ferries.example/notice";
  const sentence = "The new ferry timetable started on 8 March 2027.";
  const passage = "This schedule applies to weekday crossings. " + sentence;
  const state = docdex(t, () => ({ url, content: passage, evidenceType: "fetched_excerpt" }));
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (request.messages[0].content.startsWith("Select emergency research findings")) {
      const input = JSON.parse(request.messages[1].content);
      assert.equal(input.pages[0].passage, passage);
      return reply(JSON.stringify({ findings: [{ page: 0, item: input.items[0].id, quote: sentence }] }));
    }
    if (!state.searches) return search("first", "river crossing new timetable");
    assert.ok(request.messages.some(message => /Inspection is ending|Finish this read-only investigation/.test(message.content)), "fault on final generation");
    throw new ModelServiceError("service_unavailable", 504);
  } }, configWith({ researchMidRunDraft: false, researchStepDigest: false, researchAudit: false }, { maxInspectionSteps: 2, maxModelCalls: budget }));
  const answer = (await controller.interact(prompt)).content;
  assert.ok(answer.includes(`“${passage}” (${url})`));
  assert.match(answer, /Unresolved when research stopped:[\s\S]*fare for a bicycle/);
  assert.equal(events.filter(e => e.type === "research_checkpoint_saved").length, 1);
  assert.equal(events.find(e => e.type === "research_checkpoint_delivered")?.data.reason, budget === 3 ? "model_budget_exhausted" : "service_unavailable_504");
  assert.ok(!events.some(e => ["research_draft_saved", "research_coverage_draft_saved", "research_evidence_delivered", "interaction_failed"].includes(e.type)));
});

for (const fault of ["inspection_closed", "tool_step_limit", "unexecuted_tool_markup", "empty_reply", "tool_budget_exhausted"]) {
  test(`thin keeps its cited answer on ${fault}`, async t => {
    const url = "https://ferries.example/notice", sentence = "The ferry timetable changed in March 2027.";
    const state = docdex(t, () => ({ url, content: sentence, evidenceType: "fetched_excerpt" }));
    const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
      if (request.messages[0].content.startsWith("Select emergency research findings"))
        return reply(JSON.stringify({ findings: [{ page: 0, item: 0, quote: sentence }], unresolved: ["the date it took effect"] }));
      if (!state.searches) return search("web", "ferry timetable change");
      if (fault === "empty_reply") return reply("");
      if (fault === "unexecuted_tool_markup") return reply("<tool_call>printed only</tool_call>");
      const calls = fault === "tool_budget_exhausted" ? 16 : 1;
      return { ...reply(""), toolCalls: Array.from({ length: calls }, (_, i) => search(`unused${i}`, "ferry timetable details").toolCalls[0]) };
    } }, configWith({ researchMidRunDraft: false }, {
      maxInspectionSteps: fault === "tool_budget_exhausted" ? 6 : 2,
      maxModelCalls: fault === "inspection_closed" || fault === "unexecuted_tool_markup" ? 3 : 14,
    }));
    const answer = (await controller.interact(ferryPrompt)).content;
    assert.ok(answer.includes(`“${sentence}” (${url})`));
    assert.match(answer, /Unresolved when research stopped:[\s\S]*the date it took effect/);
    assert.equal(events.find(e => e.type === "research_checkpoint_delivered")?.data.reason, fault);
    assert.equal(state.searches, 1);
  });
}

test("thin delivers the saved finding if a later search consumes the turn deadline", async t => {
  const url = "https://ferries.example/summer", sentence = "The ferry timetable changed in March 2027.";
  let searches = 0;
  t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
  t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
  t.mock.method(DocdexClient.prototype, "webResearch", async (_query: string, options: { signal?: AbortSignal }) => {
    if (++searches === 1) return { pages: [{ url, content: sentence, evidenceType: "fetched_excerpt" }] };
    return new Promise((_resolve, reject) => options.signal?.addEventListener("abort", () => reject(new Error("search stopped")), { once: true }));
  });
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (request.messages[0].content.startsWith("Select emergency research findings"))
      return reply(JSON.stringify({ findings: [{ page: 0, item: 0, quote: sentence }], unresolved: ["the date it took effect"] }));
    return search(`web${searches}`, searches ? "ferry exact effective day" : "ferry timetable");
  } }, configWith({ researchMidRunDraft: false }, { timeoutMs: 30000 }));
  const answer = (await controller.interact(ferryPrompt)).content;
  assert.ok(answer.includes(`“${sentence}” (${url})`));
  assert.equal(events.find(e => e.type === "research_checkpoint_delivered")?.data.reason, "turn_time_limit");
});

for (const held of [false, true]) test(`thin fallback with an empty selector and a held draft ${held}`, async t => {
  const sentence = "The amended spring timetable first took effect on 3 May.", url = "https://ferry.example/spring";
  const state = docdex(t, () => ({ url, content: sentence, evidenceType: "fetched_excerpt" }));
  const draft = `The spring timetable took effect on 3 May (${url}). I could not verify which vessel sailed that day.`;
  let drafted = false;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async req => {
    if (req.messages[0].content.startsWith("Select emergency research findings")) return reply('{"findings":[]}');
    if (!state.searches) return search("read", "spring timetable effective date");
    if (held && !drafted) { drafted = true; return reply(draft); }
    return { ...reply(""), toolCalls: Array.from({length: 24}, (_, i) => search(String(i), "ferry archives").toolCalls[0]) };
  } }, configWith({ researchMidRunDraft: false }, { maxInspectionSteps: 6 }));
  const answer = (await controller.interact(ferryPrompt)).content;
  assert.ok(answer.includes(held ? draft : sentence));
  assert.ok(events.some(e => e.type === (held ? "research_draft_delivered" : "research_evidence_delivered") && e.data.reason === "tool_budget_exhausted"));
});

for (const saved of [false, true]) test(`resumed thin research reconstructs receipt evidence with an earlier checkpoint ${saved}`, async t => {
  const url = "https://park.example/fee";
  const original = "The daily entry fee for the park is seven credits.";
  const correction = "Correction: the park withdraws its earlier notice and the daily entry fee is nine credits.";
  const state = docdex(t, n => ({ url, content: n === 1 ? original : correction, evidenceType: "fetched_excerpt" }));
  const config = configWith({ researchMidRunDraft: false });
  const { controller, root, storage } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async req => {
    if (req.messages[0].content.startsWith("Select emergency research findings")) return reply(JSON.stringify({
      findings: saved ? [{item:0, page:0, quote:original}] : [] }));
    if (!state.searches || saved && state.searches === 1) return search("read" + state.searches, "daily park entry fee " + state.searches);
    throw new Error("fixture interrupted");
  } }, config);
  await assert.rejects(controller.interact("Research the daily entry fee for this park."), /fixture interrupted/);
  const resumed = new SessionController({ workspaceRoot: root, storageRoot: storage, resolved: { config, hash: orchestrationHash(config), source:"test" },
    docdex: true, allowWeb:true, workingStyle:false, userInstructionsPath:false, provider:{ name:"fixture", supportsToolCalls:true, generate: async req => {
      if (req.messages[0].content.startsWith("Select emergency research findings")) return reply('{"findings":[]}');
      throw new ModelServiceError("service_unavailable", 504);
    }} });
  await resumed.resume(controller.sessionId!);
  const answer = (await resumed.continueInteraction()).content;
  assert.ok(answer.includes(url));
  if (saved) {
    assert.match(answer, /provisional/);
    assert.ok(answer.includes(correction));
    assert.doesNotMatch(answer, /seven credits|Only the findings above were established/);
  } else {
    assert.match(answer, /evidence gathered, not an answer/);
    assert.ok(answer.includes(original));
  }
});

test("thin declines invented quotes and snippets with their qualifying words removed", async t => {
  const state = docdex(t, () => ({ url: "https://ferries.example/notice", content: "The ferry will start in March only if the council approves the funding.", evidenceType: "fetched_excerpt" }));
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (request.messages[0].content.startsWith("Select emergency research findings")) return reply(JSON.stringify({ findings: [
      { page: 0, item: 0, quote: "The ferry will start in March." }, { page: 0, item: 0, quote: "the council approves the funding." }
    ] }));
    if (!state.searches) return search("first", "ferry funding and start date");
    throw new ModelServiceError("service_unavailable", 504);
  } }, configWith({ researchMidRunDraft: false }));
  const answer = (await controller.interact(ferryPrompt)).content;
  assert.match(answer, /evidence gathered, not an answer/);
  assert.ok(!events.some(e => e.type === "research_checkpoint_saved"));
});

test("thin keeps a generated search summary out of emergency findings and quotations", async t => {
  const state = docdex(t, () => ({ url: "https://ferries.example/rumour", content: "The ferry will carry bicycles for seven credits from the start of spring.", evidenceType: "generated_summary" }));
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    assert.doesNotMatch(request.messages[0].content, /Select emergency research findings/);
    if (!state.searches) return search("first", "ferry fares");
    throw new ModelServiceError("service_unavailable", 504);
  } }, configWith({ researchMidRunDraft: false }));
  const answer = (await controller.interact("Research the fare for a bicycle on the ferry.")).content;
  assert.match(answer, /requested findings remain unresolved/);
  assert.doesNotMatch(answer, /seven credits|rumour/);
  assert.ok(!events.some(e => e.type === "research_checkpoint_saved"));
});

test("researchStepDigest off retains requested-item steering and removes the source digest", async t => {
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
    assert.ok(reminders >= 1, "both arms retain the requested-item reminder");
    if (off) assert.equal(digests, 0);
    else assert.ok(digests >= 1, "the digest is there by default");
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

test("thin qualifies an already superseded selection at the investigation entry point", async t => {
  const url = "https://museum.example/fees", price = "Entry costs seven credits for each adult.";
  const correction = "The seven-credit notice is withdrawn. Entry now costs nine credits.";
  let read = false;
  docdex(t, () => ({ url, content: "" }));
  t.mock.method(DocdexClient.prototype, "webResearch", async () => {
    read = true;
    return { pages: [price, correction].map(content => ({ url, content, evidenceType: "fetched_excerpt" })) };
  });
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async req => {
    if (req.messages[0].content.startsWith("Select emergency research findings"))
      return reply(JSON.stringify({ findings: [{ page: 0, item: 0, quote: price }] }));
    if (!read) return search("fees", "museum entry fees");
    throw new ModelServiceError("service_unavailable", 504);
  } }, configWith({ researchMidRunDraft: false }));
  const answer = (await controller.interact("Research the museum's current entry fee.")).content;
  assert.deepEqual(events.find(e => e.type === "research_checkpoint_saved")?.data.selectedReceipts, [{ source: url, position: 1 }]);
  assert.match(answer, /provisional/);
  assert.ok(answer.includes(correction));
  assert.doesNotMatch(answer, /Entry costs seven credits|Only the findings above were established/);
});

test("the first failed generation after resume retains evidence read after the saved coverage draft", async t => {
  const url = "https://park.example/entry", first = "Entry costs seven credits for each adult.";
  const correction = "The seven-credit notice is withdrawn. Entry now costs nine credits.";
  const state = docdex(t, n => ({ url, content: n === 1 ? first : correction, evidenceType: "fetched_excerpt" }));
  const draft = `Entry costs seven credits for each adult (${url}). I could not verify when the new rate takes effect.`;
  const config = configWith({ researchMidRunDraft: false, researchAudit: false });
  let drafted = false;
  const { controller, events, root, storage } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async req => {
    if (req.messages[0].content.startsWith("Select emergency research findings")) return reply('{"findings":[]}');
    if (!state.searches) return search("initial", "park entry fees");
    if (!drafted) { drafted = true; return reply(draft); }
    if (state.searches === 1) return search("revision", "effective date of revised charge");
    throw new Error("fixture interrupted");
  } }, config);
  await assert.rejects(controller.interact("Research the park entry fee and its effective date."), /fixture interrupted/);
  assert.equal(events.find(e => e.type === "research_coverage_draft_saved")?.data.draftPosition, 1);
  let attempts = 0;
  const resumedEvents: SessionEvent[] = [];
  const resumed = new SessionController({ workspaceRoot: root, storageRoot: storage, resolved: { config, hash: orchestrationHash(config), source: "test" },
    docdex: true, allowWeb: true, workingStyle: false, userInstructionsPath: false, onEvent: e => resumedEvents.push(e),
    provider: { name: "fixture", supportsToolCalls: true, generate: async () => { attempts++; throw new ModelServiceError("service_unavailable", 504); } } });
  await resumed.resume(controller.sessionId!);
  const answer = (await resumed.continueInteraction()).content;
  assert.ok(attempts >= 1);
  assert.match(answer, /^The earlier draft below is provisional/);
  assert.ok(answer.includes(correction));
  assert.equal(resumedEvents.find(e => e.type === "research_draft_delivered")?.data.postDraftPackets, 1);
});
