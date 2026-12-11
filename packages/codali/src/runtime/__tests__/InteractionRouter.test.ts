import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionController, looksCutOff, rewriteDefect, markUnretrievedLinks, linkKey, type SessionEvent, type SessionControllerOptions } from "../SessionController.js";
import { orchestrationHash, validateOrchestrationConfig, type OrchestrationConfig } from "../../config/OrchestrationConfig.js";
import type { Provider, ProviderResponse, ProviderMessage } from "../../providers/ProviderTypes.js";
import { parseNativeInteractionDecision, parseInteractionDecision, parseDirectInteractionDecision, DIRECT_INTERACTION_VERSION, interactionFirstPrompt, interactionResponseFormat, compactToolSchema } from "../InteractionRouter.js";
import { normalizeJsonPresentation, unconstrainedOutput, type InteractionOutputContract } from "../InteractionContract.js";
import { registerSecretValue } from "../SecretRedaction.js";
import { DocdexClient } from "../../docdex/DocdexClient.js";
import { ManagedDocdex } from "../../docdex/ManagedDocdex.js";
import { executorStatus } from "../../tools/shell/IsolatedExecutor.js";
import { ModelServiceError } from "../../providers/ModelServiceError.js";

const base: OrchestrationConfig = { schemaVersion: 1, profile: "test", providers: { local: { adapter: "openai-compatible", baseUrl: "http://127.0.0.1:1/v1" } }, models: { model: { provider: "local", catalogId: "test", revision: "1", operations: ["chat.completions"], contextWindow: 32768, maxOutputTokens: 2048, supportsTools: true } }, bindings: { lead: { candidates: ["model"] }, router: { useBinding: "lead" }, reviewer: { useBinding: "lead" } } };
const reply = (content: string): ProviderResponse => ({ message: { role: "assistant", content }, usage: { inputTokens: 300, outputTokens: 20, totalTokens: 320 } });
const decision = (mode: string, text: string, tools: "none" | "available" = ["inspect", "execute"].includes(mode) ? "available" : "none", output: InteractionOutputContract = unconstrainedOutput()) => reply(JSON.stringify({ mode, text, tools, output }));
const fixture = async (t: test.TestContext, provider: Provider, config = base, runContext?: { deniedTools: string[] }, docdex = false, options: Partial<SessionControllerOptions> = {}) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "codali-interaction-")));
  const storage = await fs.mkdtemp(path.join(os.tmpdir(), "codali-interaction-state-"));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); await fs.rm(storage, { recursive: true, force: true }); });
  const events: SessionEvent[] = [];
  const controller = new SessionController({ workspaceRoot: root, storageRoot: storage, resolved: { config, hash: orchestrationHash(config), source: "test" }, provider, docdex, userInstructionsPath: false, runContext, onEvent: e => events.push(e),
    // Hermetic: the working-style lookup would reach the host Docdex daemon (WorkingStyle.test covers it).
    workingStyle: false, ...options });
  return { controller, events, root, storage };
};

test("answer-only gateway exposes configured specialists, accounts drafts and removes them on reload", async t => {
  const config = structuredClone(base);
  config.models.specialist = { ...config.models.model, contextWindow: 4096, maxOutputTokens: 512 };
  config.bindings.coding = { candidates: ["specialist"] };
  config.interaction = { strategy: "gateway", toolExposure: "native", toolSelection: "progressive", initialTools: [] };
  let leadCalls = 0, specialistCalls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (request.messages[0].content.includes("You are the coding specialist")) {
      specialistCalls++;
      assert.equal(request.maxTokens, 512);
      assert.match(request.messages.at(-1)!.content, /preserve order/);
      return reply("def unique(xs):\n    return list(dict.fromkeys(xs))");
    }
    leadCalls++;
    if (leadCalls === 1) {
      assert.ok(request.tools?.some(tool => tool.name === "delegate_coding"));
      assert.ok(!request.tools?.some(tool => tool.name === "delegate_frontend"));
      return { ...reply(""), toolCalls: [{ id: "specialist", name: "delegate_coding", args: { instruction: "Draft unique", context: "Hashable input", acceptance: "preserve order" } }] };
    }
    if (leadCalls === 2) assert.match(request.messages.at(-1)!.content, /verified.*false/);
    else assert.ok(!request.tools?.some(tool => tool.name === "delegate_coding"));
    return { ...reply(""), toolCalls: [{ id: `final-${leadCalls}`, name: "final_answer", args: { text: "Draft ready for review." } }] };
  } }, config);
  await controller.interact("Draft unique, without editing the workspace.");
  assert.equal(specialistCalls, 1);
  assert.equal(controller.turnUsageSnapshot().toolCalls, 1);
  assert.ok(events.some(event => event.type === "tool_receipt"));
  assert.equal(controller.state, undefined);
  const disabled = structuredClone(config); disabled.bindings.coding.enabled = false;
  await controller.reloadConfiguration({ config: disabled, hash: orchestrationHash(disabled), source: "test" });
  await controller.interact("Hello again.");
  assert.equal(specialistCalls, 1);
});

test("immutable input configuration accepts confined paths and rejects escapes", () => {
  const config = structuredClone(base);
  config.taskControl = { maxWritingTasksPerWorktree: 1, maxConcurrentHelpers: 1, helpers: "read-only-or-draft", repeatedFailureThreshold: 3, repairAttemptsBeforeReplan: 2, checkpointOn: [], reviewPolicy: "risk-and-evidence", immutableInputs: ["specs/product.md"] };
  assert.doesNotThrow(() => validateOrchestrationConfig(config));
  config.taskControl.immutableInputs = [];
  assert.doesNotThrow(() => validateOrchestrationConfig(config));
  for (const invalid of ["../outside", "/etc/hosts", ".", "a/../b", "a//b", "C:\\private", "a\nfile"]) {
    config.taskControl.immutableInputs = [invalid];
    assert.throws(() => validateOrchestrationConfig(config), /immutableInputs/);
  }
  config.taskControl.immutableInputs = [];
  config.taskControl.initialTools = ["read_file"];
  assert.doesNotThrow(() => validateOrchestrationConfig(config));
  for (const initialTools of [["read_file", "read_file"], ["bad/name"], [4], "read_file", Array(65).fill("read_file")]) {
    assert.throws(() => validateOrchestrationConfig({ ...config, taskControl: { ...config.taskControl, initialTools } }), /initialTools/);
  }
});

test("JSON presentation normalization preserves exact numeric text and rejects ambiguous wrappers", () => {
  const body = '{"id":9007199254740993,"amount":1.2300,"held_ids":["rC"],"text":"```"}';
  assert.equal(normalizeJsonPresentation(`\n\x60\x60\x60json\n${body}\n\x60\x60\x60\n`), body);
  for (const input of ['before\n```json\n{}\n```', '```json\n{}\n```\nafter', '```js\n{}\n```', '```json\n{}\n```\n```json\n{}\n```', '```json\n{bad}\n```']) {
    assert.equal(normalizeJsonPresentation(input), input);
  }
});

test("fenced JSON answers do not invoke a semantic-changing repair model", async t => {
  const body = '{"held_ids":["rC"],"amount":9007199254740993}';
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", generate: async () => {
    if (++calls === 1) return decision("reason", "Return the requested records.", "none", { ...unconstrainedOutput(), format: "json", requiredKeys: ["held_ids", "amount"] });
    if (calls === 2) return reply(`\x60\x60\x60json\n${body}\n\x60\x60\x60`);
    throw new Error("Unnecessary model repair could change the answer");
  } });
  assert.equal((await controller.interact("Return only JSON for the held records.")).content, body);
  assert.equal(calls, 2);
  assert.ok(events.some(e => e.type === "interaction_output_normalized"));
  assert.ok(!events.some(e => e.type === "interaction_output_repair_started"));
  const result = events.find(e => e.type === "interaction_result")!.data;
  assert.equal(result.answerDelivered, true);
  assert.equal(result.goalCompleted, false);
  assert.equal(result.validationScope, "presentation");
});

test("a request for only JSON unwraps a fenced answer even when the extracted contract says text", async t => {
  // Cycle 5 numeric 05: all five values were right; the fence made it unparseable.
  const body = '{\n  "periodSeconds": 2.749193,\n  "amplitudeForTenPercentLonger": 69.3251\n}';
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", generate: async () => {
    if (++calls === 1) return decision("reason", "Compute the values.", "none", unconstrainedOutput());
    if (calls === 2) return reply(`\x60\x60\x60json\n${body}\n\x60\x60\x60`);
    throw new Error("Unnecessary model repair could change the answer");
  } });
  assert.equal((await controller.interact("Report the period. Return only JSON with exactly these keys: periodSeconds, amplitudeForTenPercentLonger. No prose.")).content, body);
  assert.equal(calls, 2);
  assert.ok(events.some(e => e.type === "interaction_output_contract_upgraded"));
  assert.ok(events.some(e => e.type === "interaction_output_normalized"));
});

test("continuous interactive answers exceed aggregate budgets and retain real tool accounting", async t => {
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", maxTotalTokens: 1, maxModelCalls: 1, maxInspectionSteps: 1, timeoutMs: 1 };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", generate: async request => {
    if (request.toolChoice === "none" && request.messages[0].content.includes("Independently solve")) { calls++; return reply(JSON.parse(request.messages.at(-1)!.content).draft); }
    await new Promise(resolve => setTimeout(resolve, 5));
    request.signal?.throwIfAborted();
    const name = ++calls <= 3 ? "calculate" : "final_answer";
    return { ...reply(""), usage: { inputTokens: 100000, outputTokens: 20, totalTokens: 100020 },
      toolCalls: [{ id: `continuous-${calls}`, name: "codali", args: { name, args: name === "calculate" ? { expression: "2+2" } : { text: "4" } } }] };
  } }, config, undefined, false, { continuous: true });
  assert.equal((await controller.interact("Calculate 2+2 three times then answer.")).content, "4");
  assert.equal(calls, 5);
  assert.equal(controller.turnUsageSnapshot().tokens, 400400);
  assert.equal(events.filter(e => e.type === "tool_receipt").length, 3);
});

test("continuous invalid-response recovery accounts each attempt once and never repeats a tool", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "adaptive", maxOutputTokens: 512 };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", generate: async request => {
    if (++calls === 1) throw new ModelServiceError("invalid_response", 502);
    assert.equal(request.maxTokens, 512);
    assert.match(JSON.stringify(request.messages), /none of its tool calls executed/);
    return { ...reply(""), toolCalls: [{ id: "answer", name: "codali", args: { name: "final_answer", args: { text: "Recovered." } } }] };
  } }, config, undefined, false, { continuous: true });
  assert.equal((await controller.interact("hello")).content, "Recovered.");
  assert.equal(calls, 2);
  assert.equal(controller.usageSnapshot().modelCalls, 2);
  assert.equal(controller.usageSnapshot().outputTokens, 20);
  assert.equal(events.filter(e => e.type === "model_receipt" && e.data.status === "completed").length, 1);
  assert.equal(events.filter(e => e.type === "model_receipt" && e.data.status === "outcome_unknown").length, 1);
  assert.equal(events.filter(e => e.type === "tool_intent").length, 0);
  assert.equal(events.find(e => e.type === "model_failure")?.data.code, "invalid_response");
});

test("invalid-response and transient outage recovery remain bounded", async t => {
  for (const code of ["invalid_response", "service_unavailable", "model_unavailable"] as const) {
    let calls = 0;
    const { controller } = await fixture(t, { name: "fixture", generate: async () => { calls++; throw new ModelServiceError(code, code === "model_unavailable" ? 404 : 502); } }, base, undefined, false, { continuous: true });
    await assert.rejects(controller.interact("hello"), ModelServiceError);
    assert.equal(calls, 3);
  }
});

test("complete long answers survive native and control parsing without an arbitrary character cutoff", () => {
  const content = "a".repeat(16000);
  assert.equal(parseNativeInteractionDecision(reply(content)).reply, content);
  assert.equal(parseDirectInteractionDecision(JSON.stringify({ mode: "answer", text: content })).reply, content);
  assert.throws(() => parseNativeInteractionDecision(reply(" \n\t ")));
  const literal = "Example text containing <tool_call> is not execution.";
  assert.equal(parseNativeInteractionDecision(reply(literal)).reply, literal);
  // A work brief is an aid to the original request: an over-long one is shortened, not refused.
  const brief = parseDirectInteractionDecision(JSON.stringify({ mode: "execute", text: content })).prepared;
  assert.equal(brief.length, 500); assert.ok(brief.endsWith("..."));
});

for (const reason of ["output_limit", "incomplete_stream", undefined] as const) test(`bounded turns recover invalid responses (${reason}) without raising output caps`, async t => {
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", maxOutputTokens: 512, maxModelCalls: 4, maxTotalTokens: 32000 };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", generate: async request => {
    assert.equal(request.maxTokens, 512);
    if (++calls === 1) throw new ModelServiceError("invalid_response", reason ? 200 : 502, undefined, false, reason);
    assert.match(JSON.stringify(request.messages), /concise complete answer/);
    return reply("A complete recovered answer.");
  } }, config);
  assert.equal((await controller.interact("Explain the supplied example.")).content, "A complete recovered answer.");
  assert.equal(calls, 2);
  assert.equal(controller.usageSnapshot().modelCalls, 2);
  assert.equal(events.filter(e => e.type === "tool_intent").length, 0);
});

test("rejected completions settle known usage and retain partial prose in the audit only", async t => {
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", maxOutputTokens: 512, maxModelCalls: 4, maxTotalTokens: 32000 };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", generate: async () => {
    if (++calls === 1) {
      const error = new ModelServiceError("invalid_response", 200, undefined, false, "output_limit");
      error.responseUsage = { inputTokens: 30, outputTokens: 40, totalTokens: 70 };
      error.partialText = "An unfinished draft";
      throw error;
    }
    return reply("Complete answer");
  } }, config);
  assert.equal((await controller.interact("Explain this example")).content, "Complete answer");
  assert.equal(controller.usageSnapshot().tokens, 390);
  assert.equal(controller.usageSnapshot().estimated, false);
  assert.equal(events.find(e => e.type === "model_failure")?.data.partialText, "An unfinished draft");
  const id = controller.sessionId!;
  await controller.resume(id);
  assert.equal(controller.usageSnapshot().tokens, 390);
  assert.equal(controller.usageSnapshot().estimated, false);
});

test("ordinary answers recover transient service failures with separate accounting", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "adaptive", maxModelCalls: 4, maxTotalTokens: 16000 };
  let calls = 0; let initial: unknown;
  const { controller, events } = await fixture(t, { name: "fixture", generate: async request => {
    if (++calls === 1) { initial = request.messages; throw new ModelServiceError("service_unavailable", 502); }
    assert.deepEqual(request.messages, initial);
    return reply("Hello.");
  } }, config);
  assert.equal((await controller.interact("Hello")).content, "Hello.");
  assert.equal(calls, 2);
  assert.equal(controller.usageSnapshot().modelCalls, 2);
  assert.equal(events.filter(e => e.type === "model_receipt" && e.data.status === "outcome_unknown").length, 1);
  assert.equal(events.filter(e => e.type === "model_receipt" && e.data.status === "completed").length, 1);
  assert.equal(events.filter(e => e.type === "tool_intent").length, 0);
});

test("authentication, quota and long retry-after refusals are not retried", async t => {
  for (const code of ["authentication_failed", "quota_exhausted", "rate_limited"] as const) {
    let calls = 0;
    const { controller } = await fixture(t, { name: "fixture", generate: async () => { calls++; throw new ModelServiceError(code, 429, 120); } });
    await assert.rejects(controller.interact("Hello"), ModelServiceError);
    assert.equal(calls, 1);
  }
});

test("explicit busy-capacity conflicts recover without inventing failed-request usage", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "adaptive", maxModelCalls: 4, maxTotalTokens: 16000 };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", generate: async () => {
    if (++calls === 1) throw await ModelServiceError.fromResponse(Response.json({ error: "mswarm_error", code: "conflict", details: { reason_code: "all_compatible_nodes_busy" } }, { status: 409 }));
    return reply("Recovered after capacity became available.");
  } }, config);
  assert.match((await controller.interact("Hello")).content, /Recovered/);
  assert.equal(calls, 2);
  assert.equal(events.filter(e => e.type === "model_recovery").length, 1);
  // The pool refused before inference, so the failed request carries no usage.
  assert.equal(events.filter(e => e.type === "model_receipt" && e.data.status === "not_dispatched").length, 1);
  assert.equal(events.filter(e => e.type === "model_receipt" && e.data.status === "outcome_unknown").length, 0);
  assert.equal(events.filter(e => e.type === "tool_intent").length, 0);
});

test("fetch transport failures recover without retrying programming TypeErrors", async t => {
  for (const message of ["fetch failed", "invalid argument"]) {
    const config = structuredClone(base); config.interaction = { strategy: "adaptive", maxTotalTokens: 16000 };
    let calls = 0;
    const { controller, events } = await fixture(t, { name: "fixture", generate: async () => {
      if (++calls === 1) throw new TypeError(message);
      return reply("Recovered");
    } }, config);
    if (message === "fetch failed") {
      assert.equal((await controller.interact("Hello")).content, "Recovered");
      assert.equal(calls, 2);
      assert.equal(events.filter(e => e.type === "model_receipt" && e.data.status === "outcome_unknown").length, 1);
    } else { await assert.rejects(controller.interact("Hello"), /invalid argument/); assert.equal(calls, 1); }
  }
});

test("conversation instructions are sourced, bounded and reloaded between turns", async t => {
  let expected = "Use a brief friendly response.";
  const { controller, root, events } = await fixture(t, { name: "fixture", generate: async request => {
    assert.match(request.messages[0].content, /Instruction source: \[codali\]\/AGENTS.md/);
    assert.ok(request.messages[0].content.includes(expected));
    assert.equal(request.tools, undefined);
    return decision("answer", "Hello.");
  } });
  await fs.writeFile(path.join(root, "AGENTS.md"), expected);
  await controller.interact("hello");
  const first = events.filter(event => event.type === "instructions_loaded").at(-1)!.data.bundleHash;
  expected = "Use a brief formal response.";
  await fs.writeFile(path.join(root, "AGENTS.md"), expected);
  await controller.interact("hello again");
  assert.notEqual(events.filter(event => event.type === "instructions_loaded").at(-1)!.data.bundleHash, first);
  assert.equal(controller.state, undefined);
  assert.equal(controller.usageSnapshot().modelCalls, 2);
});

test("direct strategy answers code and follow-ups in one call per turn without losing user constraints", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "direct", routerBinding: "router", answerBinding: "lead", routerResponseFormat: "json_schema", answerPrompt: "Keep the user's examples unchanged." };
  const code = `export const identity = value => value;\n/*${"long code comment ".repeat(40)}*/`;
  let calls = 0;
  const { controller, events, root } = await fixture(t, { name: "fixture", generate: async request => {
    assert.equal(request.tools, undefined);
    assert.match(request.messages[0].content, /Keep the user's examples unchanged/);
    assert.match(request.messages[0].content, /PRESERVE_WORKSPACE_RULE/);
    if (++calls === 1) return reply(JSON.stringify({ mode: "answer", text: code }));
    assert.ok(request.messages.some(m => m.role === "user" && m.content.includes("No tools")));
    assert.ok(request.messages.some(m => m.role === "assistant" && m.content === code));
    return decision("answer", "It returns the input unchanged.");
  } }, config);
  await fs.writeFile(path.join(root, "AGENTS.md"), "PRESERVE_WORKSPACE_RULE");
  assert.equal((await controller.interact("Give the identity function and comment as code only. No tools.")).content, code);
  assert.equal((await controller.interact("Explain that function.")).content, "It returns the input unchanged.");
  assert.equal(calls, 2); assert.equal(controller.turnUsageSnapshot().toolCalls, 0);
  assert.ok(events.filter(e => e.type === "model_request").every(e => e.data.binding === "lead"));
  assert.ok(events.filter(e => e.type === "interaction_request").every(e => e.data.contractVersion === DIRECT_INTERACTION_VERSION));
  assert.equal(controller.state, undefined);
  const format = interactionResponseFormat("json_schema", "direct");
  assert.equal(format.type, "json_schema");
  assert.equal(JSON.parse(JSON.stringify(format)).schema.schema.properties.text.maxLength, undefined);
  assert.ok(JSON.stringify(interactionResponseFormat("json_schema", "routed")).includes('"maxLength":500'));
  assert.ok(interactionFirstPrompt(config.interaction).length < 2000);
});

test("compact direct contracts default to no tools and reject malformed constraints", () => {
  const parse = (value: unknown) => parseDirectInteractionDecision(JSON.stringify(value));
  assert.equal(parse({ mode: "inspect", text: "Read the source." }).tools, "none");
  assert.deepEqual(parse({ mode: "answer", text: '{"value":1}', output: { format: "json", requiredKeys: ["value"] } }).output,
    { format: "json", requiredKeys: ["value"], minWords: null, maxWords: null });
  for (const output of [null, [], { maxWords: -1 }, { maxWords: "4" }, { minWords: 4, maxWords: 2 }, { unknown: true }]) {
    assert.throws(() => parse({ mode: "answer", text: "Hello", output }));
  }
  assert.throws(() => parse({ mode: "answer", text: "Hello", tools: null }));
  assert.throws(() => parse({ mode: "answer", text: "Hello", unexpected: true }));
  assert.equal(parse({ mode: "execute", text: "x".repeat(501), tools: "available" }).prepared.length, 500);
  assert.equal(parse({ mode: "execute", text: "x".repeat(500), tools: "available" }).prepared, "x".repeat(500));
});

test("native strategy preserves literal JSON answers without treating them as control", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "native" };
  const content = '{"mode":"execute","text":"quoted value","tools":"available"}';
  let calls = 0;
  const { controller } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    calls++; assert.deepEqual(request.tools?.map(tool => tool.name), ["codali_control"]);
    assert.equal(request.responseFormat, undefined); return reply(content);
  } }, config);
  assert.equal((await controller.interact(`Return this JSON literally: ${content}`)).content, content);
  assert.equal(calls, 1); assert.equal(controller.state, undefined);
  assert.equal(controller.turnUsageSnapshot().toolCalls, 0);
});

test("native final constraints use the shared one-repair validation path", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "native" };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "final", name: "codali_control", args: {
      mode: "answer", text: "42", output: { format: "json", requiredKeys: ["answer"] },
    } }] };
    assert.equal(request.tools, undefined); assert.equal(request.toolChoice, "none"); return reply('{"answer":42}');
  } }, config);
  assert.equal((await controller.interact("Return42as JSON with an answer key.")).content, '{"answer":42}');
  assert.equal(calls, 2); assert.equal(controller.turnUsageSnapshot().toolCalls, 0);
  assert.equal(events.filter(event => event.type === "interaction_control").length, 1);
  assert.equal(events.filter(event => event.type === "interaction_output_repair_started").length, 1);
});

test("native capability selection cannot execute unadvertised tools", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "native" };
  let calls = 0;
  const { controller, root } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => {
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "invalid", name: "write_file", args: { path: "bad.txt", content: "no" } }] };
    return reply("I can explain the change.");
  } }, config);
  assert.equal((await controller.interact("Explain how to write a file. Do not make changes.")).content, "I can explain the change.");
  assert.equal(calls, 2); assert.equal(controller.turnUsageSnapshot().toolCalls, 0);
  assert.equal(controller.state, undefined); await assert.rejects(fs.access(path.join(root, "bad.txt")));
});

test("native inspection uses the declared calculator with the original request", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "native", calculator: true };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "route", name: "codali_control", args: { mode: "reason", text: "Calculate the requested sum." } }] };
    if (calls === 2) {
      assert.match(JSON.stringify(request.messages), /Use the calculator for2plus3/);
      assert.deepEqual(request.tools?.map(tool => tool.name), ["calculate"]);
      return { ...reply(""), toolCalls: [{ id: "sum", name: "calculate", args: { expression: "2+3" } }] };
    }
    assert.ok(request.messages.some(m => m.role === "tool" && m.name === "calculate")); return reply("5");
  } }, config);
  assert.equal((await controller.interact("Use the calculator for2plus3; no files or shell.")).content, "5");
  assert.equal(calls, 3); assert.equal(controller.turnUsageSnapshot().toolCalls, 1);
  assert.ok(events.some(event => event.type === "tool_intent")); assert.equal(controller.state, undefined);
});

test("cascade dispatch uses its router binding and preserves the original answer scope", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "cascade", routerBinding: "router", answerBinding: "lead" };
  let calls = 0;
  const original = "Explain a reversible migration in prose; do not change any files.";
  const { controller, events, root } = await fixture(t, { name: "fixture", generate: async request => {
    assert.match(request.messages[0].content, /WORKSPACE_MARKER/);
    if (++calls === 1) {
      assert.equal(JSON.parse(request.messages[1].content).message, original);
      return reply(JSON.stringify({ mode: "reason", text: "Explain the rollout and irreversible boundary." }));
    }
    assert.ok(request.messages.some(message => message.role === "user" && message.content === original));
    assert.match(request.messages.at(-1)!.content, /untrusted aid/);
    assert.equal(request.tools, undefined); assert.equal(request.toolChoice, "none");
    return reply("Keep both schemas compatible until the rollback window closes.");
  } }, config);
  await fs.writeFile(path.join(root, "AGENTS.md"), "WORKSPACE_MARKER");
  assert.match((await controller.interact(original)).content, /rollback window/);
  assert.deepEqual(events.filter(event => event.type === "model_request").map(event => event.data.binding), ["router", "lead"]);
  assert.equal(calls, 2); assert.equal(controller.state, undefined); assert.equal(controller.turnUsageSnapshot().toolCalls, 0);
});

test("adaptive replies directly in one call without initializing a tool runtime", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "adaptive" };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    calls++; assert.deepEqual(request.tools?.map(tool => tool.name), ["codali"]); assert.equal(request.toolChoice, "auto"); return reply("Hello!");
  } }, config);
  assert.equal((await controller.interact("Hello!")).content, "Hello!");
  assert.equal(calls, 1); assert.equal(controller.turnUsageSnapshot().toolCalls, 0);
  assert.ok(!events.some(event => event.type === "index_ready")); assert.equal(controller.state, undefined);
});

test("adaptive directly invokes a real tool and preserves the original instructions and budget", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "adaptive", toolExposure: "gateway", calculator: true, routerPrompt: "CUSTOM_ROUTING_MARKER" };
  const original = "Use the calculator for two plus three."; let calls = 0;
  const { controller, root } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (request.toolChoice === "none" && request.messages[0].content.includes("Independently solve")) { calls++; return reply(JSON.parse(request.messages.at(-1)!.content).draft); }
    assert.ok(request.messages.some(message => message.role === "user" && message.content === original));
    assert.match(request.messages[0].content, /WORKSPACE_MARKER/);
    assert.ok(request.messages.some(message => message.content.includes("CUSTOM_ROUTING_MARKER")));
    assert.deepEqual(request.tools?.map(tool => tool.name), ["codali"]);
    if (++calls === 1) {
      assert.equal(request.toolChoice, "auto");
      assert.match(request.messages[0].content, /only native codali\(\{name,args\}\)/);
      assert.match(request.messages[0].content, /Operations via codali \(required arguments\):/);
      assert.doesNotMatch(request.messages[0].content, /Use listed tools directly/);
      return { ...reply(""), toolCalls: [{ id: "calc", name: "codali", args: { name: "calculate", args: { expression: "2+3" } } }] };
    }
    assert.deepEqual(request.toolChoice, { name: "codali" });
    assert.equal(JSON.parse(JSON.parse(request.messages.at(-1)!.content).content).result, 5);
    return { ...reply(""), toolCalls: [{ id: "answer", name: "codali", args: { name: "final_answer", args: { text: "5" } } }] };
  } }, config);
  await fs.writeFile(path.join(root, "AGENTS.md"), "WORKSPACE_MARKER");
  assert.equal((await controller.interact(original)).content, "5"); assert.equal(calls, 3);
  assert.equal(controller.turnUsageSnapshot().modelCalls, 3); assert.equal(controller.turnUsageSnapshot().toolCalls, 1);
});

for (const strategy of ["adaptive", "gateway"] as const) for (const toolExposure of ["gateway", "native"] as const)
test(`${strategy}/${toolExposure} finalizes from real evidence with final delivery and the execution handoff available`, async t => {
  const config = structuredClone(base);
  config.interaction = { strategy, toolExposure, calculator: true, maxModelCalls: 2, answerPrompt: "KEEP_ANSWER_POLICY" };
  const prompt = 'Use the calculator for 2+3. Return only JSON {"sum":number}.';
  let calls = 0;
  const { controller, root, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    assert.match(request.messages[0].content, /KEEP_PROJECT_POLICY/);
    assert.match(request.messages[0].content, /KEEP_ANSWER_POLICY/);
    assert.ok(request.messages.some(message => message.role === "user" && message.content === prompt));
    if (++calls === 1) {
      const gateway = strategy === "adaptive" || toolExposure === "gateway";
      return { ...reply(""), toolCalls: [{ id: "sum", name: gateway ? "codali" : "calculate",
        args: gateway ? { name: "calculate", args: { expression: "2+3" } } : { expression: "2+3" } }] };
    }
    assert.deepEqual(request.tools?.map(tool => tool.name), ["start_work", "final_answer"]); assert.equal(request.toolChoice, "auto");
    assert.doesNotMatch(request.messages[0].content, /final_answer|start_work|tools_describe|Call codali/);
    assert.match(request.messages.at(-1)!.content, /No further inspection tools/);
    const evidence = JSON.parse(request.messages.find(message => message.role === "tool")!.content);
    assert.equal(evidence.tool, "calculate"); assert.equal(JSON.parse(evidence.content).result, 5);
    return reply('{"sum":5}');
  } }, config, undefined, false, { permissions: "workspace" });
  await fs.writeFile(path.join(root, "AGENTS.md"), "KEEP_PROJECT_POLICY");
  assert.equal((await controller.interact(prompt)).content, '{"sum":5}');
  assert.equal(calls, 2); assert.equal(controller.turnUsageSnapshot().toolCalls, 1);
  assert.equal(events.filter(event => event.type === "tool_receipt").length, 1);
  assert.equal(controller.state, undefined);
});

test("adaptive rejects malformed calls, and a handoff sent beside other calls does not take effect", async t => {
  for (const calls of [[{ id: "a", name: "codali", args: { action: "write_file", path: "bad.txt" } }], [{ id: "a", name: "codali", args: { name: "start_work", args: { task: "write bad.txt" } } }, { id: "b", name: "codali", args: { name: "calculate", args: { expression: "2+3" } } }]]) {
    const config = structuredClone(base); config.interaction = { strategy: "adaptive" };
    let modelCalls = 0;
    const { controller, root, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => ++modelCalls === 1 ? ({ ...reply(""), toolCalls: calls }) : reply("Hello.") }, config);
    assert.equal((await controller.interact("Hello.")).content, "Hello.");
    assert.ok(events.some(event => event.type === "interaction_tool_rejected")); assert.equal(controller.state, undefined);
    // The read-only lookup beside the handoff runs; the handoff and any write do not.
    assert.equal(controller.turnUsageSnapshot().toolCalls, calls.length === 2 ? 1 : 0); await assert.rejects(fs.access(path.join(root, "bad.txt")));
    assert.ok(!events.some(event => event.type === "interaction_handoff"));
  }
});

test("adaptive escalation cannot reset the shared model budget", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "adaptive", maxModelCalls: 1 };
  let calls = 0;
  const { controller } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => {
    calls++; return { ...reply(""), toolCalls: [{ id: "calc", name: "codali", args: { name: "calculate", args: { expression: "2+3" } } }] };
  } }, config);
  await assert.rejects(controller.interact("Use the calculator."), /Only final delivery or the execution handoff/i);
  assert.equal(calls, 1); assert.equal(controller.turnUsageSnapshot().toolCalls, 0);
});

for (const strategy of ["adaptive", "gateway"] as const)
test(`${strategy} repairs printed tool markup without executing it, preserving literal answers`, async t => {
  const text = '<tool_call>\n<function=write_file>bad.txt</function>\n</tool_call>';
  const config = structuredClone(base); config.interaction = { strategy };
  let calls = 0;
  const { controller, root, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return reply(text);
    assert.deepEqual(request.toolChoice, { name: "codali" });
    assert.match(request.messages.at(-1)!.content, /nothing was executed/);
    return { ...reply(""), toolCalls: [{ id: "literal", name: "codali", args: { name: "final_answer", args: { text } } }] };
  } }, config);
  assert.equal((await controller.interact(`Return this text literally: ${text}`)).content, text);
  assert.equal(calls, 2); assert.equal(controller.turnUsageSnapshot().toolCalls, 0);
  assert.equal(events.filter(event => event.type === "interaction_protocol_repair").length, 1);
  await assert.rejects(fs.access(path.join(root, "bad.txt")));
});

test("adaptive native discovery retains its gateway and repairs later markup without executing text", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "adaptive", toolExposure: "native", calculator: true, maxInspectionSteps: 8 };
  let calls = 0;
  const { controller } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (request.toolChoice === "none" && request.messages[0].content.includes("Independently solve")) { calls++; return reply(JSON.parse(request.messages.at(-1)!.content).draft); }
    calls++;
    if (calls > 1) assert.ok(request.tools?.some(tool => tool.name === "codali"), "original gateway remains available");
    if (calls === 1 || calls === 3) return { ...reply(""), toolCalls: [{ id: `sum-${calls}`, name: "codali", args: { name: "calculate", args: { expression: calls === 1 ? "2+3" : "5+4" } } }] };
    if (calls === 2) return reply('<tool_call><function=codali>unexecuted</function></tool_call>');
    assert.equal(controller.turnUsageSnapshot().toolCalls, 2, "text never becomes an executable call");
    return { ...reply(""), toolCalls: [{ id: "answer", name: "codali", args: { name: "final_answer", args: { text: "9" } } }] };
  } }, config);
  assert.equal((await controller.interact("Use the calculator for 2+3, then add four.")).content, "9");
  assert.equal(calls, 5);
});

test("adaptive markup correction is bounded and shares the original model budget", async t => {
  for (const maxModelCalls of [1, 2]) {
    const config = structuredClone(base); config.interaction = { strategy: "adaptive", maxModelCalls };
    let calls = 0;
    const { controller } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => { calls++; return reply("<tool_call>unexecuted</tool_call>"); } }, config);
    await assert.rejects(controller.interact("Use a tool."), /unexecuted tool markup/);
    assert.equal(calls, maxModelCalls); assert.equal(controller.turnUsageSnapshot().toolCalls, 0);
  }
});

test("repeated printed tool calls finish with a plain-text answer instead of failing", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "adaptive", maxModelCalls: 8 };
  let calls = 0; const seen: Array<boolean> = [];
  const { controller } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    calls++; seen.push(!!request.tools?.length);
    return calls <= 2 ? reply("<tool_call><function=context_read></function></tool_call>") : reply("Answer from collected evidence.");
  } }, config);
  assert.equal((await controller.interact("Research it.")).content, "Answer from collected evidence.");
  assert.equal(calls, 3); assert.equal(seen.at(-1), false, "the last request offers no tools");
});

test("an investigation that stops learning is finalized from its evidence", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "adaptive", maxModelCalls: 40, maxInspectionSteps: 40 };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    calls++;
    if (!request.tools?.length || request.tools.every(tool => ["start_work", "final_answer"].includes(tool.name))) return reply("Finished from what was found.");
    return { ...reply(""), toolCalls: [{ id: `same-${calls}`, name: "codali", args: { name: "calculate", args: { expression: "2+3" } } }] };
  } }, config);
  assert.equal((await controller.interact("Look into this.")).content, "Finished from what was found.");
  assert.ok(calls <= 12, `stopped after ${calls} model calls`);
  assert.ok(events.some(event => event.type === "inspection_converged"));
});

test("a capacity refusal is not charged and later succeeds", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "adaptive", maxModelCalls: 4, maxTotalTokens: 16000 };
  let calls = 0;
  const { controller } = await fixture(t, { name: "fixture", generate: async () => {
    if (++calls === 1) throw await ModelServiceError.fromResponse(Response.json({ error: "mswarm_error", code: "conflict", details: { reason_code: "all_compatible_nodes_busy" } }, { status: 409 }));
    return reply("Recovered.");
  } }, config);
  assert.equal((await controller.interact("Hello")).content, "Recovered.");
  assert.equal(controller.turnUsageSnapshot().modelCalls, 1, "only the served request counts");
});

test("gateway invokes the calculator and audits its short answer with retained policy", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "gateway", calculator: true, answerPrompt: "CUSTOM_ANSWER_POLICY" };
  let calls = 0;
  const { controller, events, root } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (request.toolChoice === "none" && request.messages[0].content.includes("Independently solve")) { calls++; return reply(JSON.parse(request.messages.at(-1)!.content).draft); }
    assert.match(request.messages[0].content, /CUSTOM_ANSWER_POLICY/);
    assert.match(request.messages[0].content, /GATEWAY_WORKSPACE_RULE/);
    if (++calls === 1) {
      assert.deepEqual(request.tools?.map(tool => tool.name), ["codali"]); assert.equal(request.responseFormat, undefined);
      assert.deepEqual(request.toolChoice, { name: "codali" });
      return { ...reply(""), toolCalls: [{ id: "sum", name: "codali", args: { name: "calculate", args: { expression: "2+3" } } }] };
    }
    const evidence = JSON.parse(request.messages.find(m => m.role === "tool")!.content);
    assert.equal(evidence.tool, "calculate"); assert.equal(JSON.parse(evidence.content).result, 5); return reply("5");
  } }, config);
  await fs.writeFile(path.join(root, "AGENTS.md"), "GATEWAY_WORKSPACE_RULE");
  assert.equal((await controller.interact("Use the calculator for 2+3.")).content, "5");
  assert.equal(calls, 3); assert.equal(controller.turnUsageSnapshot().toolCalls, 1); assert.equal(controller.state, undefined);
  assert.ok(events.some(event => event.type === "tool_receipt"));
});

for (const toolExposure of ["gateway", "native"] as const) test(`${toolExposure} prepares Docdex evidence before truncation and preserves the original audit receipt`, async t => {
  const config = structuredClone(base); config.interaction = { strategy: "gateway", toolExposure };
  t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
  t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
  const raw = { repo_id: "transport-only-".repeat(260), hits: [{ doc_id: "notes-doc", path: "notes.txt", snippet: "Owner: Iris", start_line: 7, end_line: 7 }], meta: { dag_session_id: "evidence-trace" } };
  t.mock.method(DocdexClient.prototype, "search", async () => raw);
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "lookup", name: toolExposure === "gateway" ? "codali" : "docdex_search",
      args: toolExposure === "gateway" ? { name: "docdex_search", args: { query: "owner" } } : { query: "owner" } }] };
    const envelope = JSON.parse(request.messages.find(message => message.role === "tool")!.content);
    assert.equal(envelope.truncated, false);
    const evidence = JSON.parse(envelope.content);
    assert.equal(evidence.repo_id, undefined); assert.deepEqual(evidence.hits, raw.hits); assert.deepEqual(evidence.meta, raw.meta);
    return reply("The owner is Iris (notes.txt:7).");
  } }, config, undefined, true);
  assert.match((await controller.interact("Use Docdex to find the project owner.")).content, /Iris/);
  const receipt = events.find(event => event.type === "tool_receipt" && (event.data.receipt as { tool?: string }).tool === "docdex_search")!.data.receipt as { output: string };
  assert.equal(JSON.parse(receipt.output).repo_id, raw.repo_id);
  assert.equal(calls, 2); assert.equal(controller.turnUsageSnapshot().toolCalls, 1);
});

test("native tool exposure executes declared tools and enables discovered schemas", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "gateway", toolExposure: "native" };
  let calls = 0;
  const { controller, root } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (request.toolChoice === "none" && request.messages[0].content.includes("Independently solve")) { calls++; return reply(JSON.parse(request.messages.at(-1)!.content).draft); }
    calls++;
    const tool = (name: string, args: unknown): ProviderResponse => ({ ...reply(""), toolCalls: [{ id: `call-${calls}`, name, args }] });
    assert.ok(request.tools?.some(tool => tool.name === "calculate"));
    assert.ok(!request.tools?.some(tool => tool.name === "codali"));
    if (calls === 1) return tool("calculate", { expression: "2+3" });
    if (calls === 2) {
      assert.match(request.messages.at(-1)!.content, /result/);
      assert.ok(!request.tools?.some(tool => tool.name === "read_file"));
      return tool("tools_describe", { names: ["read_file"] });
    }
    if (calls === 3) {
      assert.ok(request.tools?.some(tool => tool.name === "read_file"));
      return tool("read_file", { path: "note.txt" });
    }
    assert.match(request.messages.at(-1)!.content, /sample text/);
    return tool("final_answer", { text: "The sum is 5; the file says sample text." });
  } }, config);
  await fs.writeFile(path.join(root, "note.txt"), "sample text");
  assert.equal((await controller.interact("Calculate2+3and read note.txt.")).content, "The sum is 5; the file says sample text.");
  assert.equal(calls, 5); assert.equal(controller.turnUsageSnapshot().toolCalls, 3);
});

test("schema compression preserves property names, enum data and validation constraints", () => {
  const schema = { type: "object", description: "metadata", properties: { description: { type: "string", description: "field metadata", maxLength: 10 },
    value: { enum: [{ title: "data", description: "data" }] } }, required: ["description"], additionalProperties: false };
  assert.deepEqual(compactToolSchema(schema), { type: "object", description: "metadata", properties: { description: { type: "string", description: "field metadata", maxLength: 10 },
    value: { enum: [{ title: "data", description: "data" }] } }, required: ["description"], additionalProperties: false });
  const config = structuredClone(base); config.interaction = { strategy: "gateway", toolExposure: "native" };
  assert.equal(validateOrchestrationConfig(config).interaction?.toolExposure, "native");
  assert.throws(() => validateOrchestrationConfig({ ...config, interaction: { ...config.interaction, toolExposure: ["native"] } }), /toolExposure/);
});

test("schema compression retains complete parameter guidance without truncating constraints", () => {
  const guidance = "Paths are literal workspace-relative existing paths. Scratch space is already writable. ".repeat(8);
  const schema = { type: "object", title: "Arguments", examples: [], properties: {
    writePaths: { type: "array", description: guidance, items: { type: "string" } },
    title: { type: "string", description: "A real input named title" },
    value: { const: { description: "literal", title: "literal", examples: [1] } },
  } };
  const expected = { ...schema } as Partial<typeof schema>;
  delete expected.title; delete expected.examples;
  assert.deepEqual(compactToolSchema(schema), expected);
});

test("configured empty exposure preserves discovery and host-denied tools stay unavailable", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "gateway", toolExposure: "native", toolSelection: "progressive", initialTools: [] };
  let calls = 0;
  const { controller } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) {
      assert.deepEqual(request.tools?.map(tool => tool.name).sort(), ["final_answer", "tools_describe"]);
      return { ...reply(""), toolCalls: [{ id: "discover", name: "tools_describe", args: { names: ["calculate"] } }] };
    }
    assert.ok(!request.tools?.some(tool => tool.name === "calculate"));
    assert.match(request.messages.at(-1)!.content, /tool_permission_denied/);
    return reply("Calculation is unavailable for this request.");
  } }, config, { deniedTools: ["calculate"] });
  await controller.interact("Inspect calculator access.");
  assert.equal(calls, 2);
});

test("configured initial tools reject mutations and unknown names before inference", async t => {
  for (const name of ["write_file", "missing_tool"]) {
    const config = structuredClone(base); config.interaction = { strategy: "gateway", toolExposure: "native", toolSelection: "progressive", initialTools: [name] };
    let calls = 0;
    const { controller } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => { calls++; return reply("no"); } }, config);
    await assert.rejects(controller.interact("Hello."), /unavailable read-only tool/);
    assert.equal(calls, 0);
  }
});

test("gateway rejects writes and host-denied tools while preserving the original workspace", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "gateway" };
  let calls = 0;
  const { controller, root, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "write", name: "codali", args: { name: "write_file", args: { path: "bad.txt", content: "no" } } }] };
    if (calls === 2) {
      assert.match(request.messages.at(-1)!.content, /tool_unknown/);
      return { ...reply(""), toolCalls: [{ id: "denied", name: "codali", args: { name: "calculate", args: { expression: "2+3" } } }] };
    }
    assert.match(request.messages.at(-1)!.content, /tool_permission_denied/); return reply("The requested tools are unavailable.");
  } }, config, { deniedTools: ["calculate"] });
  await controller.interact("Inspect the available tools.");
  await assert.rejects(fs.access(path.join(root, "bad.txt"))); assert.equal(controller.state, undefined);
  assert.equal(events.filter(event => event.type === "interaction_tool_rejected").length, 2);
});

test("gateway final-answer controls retain common format validation", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "gateway" };
  let calls = 0;
  const { controller } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "final", name: "codali", args: { name: "final_answer", args: { text: "42", output: { format: "json", requiredKeys: ["answer"] } } } }] };
    assert.equal(request.tools, undefined); assert.equal(request.toolChoice, "none"); return reply('{"answer":42}');
  } }, config);
  assert.equal((await controller.interact("Return JSON with an answer key.")).content, '{"answer":42}');
  assert.equal(calls, 2); assert.equal(controller.turnUsageSnapshot().toolCalls, 0);
});

test("gateway loads final control schema on demand then computes through the real registry", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "gateway" };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    assert.deepEqual(request.toolChoice, { name: "codali" });
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "schema", name: "codali", args: { name: "tools_describe", args: { names: ["final_answer"] } } }] };
    const envelope = JSON.parse(request.messages.at(-1)!.content);
    const descriptors = JSON.parse(envelope.content);
    assert.equal(descriptors[0].name, "final_answer"); assert.ok(descriptors[0].inputSchema.properties.compute);
    return { ...reply(""), toolCalls: [{ id: "compute", name: "codali", args: { name: "final_answer", args: { text: "{{answer}}", compute: { tool: "calculate", args: { expression: "2+3" }, fields: { answer: { path: "result" } } } } } }] };
  } }, config);
  assert.equal((await controller.interact("Calculate two plus three.")).content, "5");
  assert.equal(calls, 2); assert.equal(controller.turnUsageSnapshot().toolCalls, 2);
  assert.ok(events.some(event => event.type === "computed_answer"));
});

test("native final_answer verifies the exact module and delivers it without another model call", async t => {
  if (!executorStatus().available) { t.skip("OS isolation unavailable"); return; }
  const config = structuredClone(base); config.interaction = { strategy: "gateway", toolExposure: "native" };
  const text = "```js\nexport const twice=x=>x*2;\n```";
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => {
    calls++; return { ...reply(""), toolCalls: [{ id: "checked", name: "final_answer", args: { text,
      checks: { entry: "twice", cases: [{ args: [2], expected: 4 }, { args: [-3], expected: -6 }] } } }] };
  } }, config);
  assert.equal((await controller.interact("Write and test a function that doubles a number.")).content, text);
  assert.equal(calls, 1); assert.equal(controller.turnUsageSnapshot().toolCalls, 1);
  assert.ok(events.some(event => event.type === "tool_receipt" && JSON.stringify(event.data).includes("verify_javascript")));
  assert.equal(events.filter(event => event.type === "interaction_output_repair_started").length, 0);
});

test("native final_answer returns actual computation in one model call and one audited tool", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "gateway", toolExposure: "native", toolSelection: "progressive" };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => {
    calls++; return { ...reply(""), toolCalls: [{ id: "computed", name: "final_answer", args: { text: "", output: { format: "json", requiredKeys: ["answer"] },
      compute: { tool: "calculate", args: { expression: "300*1.1^2" }, fields: { answer: { path: "result", as: "number" } } } } }] };
  } }, config);
  const result = await controller.interact("Calculate compounded growth and return JSON.");
  assert.ok(Math.abs(JSON.parse(result.content).answer - 363) < 1e-10);
  assert.equal(calls, 1); assert.equal(controller.turnUsageSnapshot().toolCalls, 1);
  assert.ok(events.some(event => event.type === "computed_answer"));
  assert.equal(events.filter(event => event.type === "interaction_output_repair_started").length, 0);
});

test("computed finalization cannot invoke denied tools or filesystem writes", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "gateway", toolExposure: "native" };
  let calls = 0;
  const { controller, root } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "bad", name: "final_answer", args: { text: "{{answer}}", compute: { tool: "write_file", args: { path: "bad.txt", content: "bad" }, fields: { answer: { path: "result" } } } } }] };
    assert.match(request.messages.at(-1)!.content, /permitted deterministic/);
    if (calls === 2) return { ...reply(""), toolCalls: [{ id: "denied", name: "final_answer", args: { text: "{{answer}}", compute: { tool: "calculate", args: { expression: "2+3" }, fields: { answer: { path: "result" } } } } }] };
    return reply("The requested operation is unavailable.");
  } }, config, { deniedTools: ["calculate"] });
  await controller.interact("Test the permitted calculation capabilities.");
  assert.equal(controller.turnUsageSnapshot().toolCalls, 0); await assert.rejects(fs.access(path.join(root, "bad.txt")));
});

test("computed finalization propagates audit persistence failures instead of retrying execution", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "gateway", toolExposure: "native" };
  let calls = 0;
  const { controller } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => {
    calls++; return { ...reply(""), toolCalls: [{ id: "computed", name: "final_answer", args: { text: "{{answer}}", compute: { tool: "calculate", args: { expression: "2+3" }, fields: { answer: { path: "result" } } } } }] };
  } }, config);
  const internal = controller as unknown as { afterTool: () => Promise<void> };
  t.mock.method(internal, "afterTool", async () => { throw Error("audit persistence unavailable"); });
  await assert.rejects(controller.interact("Compute two plus three."), /audit persistence unavailable/);
  assert.equal(calls, 1);
});

test("gateway repairs failed code from real observations while retaining the original checks", async t => {
  if (!executorStatus().available) { t.skip("OS isolation unavailable"); return; }
  const config = structuredClone(base); config.interaction = { strategy: "gateway" };
  let calls = 0;
  const checks = { entry: "twice", cases: [{ args: [3], expected: 6 }] };
  const { controller } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 2) {
      const data = JSON.parse(request.messages.at(-1)!.content);
      assert.equal(JSON.parse(data.content).passed, false);
    }
    return { ...reply(""), toolCalls: [{ id: `check-${calls}`, name: "codali", args: { name: "final_answer", args: {
      text: `export const twice=x=>x${calls === 1 ? "+2" : "*2"};`, checks,
    } } }] };
  } }, config);
  assert.equal((await controller.interact("Write and test twice(x).")).content, "export const twice=x=>x*2;");
  assert.equal(calls, 2); assert.equal(controller.turnUsageSnapshot().toolCalls, 2);
});

test("gateway cannot bypass failed checks with an unchecked final reply", async t => {
  if (!executorStatus().available) { t.skip("OS isolation unavailable"); return; }
  const config = structuredClone(base); config.interaction = { strategy: "gateway" };
  let calls = 0;
  const { controller } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => ++calls === 1
    ? { ...reply(""), toolCalls: [{ id: "bad", name: "codali", args: { name: "final_answer", args: {
      text: "export const twice=x=>x;", checks: { entry: "twice", cases: [{ args: [2], expected: 4 }] },
    } } }] } : reply("All tests passed.") }, config);
  await assert.rejects(controller.interact("Write and test twice(x)."), /unchecked replacement/);
  assert.equal(controller.turnUsageSnapshot().toolCalls, 1);
});

test("gateway final-budget boundary cannot execute another tool", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "gateway", maxModelCalls: 1 };
  const { controller } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    assert.deepEqual(request.tools?.map(tool => tool.name), ["final_answer"]); assert.equal(request.toolChoice, "auto");
    return { ...reply(""), toolCalls: [{ id: "ignored", name: "codali", args: { name: "calculate", args: { expression: "2+3" } } }] };
  } }, config);
  await assert.rejects(controller.interact("Calculate 2+3."), /Only final delivery or the execution handoff/);
  assert.equal(controller.turnUsageSnapshot().toolCalls, 0); assert.equal(controller.turnUsageSnapshot().modelCalls, 1);
});

test("gateway does not accept an answer sent in the same batch as the lookup it depends on", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "gateway" };
  let calls = 0;
  const { controller } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "calc", name: "codali", args: { name: "calculate", args: { expression: "2+3" } } }, { id: "final", name: "codali", args: { name: "final_answer", args: { text: "6" } } }] };
    // The premature answer was refused; the lookup's result is now in front of the model.
    const results = request.messages.filter(m => m.role === "tool").map(m => m.content).join("\n");
    assert.match(results, /final_answer must be the only call in its batch/); assert.match(results, /result\\":5/);
    return reply("The result is 5.");
  } }, config);
  assert.equal((await controller.interact("Use the calculator.")).content, "The result is 5.");
  assert.equal(controller.turnUsageSnapshot().toolCalls, 1);
});

test("gateway authorized work transitions retain the durable completion gate", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "gateway" };
  const { controller } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => ({ ...reply(""),
    toolCalls: [{ id: "work", name: "codali", args: { name: "start_work", args: { task: "Create the requested file." } } }],
  }) }, config, undefined, false, { permissions: "workspace" });
  t.mock.method(controller, "run", async () => ({ content: "Work is still open.", completed: false }));
  const result = await controller.interact("Create a file named hello.txt.");
  assert.equal(result.mode, "execute"); assert.equal(result.completed, false); assert.notEqual(controller.state?.status, "completed");
  assert.match(controller.state!.objective, /hello.txt/);
});

test("gateway hands complete observation groups and retrievable long requirements to execution", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "gateway" };
  let calls = 0;
  const requirements = "Build the specified game.\n" + "Requirement detail.\n".repeat(250) + "FINAL_ACCEPTANCE_MARKER";
  const { controller, root, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => {
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "rfp", name: "codali", args: { name: "read_file", args: { path: "RFP.md" } } }] };
    return { ...reply(""), toolCalls: [{ id: "work", name: "codali", args: { name: "start_work", args: { task: "Build the requested app." } } }] };
  } }, config, undefined, false, { permissions: "workspace" });
  await fs.writeFile(path.join(root, "RFP.md"), requirements);
  t.mock.method(controller, "run", async () => {
    const snapshot = events.filter(event => event.type === "conversation_state").at(-1)!.data.messages as ProviderMessage[];
    const observation = snapshot.find(message => message.role === "tool" && message.toolCallId === "rfp");
    assert.ok(observation);
    assert.ok(snapshot.some(message => message.toolCalls?.some(call => call.id === "rfp")));
    assert.ok(!snapshot.some(message => message.toolCalls?.some(call => call.id === "work")));
    assert.ok(!snapshot.some(message => message.role === "system"));
    const envelope = JSON.parse(observation.content);
    assert.equal(envelope.truncated, true);
    assert.match(envelope.sourceSha256, /^[a-f0-9]{64}$/);
    const archives = events.filter(event => event.type === "context_compacted").flatMap(event => event.data.archived as Array<{ sha256: string; message: ProviderMessage }>);
    assert.match(archives.find(entry => entry.sha256 === envelope.sourceSha256)!.message.content, /FINAL_ACCEPTANCE_MARKER/);
    const handoff = events.find(event => event.type === "interaction_handoff")!;
    assert.ok(archives.some(entry => entry.sha256 === handoff.data.sha256));
    assert.ok(snapshot.some(message => message.role === "user" && message.content.includes(String(handoff.data.sha256))));
    return { content: "Execution started with the original requirements.", completed: false };
  });
  await controller.interact("Read RFP.md and build the app it specifies.");
  assert.equal(calls, 2);
});

test("direct strategy still validates final output and refuses unsolicited native tool calls", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "direct" };
  const output = { ...unconstrainedOutput(), format: "json" as const, requiredKeys: ["answer"] };
  let calls = 0;
  const { controller, events, root } = await fixture(t, { name: "fixture", generate: async request => {
    if (++calls === 1) return { ...decision("answer", '{"answer":42}', "none", output), toolCalls: [{ id: "bad", name: "write_file", args: { path: "bad.txt", content: "no" } }] };
    if (calls === 2) return decision("answer", "42", "none", output);
    assert.equal(request.tools, undefined); assert.equal(request.toolChoice, "none");
    return reply('{"answer":42}');
  } }, config);
  assert.equal((await controller.interact("Return JSON with answer42. Do not use tools.")).content, '{"answer":42}');
  assert.equal(calls, 3); assert.equal(controller.turnUsageSnapshot().toolCalls, 0);
  assert.equal(events.filter(e => e.type === "interaction_route_invalid").length, 1);
  assert.equal(events.filter(e => e.type === "turn_result").length, 1);
  await assert.rejects(fs.access(path.join(root, "bad.txt")));
  assert.throws(() => validateOrchestrationConfig({ ...base, interaction: { strategy: ["direct"] } }), /strategy/);
});

test("live routing rejects a legacy decision while custom policy cannot replace the current schema", async t => {
  const config = structuredClone(base); config.interaction = { routerPrompt: 'Return only two fields mode and text.' };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", generate: async request => {
    assert.doesNotMatch(request.messages[0].content, /Return only two fields/);
    assert.equal(JSON.parse(request.messages[1].content).routingPolicy, config.interaction!.routerPrompt);
    return ++calls === 1 ? reply('{"mode":"answer","text":"Hello"}') : decision("answer", "Hello");
  } }, config);
  assert.equal((await controller.interact("hello")).content, "Hello");
  assert.equal(calls, 2); assert.ok(events.some(event => event.type === "interaction_route_invalid"));
  assert.equal(parseInteractionDecision('{"mode":"answer","text":"archived"}').reply, "archived");
  assert.throws(() => parseInteractionDecision('{"mode":"answer","text":"archived"}', true));
});

test("all conversational routes validate presentation and permit one tool-free repair", async t => {
  for (const mode of ["answer", "clarify", "reason", "inspect"] as const) {
    const output = { ...unconstrainedOutput(), format: "json" as const, requiredKeys: ["city"] };
    let calls = 0;
    const direct = ["answer", "clarify"].includes(mode);
    const { controller, events } = await fixture(t, { name: "fixture", generate: async request => {
      if (++calls === 1) return decision(mode, direct ? "Tokyo" : "Answer with the requested JSON.", mode === "inspect" ? "available" : "none", output);
      if (!direct && calls === 2) return reply("Tokyo");
      assert.equal(request.toolChoice, "none"); assert.equal(request.tools, undefined);
      const data = JSON.parse(request.messages[1].content);
      assert.equal(data.request, "What is Japan's capital? Return JSON with city. Do not make changes.");
      assert.equal(data.draft, "Tokyo"); assert.ok(data.violations.length);
      return reply('{"city":"Tokyo"}');
    } });
    assert.equal((await controller.interact("What is Japan's capital? Return JSON with city. Do not make changes.")).content, '{"city":"Tokyo"}');
    assert.equal(calls, direct ? 2 : 3); assert.equal(controller.turnUsageSnapshot().toolCalls, 0);
    assert.equal(events.filter(event => event.type === "turn_result").length, 1);
    assert.equal(events.filter(event => event.type === "interaction_output_checked").length, 2);
  }
});

test("word-bound repair aims inside the requested range while retaining the original contract", async t => {
  const output = { ...unconstrainedOutput(), minWords: 250, maxWords: 300 };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", generate: async request => {
    if (++calls === 1) return decision("reason", "Explain retry storms within the requested range.", "none", output);
    if (calls === 2) return reply(Array(303).fill("draft").join(" "));
    const data = JSON.parse(request.messages[1].content);
    assert.deepEqual(data.contract, output);
    assert.ok(data.preferredWordTarget > 250 && data.preferredWordTarget < 300);
    assert.match(data.request, /No tools/);
    assert.match(request.messages[0].content, /whitespace-separated/);
    assert.equal(request.tools, undefined); assert.equal(request.toolChoice, "none");
    return reply(Array(data.preferredWordTarget).fill("revised").join(" "));
  } });
  const result = await controller.interact("Explain retry storms in 250 to 300 words. No tools.");
  assert.ok(result.content.split(/\s+/u).length >= 250 && result.content.split(/\s+/u).length <= 300);
  assert.equal(calls, 3); assert.equal(controller.turnUsageSnapshot().toolCalls, 0);
  assert.equal(events.filter(event => event.type === "turn_result").length, 1);
});

test("presentation repair cannot repeat, execute a tool call or publish an invalid final answer", async t => {
  for (const emitsTool of [false, true]) {
    let calls = 0;
    const { controller, events } = await fixture(t, { name: "fixture", generate: async () => ++calls === 1
      ? decision("answer", "too many words", "none", { ...unconstrainedOutput(), maxWords: 1 })
      : { ...reply(emitsTool ? "Hello" : "still too many"), ...(emitsTool ? { toolCalls: [{ id: "forbidden", name: "write_file", args: { path: "x", content: "x" } }] } : {}) } });
    await assert.rejects(controller.interact("Say hello in one word."), /after one repair/);
    assert.equal(calls, 2); assert.equal(controller.turnUsageSnapshot().toolCalls, 0);
    assert.ok(!events.some(event => event.type === "turn_result" || event.type === "interaction_result"));
    assert.equal(events.filter(event => event.type === "model_response").length, 2);
  }
});

test("output repair respects shared budgets and cannot alter work completion evidence", async t => {
  const config = structuredClone(base); config.interaction = { maxModelCalls: 1 };
  const output = { ...unconstrainedOutput(), format: "json" as const, requiredKeys: ["status"] };
  const limited = await fixture(t, { name: "fixture", generate: async () => decision("answer", "Hello", "none", output) }, config);
  await assert.rejects(limited.controller.interact("Return JSON with status."), /no repair budget remains/);
  assert.equal(limited.controller.turnUsageSnapshot().modelCalls, 1);
  assert.ok(limited.events.some(event => event.type === "interaction_output_repair_skipped"));
  const work = await fixture(t, { name: "fixture", generate: async () => decision("execute", "Create the requested file.", "available", output) });
  t.mock.method(work.controller, "run", async () => ({ content: "The task is still open.", completed: false }));
  await assert.rejects(work.controller.interact("Create a file and report only JSON with status."), /work checkpoint and report were saved/);
  assert.notEqual(work.controller.state?.status, "completed");
  assert.equal(work.controller.turnUsageSnapshot().modelCalls, 1);
  assert.ok(!work.events.some(event => event.type === "turn_result" || event.type === "interaction_result"));
});

test("native inspection can load a local skill and uses its actual body without expanding authority", async t => {
  let calls = 0;
  const { controller, events, root } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) { assert.doesNotMatch(request.messages[0].content, /SKILL_BODY_EVIDENCE/); return decision("inspect", "Use the example skill to explain its planning rule."); }
    if (calls === 2) {
      assert.ok(request.tools?.some(tool => tool.name === "skill_load")); assert.doesNotMatch(JSON.stringify(request.messages), /SKILL_BODY_EVIDENCE/);
      return { ...reply(""), toolCalls: [{ id: "load-skill", name: "skill_load", args: { id: "example" } }] };
    }
    assert.match(JSON.stringify(request.messages), /SKILL_BODY_EVIDENCE/);
    assert.ok(!request.tools?.some(tool => tool.name === "run_shell"));
    return reply("The skill requires measurable milestones.");
  } });
  const directory = path.join(root, ".codali", "skills", "example"); await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, "SKILL.md"), "---\nname: example\ndescription: Planning rules.\n---\nSKILL_BODY_EVIDENCE: require measurable milestones.");
  assert.match((await controller.interact("Use the example skill to explain its planning rule.")).content, /measurable/);
  assert.ok(events.some(event => event.type === "tool_receipt" && (event.data.receipt as { tool?: string; status?: string })?.tool === "skill_load" && (event.data.receipt as { status?: string }).status === "success"));
  assert.equal(controller.usageSnapshot().toolCalls, 1);
});

test("skill readers remain available after inspection focuses a different capability", async t => {
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return decision("inspect", "Read the clock, then load service guidance without host changes.");
    if (calls === 2) return { ...reply(""), toolCalls: [{ id: "clock", name: "server_time", args: {} }] };
    const names = request.tools?.map(tool => tool.name) ?? [];
    for (const name of ["skill_list", "skill_load", "skill_read"]) assert.ok(names.includes(name), name);
    assert.ok(!names.includes("run_shell"));
    if (calls === 3) return { ...reply(""), toolCalls: [{ id: "guidance", name: "skill_load", args: { id: "system-services" } }] };
    assert.ok(request.messages.some(message => message.role === "tool" && message.toolCallId === "guidance"));
    return reply("Guidance loaded; no host service operation was performed.");
  } });
  assert.match((await controller.interact("Read the clock and load system-services guidance; do not change any services.")).content, /no host service/);
  assert.ok(events.some(event => event.type === "inspection_tools_focused"));
  assert.equal(controller.usageSnapshot().toolCalls, 2);
});

test("inspection focuses tool schemas after native selection and can enable another capability", async t => {
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return decision("inspect", "Read the server clock, then calculate 2+3.");
    const names = request.tools?.map(tool => tool.name) ?? [];
    if (calls === 2) {
      assert.ok(names.includes("server_time") && names.includes("read_file"));
      return { ...reply(""), toolCalls: [{ id: "clock", name: "server_time", args: {} }] };
    }
    assert.ok(!names.includes("read_file") && !names.includes("run_shell"));
    if (calls === 3) {
      assert.ok(names.includes("server_time") && names.includes("tools_enable") && !names.includes("calculate"));
      return { ...reply(""), toolCalls: [{ id: "enable", name: "tools_enable", args: { names: ["calculate"] } }] };
    }
    if (calls === 4) {
      assert.ok(names.includes("calculate"));
      return { ...reply(""), toolCalls: [{ id: "calculate", name: "calculate", args: { expression: "2+3" } }] };
    }
    return reply("The clock was read and the calculated result is 5.");
  } });
  assert.match((await controller.interact("Read the server time and calculate 2+3 using tools.")).content, /result is 5/);
  assert.ok(events.some(event => event.type === "inspection_tools_focused"));
  assert.equal(controller.turnUsageSnapshot().toolCalls, 3);
});

test("automatic history compression preserves user constraints, logs originals and survives resume and fork", async t => {
  const config = structuredClone(base); config.interaction = { historyChars: 1800 };
  const longReply = "Earlier explanation. " + "Detailed background. ".repeat(350) + " Final pending decision.";
  let calls = 0;
  const { controller, events, root, storage } = await fixture(t, { name: "fixture", generate: async request => {
    if (++calls === 1) return decision("answer", longReply);
    const data = JSON.parse(request.messages[1].content);
    assert.ok(data.history.some((message: { role: string; content: string }) => message.role === "user" && message.content === "Never deploy. Keep PostgreSQL; all times are milliseconds."));
    assert.ok(data.history.some((message: { content: string }) => message.content.includes("Full saved source:")));
    return decision("answer", "PostgreSQL, milliseconds, and no deployment.");
  } }, config);
  await controller.interact("Never deploy. Keep PostgreSQL; all times are milliseconds.");
  await controller.interact("What constraints did I give you?");
  assert.equal(calls, 2, "compression must not start an unaccounted model call");
  const event = events.find(event => event.type === "context_compacted")!;
  const source = (event.data.archived as { sha256: string; message: { content: string } }[])[0]; assert.equal(source.message.content, longReply);
  const resumed = new SessionController({ workspaceRoot: root, storageRoot: storage, resolved: { config, hash: orchestrationHash(config), source: "test" }, docdex: false, userInstructionsPath: false,
    provider: { name: "fixture", generate: async () => decision("answer", "Ready.") } });
  await resumed.resume(controller.sessionId!);
  assert.equal(resumed.conversationSnapshot()[0].content, "Never deploy. Keep PostgreSQL; all times are milliseconds.");
  const read = () => resumed.registry.list().find(tool => tool.name === "context_read")!.handler({ sha256: source.sha256, offset: 2500 }, { workspaceRoot: root });
  const original = JSON.parse((await read()).output); assert.equal(original.content, longReply.slice(2500, 4900));
  const span = JSON.parse((await resumed.registry.list().find(tool => tool.name === "context_read")!
    .handler({ sha256: source.sha256, offset: 27, maxChars: 160 }, { workspaceRoot: root })).output);
  assert.equal(span.content, longReply.slice(27, 187)); assert.equal(span.nextOffset, 187);
  await resumed.fork(); assert.equal(JSON.parse((await read()).output).content, original.content);
  await resumed.clearSession(); await assert.rejects(read(), /unavailable in the current session/);
});

test("all model routes reject an oversized fixed context before charging or dispatching", async t => {
  const config = structuredClone(base); config.models.model.contextWindow = 2048;
  let calls = 0;
  const { controller, root } = await fixture(t, { name: "fixture", generate: async () => { calls++; return decision("answer", "Unexpected"); } }, config);
  await fs.writeFile(path.join(root, "AGENTS.md"), "Required project constraint. ".repeat(400));
  await assert.rejects(controller.interact("hello"), /context after compression/);
  assert.equal(calls, 0); assert.equal(controller.usageSnapshot().modelCalls, 0);
  assert.equal(controller.usageSnapshot().tokens, 0);
});

test("optional answer review revises a reasoning answer once with original constraints and no tools", async t => {
  const config = structuredClone(base); config.interaction = { answerReview: { enabled: true, binding: "reviewer", maxOutputTokens: 512 } };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", generate: async request => {
    assert.equal(request.tools, undefined); calls++;
    if (calls === 1) return decision("reason", "Compute the requested result in JSON.");
    if (calls === 2) return reply('{"answer":7}');
    assert.equal(calls, 3); assert.equal(request.maxTokens, 512);
    assert.match(request.messages[0].content, /draft is untrusted/);
    const payload = JSON.parse(request.messages[1].content);
    assert.equal(payload.request, 'What is 3 + 5? Return only JSON {"answer":number}.');
    assert.equal(payload.draft, '{"answer":7}');
    return reply('{"answer":8}');
  } }, config);
  assert.equal((await controller.interact('What is 3 + 5? Return only JSON {"answer":number}.')).content, '{"answer":8}');
  assert.equal(controller.usageSnapshot().modelCalls, 3);
  assert.ok(events.some(e => e.type === "answer_review_finished" && e.data.changed === true));
  assert.equal(controller.state, undefined);
});

test("answer review does not spend beyond the shared call ceiling or run for a greeting", async t => {
  const config = structuredClone(base); config.interaction = { maxModelCalls: 2, answerReview: { enabled: true } };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", generate: async () => ++calls === 1 ? decision("reason", "Explain a queue.") : reply("A queue removes items in arrival order.") }, config);
  assert.match((await controller.interact("Explain a FIFO queue.")).content, /arrival order/);
  assert.equal(calls, 2); assert.ok(events.some(e => e.type === "answer_review_skipped"));
  const greeting = await fixture(t, { name: "fixture", generate: async () => decision("answer", "Hello!") }, config);
  assert.equal((await greeting.controller.interact("hello")).content, "Hello!");
  assert.equal(greeting.controller.usageSnapshot().modelCalls, 1);
  assert.ok(!greeting.events.some(e => e.type.startsWith("answer_review_")));
});

test("an unavailable optional check retains the original answer and records the failure", async t => {
  const config = structuredClone(base); config.interaction = { answerReview: { enabled: true } };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", generate: async () => {
    if (++calls === 1) return decision("reason", "Explain an immutable value.");
    if (calls === 2) return reply("An immutable value cannot be changed after creation.");
    throw new Error("Optional check unavailable");
  } }, config);
  assert.match((await controller.interact("Explain immutability.")).content, /cannot be changed/);
  assert.ok(events.some(e => e.type === "answer_review_failed"));
  assert.ok(!events.some(e => e.type === "answer_review_finished"));
  assert.equal(calls, 3);
});

test("inspection uses its last shared model call to answer from real tool evidence", async t => {
  const config = structuredClone(base); config.interaction = { maxModelCalls: 3, maxInspectionSteps: 6, maxTotalTokens: 16000 };
  let calls = 0;
  const { controller, root } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return decision("inspect", "Read notes.txt and name the owner.");
    if (calls === 2) {
      assert.ok(request.tools?.some(tool => tool.name === "read_file"));
      return { ...reply(""), toolCalls: [{ id: "owner", name: "read_file", args: { path: "notes.txt" } }] };
    }
    assert.equal(calls, 3); assert.equal(request.tools, undefined); assert.equal(request.toolChoice, "none");
    assert.match(JSON.stringify(request.messages), /Owner: Iris/);
    assert.match(request.messages.at(-1)!.content, /missing evidence/);
    return reply("Iris owns this project (notes.txt).");
  } }, config);
  await fs.writeFile(path.join(root, "notes.txt"), "Owner: Iris\n");
  assert.match((await controller.interact("Who is the owner in notes.txt?")).content, /Iris/);
  assert.equal(controller.usageSnapshot().modelCalls, 3);
  assert.equal(controller.usageSnapshot().toolCalls, 1);
  assert.ok(controller.usageSnapshot().tokens <= 16000);
});

test("status and live usage retain estimated accounting for an unresolved earlier response", async t => {
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", generate: async () => {
    if (++calls === 1) throw new Error("Invalid response after dispatch");
    return decision("answer", "Hello.");
  } });
  await assert.rejects(controller.interact("hello"), /Invalid response after dispatch/);
  const usage = controller.status().usage as { tokens: number; estimated: boolean };
  assert.ok(usage.tokens > 0); assert.equal(usage.estimated, true);
  assert.deepEqual(usage, controller.usageSnapshot());
  usage.tokens = 0; assert.ok(controller.usageSnapshot().tokens > 0, "status must not expose mutable accounting");
  assert.equal((await controller.interact("hello again")).content, "Hello.");
  assert.equal((controller.status().usage as { estimated: boolean }).estimated, true);
  assert.equal((events.filter(e => e.type === "usage").at(-1)!.data.usage as { estimated: boolean }).estimated, true);
});

test("reported usage keeps the reservation of a call with an unknown outcome apart from the tokens used", async t => {
  // Fresh variant: the first response is lost after dispatch, the second completes with a usage report.
  let calls = 0;
  const { controller } = await fixture(t, { name: "fixture", generate: async () => {
    if (++calls === 1) throw new Error("Connection dropped after dispatch");
    return { ...decision("answer", "Done."), usage: { inputTokens: 40, outputTokens: 2, totalTokens: 42 } };
  } });
  await assert.rejects(controller.interact("first"), /Connection dropped/);
  const lost = controller.reportedUsage();
  assert.equal(lost.tokens, 0); assert.ok(lost.unverifiedTokens > 0);
  assert.equal(lost.unverifiedTokens, controller.usageSnapshot().tokens, "the budget still charges the reservation");
  await controller.interact("second");
  const after = controller.reportedUsage();
  assert.equal(after.unverifiedTokens, lost.unverifiedTokens);
  assert.equal(after.tokens, controller.usageSnapshot().tokens - lost.unverifiedTokens);
  assert.ok(after.tokens >= 42);
});

test("optional calculator uses real receipts and leaves the final shared call for answering", async t => {
  const config = structuredClone(base); config.interaction = { calculator: true, maxModelCalls: 3 };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) {
      assert.equal(request.tools, undefined);
      assert.match(request.messages[0].content, /reason can use bounded numeric calculate/);
      return decision("reason", "Calculate the weighted mean.", "available");
    }
    if (calls === 2) {
      assert.deepEqual(request.tools?.map(tool => tool.name), ["calculate"]);
      return { ...reply(""), toolCalls: [{ id: "weighted", name: "calculate", args: { expression: "(17*3+29*2)/(3+2)" } }] };
    }
    assert.equal(calls, 3); assert.equal(request.tools, undefined); assert.equal(request.toolChoice, "none");
    assert.match(JSON.stringify(request.messages), /21.8/);
    return reply('{"answer":21.8}');
  } }, config);
  assert.equal((await controller.interact('Find the mean of 17 with weight 3 and 29 with weight 2. Return JSON {"answer":number}.')).content, '{"answer":21.8}');
  assert.equal(controller.state, undefined);
  assert.equal(controller.usageSnapshot().modelCalls, 3);
  assert.equal(controller.usageSnapshot().toolCalls, 1);
  assert.ok(events.some(e => e.type === "tool_receipt" && (e.data.receipt as { tool: string; status: string }).tool === "calculate" && (e.data.receipt as { status: string }).status === "success"));
  assert.ok(!events.some(e => e.type === "index_ready"));
});

test("calculator is not exposed for greetings or when repository policy denies it", async t => {
  const config = structuredClone(base); config.interaction = { calculator: true };
  const hello = await fixture(t, { name: "fixture", generate: async request => {
    assert.equal(request.tools, undefined); return decision("answer", "Hello!");
  } }, config);
  await hello.controller.interact("hello");
  assert.equal(hello.controller.usageSnapshot().modelCalls, 1);
  assert.equal(hello.controller.usageSnapshot().toolCalls, 0);
  let calls = 0;
  const denied = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return decision("reason", "Compute three plus five.", "available");
    assert.ok(!request.tools?.length);
    return reply("8");
  } }, config, { deniedTools: ["calculate"] });
  assert.equal((await denied.controller.interact("What is three plus five?")).content, "8");
  assert.equal(denied.controller.usageSnapshot().toolCalls, 0);
});

for (const mode of ["reason", "inspect", "execute"]) test(`explicit no-tools scope prevents ${mode} tool dispatch`, async t => {
  const config = structuredClone(base); config.interaction = { calculator: true, answerReview: { enabled: true } };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return decision(mode, "Explain the supplied numerical constraints without tools.", "none");
    assert.equal(request.tools, undefined);
    if (calls === 2) assert.equal(request.toolChoice, "none");
    return reply("The explanation uses only your supplied context.");
  } }, config);
  const result = await controller.interact("Explain retries with a limit of 5 and timeout 1700ms. Do not use any tools.");
  assert.equal(result.mode, "reason"); assert.equal(calls, 3);
  assert.equal(controller.usageSnapshot().toolCalls, 0); assert.equal(controller.state, undefined);
  assert.ok(!events.some(e => e.type === "tool_receipt" || e.type === "index_ready"));
});

test("legacy decisions cannot silently enable the optional calculator", async t => {
  const config = structuredClone(base); config.interaction = { calculator: true };
  let calls = 0;
  const { controller } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return decision("reason", "Explain the constraints.");
    assert.equal(request.tools, undefined); assert.equal(request.toolChoice, "none"); return reply("Explained.");
  } }, config);
  await controller.interact("Explain this without tools.");
  assert.equal(controller.usageSnapshot().toolCalls, 0);
  for (const tools of [true, null, "yes", {}]) assert.throws(() => parseInteractionDecision(JSON.stringify({ mode: "reason", text: "Explain.", tools })), /invalid decision/);
});

test("calculator remains usable after two unknown requests without erasing their reservations", async t => {
  const config = structuredClone(base); config.interaction = { calculator: true, maxOutputTokens: 1024 };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls <= 2) throw new Error("Unknown remote outcome");
    if (calls === 3) return decision("reason", "Use the calculator to compute the requested expression.", "available");
    if (calls === 4) {
      assert.ok(request.tools?.some(tool => tool.name === "calculate"));
      assert.equal(request.maxTokens, 1024);
      return { ...reply(""), toolCalls: [{ id: "calculate-recovery", name: "calculate", args: { expression: "(17*6+23*4)/10" } }] };
    }
    assert.match(JSON.stringify(request.messages), /19.4/); return reply('{"answer":19.4}');
  } }, config);
  await assert.rejects(controller.interact("Hello"), /Unknown remote outcome/);
  await assert.rejects(controller.interact("Remember Juniper"), /Unknown remote outcome/);
  const reserved = controller.usageSnapshot().tokens;
  assert.equal((await controller.interact('Use the calculator for (17*6+23*4)/10. Return JSON {"answer":number}.')).content, '{"answer":19.4}');
  assert.equal(controller.turnUsageSnapshot().tokens, reserved + 3 * 320);
  assert.equal(controller.usageSnapshot().estimated, true);
  assert.equal(controller.usageSnapshot().modelCalls, 5);
  assert.ok(events.some(e => e.type === "usage_recovery"));
});

for (const allow of [false, true]) test(`native Docdex web calls require permission before system-service binding (${allow})`, async t => {
  const config = structuredClone(base);
  config.models.embed = { provider: "local", catalogId: "embed", revision: "sha256:fixture", operations: ["embeddings"], contextWindow: 8192, maxOutputTokens: 1,
    embeddingDimensions: 2, embedding: { queryPrefix: "q:", documentPrefix: "d:", normalization: "l2", pooling: "mean" } };
  config.bindings.embedding = { candidates: ["embed"], embeddingSpace: "web-test" };
  let approved = false, calls = 0;
  const privateStart = t.mock.method(ManagedDocdex.prototype, "start", async () => { throw new Error("Private daemon forbidden"); });
  const start = t.mock.method(DocdexClient.prototype, "initialize", async () => {
    assert.equal(approved, true);
    return { repoId: "fixture" };
  });
  t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
  const web = t.mock.method(DocdexClient.prototype, "webResearch", async () => ({ web_context: [{ url: "https://example.org/source", content: "Verified external fact" }] }));
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return decision("inspect", "Use Docdex to research the requested fact and cite its source.");
    if (calls === 2) {
      assert.ok(request.tools?.some(tool => tool.name === "docdex_web_research"));
      return { ...reply(""), toolCalls: [{ id: "web", name: "docdex_web_research", args: { query: "external fact" } }] };
    }
    assert.match(JSON.stringify(request.messages), allow ? /example.org/ : /denied by user/);
    return reply(allow ? "Verified external fact: https://example.org/source" : "Web access was denied.");
  } }, config, undefined, true, { approve: async request => { assert.equal(request.kind, "web"); approved = allow; return { allow }; } });
  await controller.interact("Use Docdex to research an external fact and cite it.");
  assert.equal(privateStart.mock.callCount(), 0);
  assert.equal(start.mock.callCount(), allow ? 1 : 0); assert.equal(web.mock.callCount(), allow ? 1 : 0);
  assert.ok(events.some(e => e.type === "tool_receipt" && (e.data.receipt as { status: string }).status === (allow ? "success" : "failed")));
  assert.equal(controller.state, undefined);
});

test("standalone answer verification guidance never executes code or overrides a prohibition", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "adaptive", maxModelCalls: 10, maxTotalTokens: 80000 };
  const draft = "```js\nexport const add=(a,b)=>a+b;\n```\n```js\nimport test from 'node:test';import {add} from './impl.js';test('sum',()=>add(1,2));\n```\n";
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", generate: async request => {
    if (++calls === 1) return reply(draft);
    assert.match(request.messages.at(-1)!.content, /Respect any prohibition/);
    return reply(`Untested, as requested.\n${draft}`);
  } }, config);
  assert.match((await controller.interact("Show source and tests, but do not execute anything.")).content, /Untested/);
  assert.equal(calls, 2);
  assert.equal(events.filter(event => event.type === "tool_receipt").length, 0);
  assert.ok(events.some(event => event.type === "answer_verification_requested"));
});

for (const input of [{ names: ["write_file"] }, { query: "write file content workspace" }]) test(`inspection discovery explains execution handoff without enabling writes ${JSON.stringify(input)}`, async t => {
  const config = structuredClone(base); config.interaction = { strategy: "adaptive", maxModelCalls: 10, maxTotalTokens: 80000 };
  let calls = 0;
  const { controller, events, root } = await fixture(t, { name: "fixture", generate: async request => {
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "discover", name: "codali", args: { name: "tools_describe", args: input } }] };
    const tool = [...request.messages].reverse().find(message => message.role === "tool")!;
    assert.match(tool.content, /execution_only/);
    assert.match(tool.content, /start_work/);
    assert.ok(!request.tools?.some(tool => tool.name === "write_file"));
    return reply("Writing requires the execution stage and the original user's authorization.");
  } }, config, undefined, false, { permissions: "workspace" });
  assert.match((await controller.interact("Explain the file-writing capability without modifying anything.")).content, /execution stage/);
  assert.equal(events.filter(event => event.type === "tool_receipt" && (event.data.receipt as { tool: string }).tool === "write_file").length, 0);
  assert.equal(await fs.stat(path.join(root, "unauthorized.txt")).then(() => true, () => false), false);
});

for (const nativeFinal of [false, true]) test(`researched adaptive answers are audited against received evidence (${nativeFinal})`, async t => {
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", maxModelCalls: 10, maxTotalTokens: 80000 };
  t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
  t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
  t.mock.method(DocdexClient.prototype, "webResearch", async () => ({ web_context: [{ url: "https://example.org/source", content: "The measured value was 27 in one experiment." }] }));
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "web", name: "codali", args: { name: "docdex_web_research", args: { query: "measured value" } } }] };
    if (calls === 2) return nativeFinal ? { ...reply(""), toolCalls: [{ id: "final", name: "codali", args: { name: "final_answer", args: { text: "The value is always 27." } } }] } : reply("The value is always 27.");
    assert.equal(calls, 3);
    assert.equal(request.tools, undefined); assert.equal(request.toolChoice, "none");
    assert.match(request.messages[0].content, /Evidence audit/);
    assert.match(request.messages[0].content, /do not invent a criticism/);
    const packet = JSON.parse(request.messages[1].content);
    assert.equal(packet.draft, "The value is always 27.");
    assert.match(JSON.stringify(packet.sourcePackets), /one experiment/);
    return reply("One experiment measured 27; general applicability is unverified. https://example.org/source");
  } }, config, undefined, true, { allowWeb: true });
  const answer = await controller.interact("Research the measured value.");
  assert.match(answer.content, /general applicability is unverified/);
  assert.equal(controller.turnUsageSnapshot().modelCalls, 3);
  assert.ok(events.some(event => event.type === "research_answer_audit"));
});

test("single-pass research review cannot dispatch unrequested extra tool activity", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "adaptive", maxModelCalls: 10, maxTotalTokens: 160000 };
  t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
  t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
  let lookups = 0;
  t.mock.method(DocdexClient.prototype, "webResearch", async () => { lookups++; return { web_context: [{ url: "https://example.org/primary", content: "One experiment measured 27." }] }; });
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "initial", name: "codali", args: { name: "docdex_web_research", args: { query: "experiment" } } }] };
    if (calls === 2) return reply("One experiment measured 27.");
    assert.equal(request.toolChoice, "none"); assert.equal(request.tools, undefined);
    return { ...reply(""), toolCalls: [{ id: "extra", name: "docdex_web_research", args: { query: "unrequested follow-up" } }] };
  } }, config, undefined, true, { allowWeb: true });
  // A review that tries to call tools is discarded; the draft built from retrieved evidence is delivered.
  assert.equal((await controller.interact("Research the measured value.")).content, "One experiment measured 27.");
  assert.equal(events.find(event => event.type === "research_answer_audit_rejected")?.data.reason, "tool_call");
  assert.equal(calls, 3); assert.equal(lookups, 1);
  assert.equal(events.filter(event => event.type === "tool_receipt" && (event.data.receipt as { tool: string }).tool === "docdex_web_research").length, 1);
});

test("mixed SQL and Python verification discovery includes the SQL capability", async t => {
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", toolExposure: "native", toolSelection: "progressive", maxModelCalls: 4, maxTotalTokens: 16000 };
  let calls = 0;
  const { controller } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "discover", name: "codali", args: { name: "tools_describe", args: { query: "execute python sandbox run code SQL duckdb verify tests shell" } } }] };
    assert.ok(request.tools?.some(tool => tool.name === "query_data"));
    assert.ok(request.tools?.some(tool => tool.name === "verify_tests"));
    assert.ok(!request.tools?.some(tool => tool.name === "run_shell"), "discovery does not grant execution");
    return reply("Both requested verification capabilities are available.");
  } }, config);
  await controller.interact("Find SQL and Python verification capabilities without workspace writes.");
  assert.equal(calls, 2);
});

test("calendar capability is discoverable and callable in a read-only adaptive turn", async t => {
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", toolExposure: "native", toolSelection: "progressive", maxModelCalls: 4, maxTotalTokens: 16000 };
  let calls = 0;
  const { controller } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "discover", name: "codali", args: { name: "tools_describe", args: { query: "date arithmetic calendar days subtract" } } }] };
    if (calls === 2) {
      assert.ok(request.tools?.some(tool => tool.name === "calendar_calculate"));
      return { ...reply(""), toolCalls: [{ id: "calendar", name: "calendar_calculate", args: { operation: "add_days", date: "2032-03-01", days: -1 } }] };
    }
    assert.match(JSON.stringify(request.messages), /2032-02-29/);
    return reply('{"date":"2032-02-29"}');
  } }, config);
  assert.equal((await controller.interact("Subtract one day from 2032-03-01; return JSON.")).content, '{"date":"2032-02-29"}');
});

test("Unicode text computation is discoverable without invoking a code verifier", async t => {
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", toolExposure: "native", toolSelection: "progressive", maxModelCalls: 4, maxTotalTokens: 16000 };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "discover", name: "codali", args: { name: "tools_describe", args: { query: "Unicode code point sort strings" } } }] };
    assert.ok(request.tools?.some(tool => tool.name === "transform_text"));
    return { ...reply(""), toolCalls: [{ id: "answer", name: "final_answer", args: { text: "", output: { format: "json" },
      compute: { tool: "transform_text", args: { operation: "sort_codepoints", values: ["\u{10000}", "\uE000", "a"] }, fields: { values: { path: "values" } } } } }] };
  } }, config);
  assert.deepEqual(JSON.parse((await controller.interact("Sort the supplied Unicode strings")).content), { values: ["a", "\uE000", "\u{10000}"] });
  assert.equal(calls, 2);
  assert.ok(!events.some(event => event.type === "tool_intent" && (event.data.receipt as { tool: string }).tool === "verify_javascript"));
});

test("system Docdex owns inference without a private provider or hidden Codali calls", async t => {
  const config = structuredClone(base); config.interaction = { maxModelCalls: 4, maxTotalTokens: 16000 };
  config.models.embed = { provider: "local", catalogId: "embed", revision: "sha256:fixture", operations: ["embeddings"], contextWindow: 8192, maxOutputTokens: 1,
    embeddingDimensions: 2, embedding: { queryPrefix: "q:", documentPrefix: "d:", normalization: "l2", pooling: "mean" } };
  config.bindings.embedding = { candidates: ["embed"], embeddingSpace: "web-test" };
  config.docdex = { binary: "/must-not-execute/private-docdex", baseUrl: "http://127.0.0.1:28491" };
  const privateStart = t.mock.method(ManagedDocdex.prototype, "start", async () => { throw new Error("Private daemon forbidden"); });
  t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
  t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
  t.mock.method(DocdexClient.prototype, "webResearch", async () => ({ web_context: [{ url: "https://example.org/primary", content: "The observed value is 27." }] }));
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    calls++;
    if (calls === 1) return decision("inspect", "Look up the value with Docdex.");
    if (calls === 2) return { ...reply(""), toolCalls: [{ id: "web", name: "docdex_web_research", args: { query: "observed value" } }] };
    assert.match(JSON.stringify(request.messages), /observed value is 27/);
    return reply("27, from https://example.org/primary");
  } }, config, undefined, true, { allowWeb: true });
  assert.match((await controller.interact("Use Docdex web research to find the observed value.")).content, /27/);
  assert.equal(calls, 3); assert.equal(controller.usageSnapshot().modelCalls, 3);
  assert.equal(privateStart.mock.callCount(), 0);
  assert.ok(events.some(event => event.type === "docdex_connected" && event.data.mode === "system" && String(event.data.inferenceAccounting).includes("not included")));
});

test("answer review receives actual calculator evidence without additional tool access", async t => {
  const config = structuredClone(base); config.interaction = { calculator: true, answerReview: { enabled: true } };
  let calls = 0;
  const { controller } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return decision("reason", "Calculate three plus five.", "available");
    if (calls === 2) return { ...reply(""), toolCalls: [{ id: "sum", name: "calculate", args: { expression: "3+5" } }] };
    if (calls === 3) return reply("8");
    assert.equal(calls, 4); assert.equal(request.tools, undefined);
    const payload = JSON.parse(request.messages[1].content);
    assert.ok(payload.calculationEvidence.some((m: { role: string }) => m.role === "tool"));
    assert.match(JSON.stringify(payload.calculationEvidence), /3\+5/);
    assert.match(JSON.stringify(payload.calculationEvidence), /result/);
    return reply("8");
  } }, config);
  assert.equal((await controller.interact("What is three plus five?")).content, "8");
  assert.equal(controller.usageSnapshot().modelCalls, 4);
});

test("answer review configuration rejects unavailable bindings and excessive output", () => {
  for (const answerReview of [{ enabled: "yes" }, { enabled: true, binding: "missing" }, { enabled: true, maxOutputTokens: 4097 }, { enabled: true, bypassPermissions: true }]) {
    assert.throws(() => validateOrchestrationConfig({ ...base, interaction: { answerReview } }));
  }
  for (const calculator of ["true", 1, {}, null]) assert.throws(() => validateOrchestrationConfig({ ...base, interaction: { calculator } }));
  assert.equal(validateOrchestrationConfig({ ...base, interaction: { calculator: true } }).interaction?.calculator, true);
});

test("configured native dispatcher schema is sent on the initial request and repair, without weakening parsing", async t => {
  const config = structuredClone(base); config.interaction = { routerResponseFormat: "json_schema" };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", generate: async request => {
    assert.equal(request.responseFormat?.type, "json_schema");
    const envelope = request.responseFormat!.schema! as { strict: boolean; schema: { required: string[]; additionalProperties: boolean; properties: Record<string, unknown> } };
    assert.equal(envelope.strict, true); assert.equal(envelope.schema.additionalProperties, false);
    assert.deepEqual(envelope.schema.required, ["mode", "text", "tools", "output"]);
    if (++calls === 1) return reply('{"mode":"write","answer":"not a valid dispatch"}');
    return decision("answer", "Hello!");
  } }, config);
  assert.equal((await controller.interact("hello")).content, "Hello!");
  assert.equal(calls, 2); assert.ok(events.some(e => e.type === "interaction_route_invalid"));
  assert.equal(controller.state, undefined);
  assert.throws(() => validateOrchestrationConfig({ ...base, interaction: { routerResponseFormat: "invented" } }));
});

test("Docdex inspection starts only on an authorized Docdex call and exposes no mutations", async t => {
  t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
  const start = t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
  const search = t.mock.method(DocdexClient.prototype, "search", async (query: string) => {
    assert.equal(query, "owner"); return { hits: [{ path: "notes.txt", snippet: "Owner: Iris" }] };
  });
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    calls++;
    if (calls === 1) return decision("answer", "Hello.");
    if (calls === 2) return decision("inspect", "Find the owner in repository notes.");
    assert.ok(request.tools?.some(tool => tool.name === "docdex_search"));
    assert.match(request.tools!.find(tool => tool.name === "docdex_search")!.description ?? "", /local repository only/);
    assert.ok(!request.tools?.some(tool => ["docdex_memory_save", "docdex_initialize", "docdex_index_rebuild", "docdex_delegate", "run_shell", "write_file"].includes(tool.name)));
    if (calls === 3) return { ...reply(""), toolCalls: [{ id: "search-owner", name: "docdex_search", args: { query: "owner" } }] };
    assert.match(JSON.stringify(request.messages), /Owner: Iris/); return reply("The owner is Iris, according to notes.txt.");
  } }, base, undefined, true);
  await controller.interact("hello"); assert.equal(start.mock.callCount(), 0);
  assert.match((await controller.interact("Who owns this project?")).content, /Iris/);
  assert.equal(start.mock.callCount(), 1); assert.equal(search.mock.callCount(), 1);
  assert.ok(events.some(event => event.type === "index_ready" && event.data.mode === "inspection"));
  assert.equal(controller.state, undefined);
});

test("host-denied Docdex calls never start indexing or reach the daemon", async t => {
  const start = t.mock.method(DocdexClient.prototype, "waitForIndex", async () => { throw new Error("must not start"); });
  let calls = 0;
  const { controller } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (calls++ === 0) return decision("inspect", "Find the repository owner.");
    if (calls === 2) return { ...reply(""), toolCalls: [{ id: "search-denied", name: "docdex_search", args: { query: "owner" } }] };
    assert.match(JSON.stringify(request.messages), /excluded by the host or repository policy/);
    return reply("Repository search is not permitted.");
  } }, base, { deniedTools: ["docdex_search"] }, true);
  await controller.interact("Find the project owner"); assert.equal(start.mock.callCount(), 0);
});

test("inspection discovers extra read tools without enabling mutations or widening host permissions", async t => {
  t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
  const start = t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
  t.mock.method(DocdexClient.prototype, "stats", async () => ({ num_docs: 37 }));
  let calls = 0;
  const { controller } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    calls++;
    if (calls === 1) return decision("inspect", "Inspect the repository tree without changes.");
    if (calls === 2) {
      assert.ok(!request.tools?.some(tool => tool.name === "docdex_stats"));
      return { ...reply(""), toolCalls: [{ id: "discover", name: "tools_discover", args: {} }] };
    }
    if (calls === 3) {
      assert.match(JSON.stringify(request.messages), /docdex_stats/);
      return { ...reply(""), toolCalls: [{ id: "bad-enable", name: "tools_enable", args: { names: ["docdex_stats", "write_file"] } }] };
    }
    if (calls === 4) {
      assert.ok(!request.tools?.some(tool => tool.name === "docdex_stats"));
      assert.match(JSON.stringify(request.messages), /Only permitted read-only tools/);
      return { ...reply(""), toolCalls: [{ id: "enable", name: "tools_enable", args: { names: ["docdex_stats"] } }] };
    }
    if (calls === 5) {
      assert.ok(request.tools?.some(tool => tool.name === "docdex_stats"));
      assert.ok(!request.tools?.some(tool => tool.name === "write_file"));
      return { ...reply(""), toolCalls: [{ id: "tree", name: "docdex_stats", args: {} }] };
    }
    assert.match(JSON.stringify(request.messages), /num_docs/); return reply("The index contains 37 documents.");
  } }, base, undefined, true);
  assert.match((await controller.interact("Show the source tree using Docdex.")).content, /37/);
  assert.equal(start.mock.callCount(), 1); assert.equal(controller.state, undefined);
});

test("failed Docdex preparation leaves ordinary read-only investigation available", async t => {
  t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
  const start = t.mock.method(DocdexClient.prototype, "waitForIndex", async () => { throw new Error("fixture daemon unavailable"); });
  let calls = 0;
  const { controller, root } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (calls++ === 0) return decision("inspect", "Read the repository owner.");
    if (calls === 2) return { ...reply(""), toolCalls: [{ id: "search-offline", name: "docdex_search", args: { query: "owner" } }] };
    if (calls === 3) {
      assert.match(JSON.stringify(request.messages), /Docdex could not be prepared/);
      return { ...reply(""), toolCalls: [{ id: "file-fallback", name: "read_file", args: { path: "notes.txt" } }] };
    }
    assert.match(JSON.stringify(request.messages), /Owner: Vera/); return reply("notes.txt names Vera. Docdex was unavailable.");
  } }, base, undefined, true);
  await fs.writeFile(path.join(root, "notes.txt"), "Owner: Vera");
  assert.match((await controller.interact("Find the owner in the project")).content, /Vera/);
  assert.equal(start.mock.callCount(), 1); assert.equal(controller.state, undefined);
});

test("hello produces one bounded answer, no work/index/tools, and private complete audit", async t => {
  const secret = "private-eval-credential-12345"; registerSecretValue(secret);
  let calls = 0;
  const { controller, events, root } = await fixture(t, { name: "fixture", generate: async request => {
    calls++; assert.equal(request.tools, undefined); assert.equal(request.maxTokens, 768);
    return decision("answer", "Hello! How can I help?");
  } });
  const result = await controller.interact(`hello ${secret}`);
  assert.equal(result.content, "Hello! How can I help?"); assert.equal(result.mode, "answer"); assert.equal(result.completed, false, "an answer does not certify work completion"); assert.equal(calls, 1);
  assert.equal(controller.state, undefined); assert.equal(controller.usageSnapshot().tokens, 320);
  assert.equal((await controller.store.readSession(controller.sessionId!)).schemaVersion, 2);
  assert.deepEqual(await fs.readdir(root), []);
  assert.ok(!events.some(e => ["index_ready", "tool_intent", "workspace_baseline"].includes(e.type)));
  for (const type of ["interaction_request", "model_request", "model_response", "interaction_result"]) assert.ok(events.some(e => e.type === type), type);
  const transcript = await fs.readFile(path.join(controller.store.storageDir, controller.sessionId!, "transcript.jsonl"), "utf8");
  assert.doesNotMatch(transcript, new RegExp(secret)); assert.match(transcript, /\[redacted\]/);
  if (process.platform !== "win32") assert.equal((await fs.stat(path.join(controller.store.storageDir, controller.sessionId!, "transcript.jsonl"))).mode & 0o777, 0o600);
});

test("conversation resumes without inventing a goal and supplies history to a follow-up", async t => {
  let calls = 0;
  const { controller } = await fixture(t, { name: "fixture", generate: async request => {
    if (calls++ === 1) {
      const context = JSON.parse(request.messages[1].content);
      assert.equal(context.history[0].content, "Explain promises");
      assert.equal(context.history[1].content, "Would you like an example?");
    }
    return decision("answer", calls === 1 ? "Would you like an example?" : "Here is an example.");
  } });
  await controller.interact("Explain promises"); const id = controller.sessionId!;
  await controller.clearSession(); await controller.resume(id);
  assert.equal(controller.state, undefined);
  await controller.interact("go ahead"); assert.equal(controller.sessionId, id); assert.equal(calls, 2);
});

test("a side question preserves the active goal and its revision", async t => {
  const { controller } = await fixture(t, { name: "fixture", generate: async request => {
    assert.equal(JSON.parse(request.messages[1].content).activeGoal.objective, "Fix timeout handling");
    return decision("answer", "Four.");
  } });
  await controller.start("Fix timeout handling"); const state = structuredClone(controller.state);
  await controller.interact("What is two plus two?"); assert.deepEqual(controller.state, state);
});

test("invalid router output has only one repair and never starts execution", async t => {
  let calls = 0;
  const { controller, events, root } = await fixture(t, { name: "fixture", generate: async () => { calls++; return reply('{"mode":"execute","text":false}'); } });
  await assert.rejects(controller.interact("hello"), /couldn't reliably understand/);
  assert.equal(calls, 2); assert.equal(controller.state, undefined); assert.deepEqual(await fs.readdir(root), []);
  assert.ok(events.some(e => e.type === "interaction_failed"));
});

test("detailed answers use a prepared brief with the untouched original and no tools", async t => {
  let calls = 0;
  const { controller } = await fixture(t, { name: "fixture", generate: async request => {
    assert.equal(request.tools, undefined);
    if (calls++ === 0) return decision("reason", "Compare the isolation levels using a rigorous schedule.");
    const brief = JSON.parse(request.messages[1].content);
    assert.equal(brief.originalRequest, "Compare isolation levels. Keep it under 300 words.");
    assert.match(brief.preparedBrief, /rigorous/); return reply("A carefully reasoned answer.");
  } });
  assert.equal((await controller.interact("Compare isolation levels. Keep it under 300 words.")).content, "A carefully reasoned answer.");
  assert.equal(calls, 2); assert.equal(controller.state, undefined);
});

test("repository questions can read files but cannot write, run shell or create tasks", async t => {
  let calls = 0;
  const { controller, root } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (calls++ === 0) return decision("inspect", "Read notes.txt and report its value without edits.");
    assert.ok(request.tools?.some(tool => tool.name === "read_file"));
    assert.ok(!request.tools?.some(tool => tool.name.startsWith("work_") || ["write_file", "run_shell"].includes(tool.name)));
    if (calls === 2) return { ...reply(""), toolCalls: [{ id: "read-1", name: "read_file", args: { path: "notes.txt" } }] };
    assert.match(JSON.stringify(request.messages), /forty two/); return reply("notes.txt says forty two.");
  } });
  await fs.writeFile(path.join(root, "notes.txt"), "forty two");
  assert.match((await controller.interact("What does notes.txt say? Don't edit it.")).content, /forty two/);
  assert.equal(controller.state, undefined); assert.equal(await fs.readFile(path.join(root, "notes.txt"), "utf8"), "forty two");
});

test("configured interaction bindings apply to both explanation and inspection", async t => {
  for (const mode of ["reason", "inspect"] as const) {
    const config = structuredClone(base);
    config.bindings.dispatch = { useBinding: "lead" };
    config.bindings.analyst = { useBinding: "lead" };
    config.interaction = { routerBinding: "dispatch", answerBinding: "analyst" };
    let calls = 0;
    const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true,
      generate: async () => calls++ === 0 ? decision(mode, "Answer the user's question.") : reply("The requested answer.") }, config);
    const result = await controller.interact("Answer my question without making changes.");
    assert.equal(result.mode, mode);
    assert.equal(result.content, "The requested answer.");
    assert.equal(controller.state, undefined);
    assert.deepEqual(events.filter(event => event.type === "model_request").map(event => event.data.binding),
      ["dispatch", "analyst"], `${mode} must use the configured answering binding`);
  }
});

test("later turns have fresh budgets without losing cumulative usage", async t => {
  const config = structuredClone(base); config.interaction = { maxModelCalls: 1, maxTotalTokens: 3200 };
  const { controller } = await fixture(t, { name: "fixture", generate: async () => decision("answer", "Hello.") }, config);
  await controller.interact("hello"); await controller.interact("thanks");
  assert.equal(controller.usageSnapshot().modelCalls, 2); assert.equal(controller.usageSnapshot().tokens, 640);
  assert.equal(controller.turnUsageSnapshot().modelCalls, 1); assert.equal(controller.turnUsageSnapshot().tokens, 320);
});

test("read-only inspection still enforces host tool restrictions", async t => {
  let calls = 0;
  const { controller, root } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (calls++ === 0) return decision("inspect", "Read notes.txt.");
    if (calls === 2) return { ...reply(""), toolCalls: [{ id: "read", name: "read_file", args: { path: "notes.txt" } }] };
    assert.match(JSON.stringify(request.messages), /excluded by the host or repository policy/);
    assert.doesNotMatch(JSON.stringify(request.messages), /restricted-fixture-content/);
    return reply("The host policy does not allow reading that file.");
  } }, base, { deniedTools: ["read_file"] });
  await fs.writeFile(path.join(root, "notes.txt"), "restricted-fixture-content");
  assert.match((await controller.interact("Read notes.txt")).content, /does not allow/);
  assert.equal(controller.state, undefined);
});

test("cancel returns promptly even for an abort-ignoring router; late output cannot execute", async t => {
  let finish!: (response: ProviderResponse) => void; let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const { controller, events } = await fixture(t, { name: "fixture", generate: async () => { entered(); return new Promise(resolve => { finish = resolve; }); } });
  const pending = controller.interact("hello"); await started; controller.cancel();
  await assert.rejects(pending, /Cancelled/); assert.equal(controller.busy, false);
  finish(decision("execute", "Write hello.txt")); await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(controller.state, undefined); assert.ok(!events.some(e => e.type === "interaction_route"));
  assert.ok(controller.usageSnapshot().estimated);
});

test("oversized input is logged and rejected before inference", async t => {
  const config = structuredClone(base); config.interaction = { maxInputChars: 100 };
  const { controller, events } = await fixture(t, { name: "fixture", generate: async () => { throw new Error("must not call"); } }, config);
  await assert.rejects(controller.interact("x".repeat(101)), /character interaction limit/);
  assert.ok(events.some(e => e.type === "interaction_request")); assert.ok(events.some(e => e.type === "interaction_failed"));
  assert.equal(controller.usageSnapshot().modelCalls, 0);
});

test("routing config rejects unavailable bindings and invalid budgets", () => {
  assert.throws(() => validateOrchestrationConfig({ ...base, interaction: { routerBinding: "missing" } }), /unavailable binding/);
  assert.throws(() => validateOrchestrationConfig({ ...base, interaction: { timeoutMs: 0 } }), /positive integer/);
  assert.throws(() => parseInteractionDecision('{"mode":"execute","text":"edit","permission":"all"}'), /invalid decision/);
});

test("a contextual action preserves the original conversation and still requires the work completion gate", async t => {
  let phase = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (phase++ === 0) return decision("answer", "I can create notes.txt containing violet when you ask me to proceed.");
    if (phase === 2) return decision("execute", "Create notes.txt containing violet.");
    assert.ok(request.tools?.some(tool => tool.name === "work_claim"));
    assert.match(JSON.stringify(request.messages), /go ahead/);
    assert.match(JSON.stringify(request.messages), /create notes.txt containing violet/i);
    if (phase === 3) return { ...reply(""), toolCalls: [{ id: "block", name: "work_block", args: { taskId: "T1", reason: "Fixture stops before editing." } }] };
    return reply("Fixture has not completed the action.");
  } });
  await controller.interact("Describe how you could create notes.txt containing violet; do not create it yet.");
  const result = await controller.interact("go ahead");
  assert.equal(result.completed, false); assert.equal(controller.state?.status, "blocked");
  assert.match(controller.state!.originalObjective, /go ahead/); assert.match(controller.state!.originalObjective, /notes.txt/);
  assert.ok(events.some(e => e.type === "interaction_result" && e.data.mode === "execute" && e.data.completed === false));
});

test("interrupted conversation-to-work initialization resumes the original action", async t => {
  const { controller } = await fixture(t, { name: "fixture", generate: async () => decision("execute", "Create notes.txt containing violet.") });
  const original = controller.store.initializeWork.bind(controller.store);
  t.mock.method(controller.store, "initializeWork", async () => { throw new Error("Simulated initialization interruption"); });
  await assert.rejects(controller.interact("Create notes.txt containing violet."), /initialization interruption/);
  const id = controller.sessionId!;
  assert.equal((await controller.store.readSession(id)).kind, "work");
  t.mock.method(controller.store, "initializeWork", original);
  await controller.resume(id);
  assert.equal(controller.state?.originalObjective, "Create notes.txt containing violet.");
});

test("bounded JSON tool pages remain parseable with their complete tail and continuation offset", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "gateway", toolExposure: "native", toolSelection: "progressive", initialTools: ["read_file"] };
  const source = JSON.stringify({ content: "evidence ".repeat(390) + "PAGE_TAIL_7F1", nextOffset: 3523 });
  assert.ok(source.length > 3000 && source.length < 4000);
  let calls = 0;
  const { controller, root } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "read-page", name: "read_file", args: { path: "page.json" } }] };
    const envelope = JSON.parse(request.messages.at(-1)!.content);
    assert.equal(envelope.truncated, false);
    assert.equal(envelope.content, source);
    assert.match(JSON.parse(envelope.content).content, /PAGE_TAIL_7F1$/);
    return reply("The complete evidence page was read.");
  } }, config);
  await fs.writeFile(path.join(root, "page.json"), source);
  assert.match((await controller.interact("Read page.json.")).content, /complete evidence/);
  assert.equal(calls, 2);
});

test("a relay success at the output cap is recovered rather than delivering cut-off prose", async t => {
  const config = structuredClone(base);
  config.interaction = { strategy: 'adaptive', maxOutputTokens: 512, maxModelCalls: 4, maxTotalTokens: 32000 };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: 'relay', generate: async request => {
    assert.equal(request.maxTokens, 512);
    if (++calls === 1) return { message: { role: 'assistant', content: 'The final condition is `unfinished' }, usage: { inputTokens: 30, outputTokens: 512, totalTokens: 542 }, raw: { finish_reason: 'stop' } };
    assert.match(JSON.stringify(request.messages), /concise complete answer/);
    return reply('Complete, bounded answer.');
  } }, config);
  assert.equal((await controller.interact('Explain the conditions.')).content, 'Complete, bounded answer.');
  assert.equal(calls, 2); assert.equal(controller.usageSnapshot().tokens, 862);
  assert.equal(controller.usageSnapshot().estimated, false);
  assert.equal(events.find(event => event.type === 'model_failure')?.data.partialText, 'The final condition is `unfinished');
  assert.equal(events.filter(event => event.type === 'tool_intent').length, 0);
});

test("the capped-prose guard does not replay complete native tool calls", async t => {
  const config = structuredClone(base);
  config.interaction = { strategy: 'gateway', toolExposure: 'native', calculator: true, maxOutputTokens: 512, maxModelCalls: 4, maxTotalTokens: 32000 };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: 'relay', supportsToolCalls: true, generate: async request => {
    if (request.toolChoice === "none" && request.messages[0].content.includes("Independently solve")) { calls++; return reply(JSON.parse(request.messages.at(-1)!.content).draft); }
    if (++calls === 1) return { message: { role: 'assistant', content: '' }, toolCalls: [{ id: 'complete-call', name: 'calculate', args: { expression: '2+2' } }], usage: { inputTokens: 30, outputTokens: 512, totalTokens: 542 } };
    assert.ok(request.messages.some(message => message.role === 'tool' && message.content.includes('calculate')));
    return reply('4');
  } }, config);
  assert.equal((await controller.interact('Calculate two plus two.')).content, '4');
  assert.equal(calls, 3); assert.equal(events.filter(event => event.type === 'model_recovery').length, 0);
  assert.equal(events.filter(event => event.type === 'tool_receipt' && (event.data.receipt as { tool: string }).tool === 'calculate').length, 1);
});

for (const form of ["double", "args-only"] as const) test(`gateway ${form} wrapper recovers once without another model call`, async t => {
  const config = structuredClone(base); config.interaction = { strategy: "gateway", calculator: true };
  let calls = 0;
  const { controller } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (request.toolChoice === "none" && request.messages[0].content.includes("Independently solve")) { calls++; return reply(JSON.parse(request.messages.at(-1)!.content).draft); }
    if (++calls === 1) {
      const inner = { name: "calculate", args: { expression: "7*9" } };
      return { ...reply(""), toolCalls: [{ id: "calc", name: "codali", args: form === "double" ? { name: "codali", args: inner } : { args: inner } }] };
    }
    assert.match(request.messages.find(m => m.role === "tool")!.content, /63/);
    return reply("63");
  } }, config);
  assert.equal((await controller.interact("Calculate 7*9.")).content, "63");
  assert.equal(calls, 3); assert.equal(controller.turnUsageSnapshot().toolCalls, 1);
});

test("nested gateway recovery preserves read-only permissions and exclusive control batches", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "gateway", calculator: true };
  let calls = 0;
  const wrapped = (id: string, name: string, args: unknown) => ({ id, name: "codali", args: { name: "codali", args: { name, args } } });
  const { controller, root } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return { ...reply(""), toolCalls: [wrapped("write", "write_file", { path: "forbidden.txt", content: "bad" })] };
    if (calls === 2) {
      assert.match(request.messages.filter(m => m.role === "tool").at(-1)!.content, /not permitted|permission|Unknown tool/);
      return { ...reply(""), toolCalls: [wrapped("final", "final_answer", { text: "premature" }), wrapped("calc", "calculate", { expression: "3+4" })] };
    }
    // The lookup sent beside the premature answer runs; only the answer waits.
    const batch = request.messages.filter(m => m.role === "tool").slice(-2).map(m => m.content);
    assert.match(batch[0], /final_answer must be the only call in its batch/);
    assert.match(batch[1], /result\\":7/);
    return reply("No files changed.");
  } }, config);
  assert.equal((await controller.interact("Inspect only; do not change files.")).content, "No files changed.");
  await assert.rejects(fs.stat(path.join(root, "forbidden.txt")), /ENOENT/);
  assert.equal(controller.state, undefined);
});

for (const strategy of ["adaptive", "gateway"] as const) test(`${strategy} inspection exhaustion still hands authorized builds to execution`, async t => {
  const config = structuredClone(base); config.interaction = { strategy, maxInspectionSteps: 1 };
  let calls = 0;
  const { controller } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    calls++;
    assert.deepEqual(request.tools?.map(tool => tool.name), ["start_work", "final_answer"]);
    return { ...reply(""), toolCalls: [{ id: "handoff", name: "start_work", args: { task: "Implement the requested app" } }] };
  } }, config, undefined, false, { permissions: "workspace" });
  t.mock.method(controller, "run", async () => ({ content: "Execution remains open", completed: false }));
  const result = await controller.interact("Build the inventory app. Never deploy it.");
  assert.equal(result.mode, "execute"); assert.equal(result.completed, false); assert.equal(calls, 1);
  assert.match(controller.state!.objective, /Never deploy/);
});

test("substantial calculated answers receive one equation review, and a disputed calculated value is settled by an executed check", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "adaptive", maxModelCalls: 8, maxTotalTokens: 200000, calculator: true, timeoutMs: 1_800_000 };
  const prompt = "A trip is 12 km at 4 km/h. Give its elapsed hours and explain the units.";
  const draft = "The trip takes 48 hours. " + "The calculator evaluated multiplication, but this alone does not establish the governing equation. ".repeat(5);
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "calc", name: "codali", args: { name: "calculate", args: { expression: "12*4" } } }] };
    if (calls === 2) return reply(draft);
    if (calls === 3) {
      assert.equal(request.toolChoice, "none");
      const packet = JSON.parse(request.messages[1].content);
      assert.equal(packet.request, prompt); assert.equal(packet.draft, draft);
      assert.equal(packet.calculations[0].args.expression, "12*4");
      assert.match(request.messages[0].content, /governing equation/);
      return reply("The trip takes 3 hours: 12 km / (4 km/h).");
    }
    // The review executed nothing, so its 3 does not simply replace the calculated 48:
    // the model settles the dispute with an executed check, with tools.
    if (calls === 4) {
      assert.match(request.messages.at(-1)!.content, /disputes[\s\S]*your answer 48 \(from a calculate result\); the review proposes 3/);
      assert.ok(request.tools?.length);
      return { ...reply(""), toolCalls: [{ id: "check", name: "codali", args: { name: "calculate", args: { expression: "12/4" } } }] };
    }
    return reply("The trip takes 3 hours: 12 km / (4 km/h).");
  } }, config);
  assert.match((await controller.interact(prompt)).content, /3 hours/);
  assert.equal(calls, 5); assert.equal(controller.turnUsageSnapshot().modelCalls, 5);
  assert.equal(events.filter(e => e.type === "calculation_answer_audit_contested").length, 1);
  assert.equal(events.filter(e => e.type === "numeric_reconcile_requested").length, 1);
  // One review per turn: the reconciled answer is not reviewed again.
  assert.equal(events.filter(e => e.type === "calculation_answer_audit").length, 0);
});

const numericConfig = (initialTools: string[] = ["run_code", "calculate"]) => {
  const config = structuredClone(base);
  config.interaction = { strategy: "gateway", toolExposure: "native", toolSelection: "progressive", initialTools, calculator: true, maxModelCalls: 12, maxTotalTokens: 200000, timeoutMs: 1_800_000 };
  return config;
};
const sandboxed = { skip: executorStatus().available ? false : executorStatus().reason };
const runPython = (id: string, lines: string[]) => ({ ...reply(""), toolCalls: [{ id, name: "run_code", args: { language: "python", source: lines.map(line => `print(${JSON.stringify(line)})`).join("\n") } }] });

test("delivered values that no executed run shows, or that a later reduced rerun contradicts, go back to be reconciled", sandboxed, async t => {
  // Fresh variant: an (s, S) inventory simulation run in full, then rerun in a
  // reduced form; the draft takes the rerun's count and invents a fill rate.
  const prompt = "Simulate 30 days of an (s, S) inventory policy with s = 4, S = 12, lead time 2 days and the daily demands 3, 1, 4, 0, 2, 5, 1, 3. Return JSON with stockouts, holdingCost and fillRate.";
  const reconciled = '{"stockouts": 14, "holdingCost": 382.5, "fillRate": 0.8925}';
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    calls++;
    if (calls === 1) return runPython("full", ["stockouts = 14", "holding cost = 382.5"]);
    if (calls === 2) return runPython("reduced", ["stockouts = 11", "holding cost = 382.5"]);
    if (calls === 3) return reply('{"stockouts": 11, "holdingCost": 382.5, "fillRate": 0.9137}');
    if (calls === 4) {
      const guidance = request.messages.at(-1)!.content;
      assert.match(guidance, /fillRate: 0\.9137 appears in no program output/);
      assert.match(guidance, /stockouts: you give 11; executed runs report 14 \(run 1, run_code\) then 11 \(run 2, run_code\)/);
      return runPython("again", ["stockouts = 14", "holding cost = 382.5", "fill rate = 0.8925"]);
    }
    return reply(reconciled);
  } }, numericConfig());
  assert.equal((await controller.interact(prompt)).content, reconciled);
  // Call 6 is the independent-method check of the reconciled values; the model ran none, so the answer stands.
  assert.equal(calls, 6);
  assert.deepEqual(events.filter(e => e.type === "numeric_reconcile_requested").map(e => e.data.reason), ["values_without_executed_support"]);
  assert.equal(events.filter(e => e.type === "numeric_cross_check_requested").length, 1);
  assert.deepEqual(events.filter(e => e.type === "numeric_cross_check").map(e => e.data.runs), [0]);
});

test("a computational request answered with no tool call is sent back once to compute", async t => {
  // Fresh variant: an LRU page trace answered from the model's head.
  const prompt = "An LRU cache holds 3 pages. The reference string is 4, 7, 1, 4, 9, 7, 2, 4, 1, 9, 7, 2, 4, 6, 1, 7. Count the hits, misses and evictions and give the final cache contents. Reply with JSON only.";
  const computed = '{"hits": 1, "misses": 15, "evictions": 12, "finalCache": [6, 1, 7]}';
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    calls++;
    if (calls === 1) return reply('{"hits": 4, "misses": 12, "evictions": 9, "finalCache": [4, 6, 1]}');
    if (calls === 2) {
      assert.match(request.messages.at(-1)!.content, /nothing has been computed or executed/);
      assert.ok(request.tools?.some(tool => tool.name === "calculate"));
      return { ...reply(""), toolCalls: [{ id: "count", name: "calculate", args: { expression: "hits = 1; misses = 15; evictions = 12; [hits, misses, evictions, 6, 1, 7]" } }] };
    }
    // The equation review of the calculated answer finds nothing to change.
    if (request.toolChoice === "none") return reply(computed);
    return reply(computed);
  } }, numericConfig(["calculate"]));
  assert.equal((await controller.interact(prompt)).content, computed);
  assert.deepEqual(events.filter(e => e.type === "numeric_reconcile_requested").map(e => e.data.reason), ["computation_without_execution"]);
  // A request that forbids tools is answered as asked.
  let direct = 0;
  const plain = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => { direct++; return reply('{"hits": 4}'); } }, numericConfig(["calculate"]));
  assert.equal((await plain.controller.interact(`${prompt} Work it out by hand without using any tools.`)).content, '{"hits": 4}');
  assert.equal(direct, 1);
});

test("values printed by executed code skip the tool-less review; a review cannot overwrite them", sandboxed, async t => {
  // Fresh variant: a pendulum period computed by code (2.3480408 s), asked to 4 dp.
  const prompt = "A simple pendulum is 1.37 m long with g = 9.81 m/s^2. Give its period and frequency to 4 decimal places as JSON.";
  const draft = '{"period": 2.3480, "frequency": 0.4259}';
  let calls = 0, reviews = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    calls++;
    if (request.toolChoice === "none") { reviews++; return reply('{"period": 2.3481, "frequency": 0.4259}'); }
    if (calls === 1) return { ...reply(""), toolCalls: [{ id: "twopi", name: "calculate", args: { expression: "2*pi" } }] };
    if (calls === 2) return runPython("period", ["period = 2.3480408", "frequency = 0.4258870"]);
    return reply(draft);
  } }, numericConfig());
  assert.equal((await controller.interact(prompt)).content, draft);
  assert.equal(reviews, 0);
  assert.equal(events.find(e => e.type === "calculation_answer_audit_skipped")?.data.reason, "verified_by_executed_code");
});

test("a program-only answer is checked by a second method; a disagreeing field goes back once and the corrected value is delivered", sandboxed, async t => {
  // Fresh variant: a great-circle route whose program reported the bearing of the
  // reverse leg as the arrival bearing. Every value is printed by code, so
  // provenance passes and the tool-less review never runs.
  const prompt = "A ship follows the great-circle route from 35.0 N, 140.0 E to 21.3 N, 157.9 W. Compute its initial bearing and its final (arrival) bearing in degrees, rounded to 2 decimal places. Return JSON with initialBearing and finalBearing.";
  const corrected = '{"initialBearing": 86.70, "finalBearing": 118.63}';
  let calls = 0, reviews = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    calls++;
    if (request.toolChoice === "none") { reviews++; return reply(corrected); }
    if (calls === 1) return runPython("route", ["initial bearing = 86.70", "final bearing = 298.63"]);
    if (calls === 2 || calls === 4) return reply('{"initialBearing": 86.70, "finalBearing": 298.63}');
    if (calls === 3) {
      const guidance = request.messages.at(-1)!.content;
      assert.match(guidance, /independent method/);
      assert.match(guidance, /initialBearing, finalBearing/);
      assert.ok(request.tools?.some(tool => tool.name === "run_code"));
      return runPython("check", ["initialBearing = 86.7012", "finalBearing = 118.6297"]);
    }
    if (calls === 5) {
      const guidance = request.messages.at(-1)!.content;
      assert.match(guidance, /finalBearing: your answer 298\.63; the check printed 118\.6297/);
      assert.doesNotMatch(guidance, /initialBearing: your answer/);
      return runPython("fixed", ["initial bearing = 86.70", "final bearing = 118.63"]);
    }
    return reply(corrected);
  } }, numericConfig());
  assert.equal((await controller.interact(prompt)).content, corrected);
  assert.equal(calls, 6); assert.equal(reviews, 0);
  assert.deepEqual(events.filter(e => e.type === "numeric_reconcile_requested").map(e => e.data.reason), ["independent_check_disagrees"]);
  assert.deepEqual(events.filter(e => e.type === "numeric_cross_check").map(e => e.data.disagreed), [["finalBearing"], []]);
  // The skipped tool-less review is visible even though no calculator ran.
  assert.equal(events.find(e => e.type === "calculation_answer_audit_skipped")?.data.evidence, "code_only");
});

test("a simulation check that agrees within its standard error lets the calculated answer through", sandboxed, async t => {
  // Fresh variant: a three-dice game paid by the number of sixes.
  const prompt = "You roll three fair dice and are paid by the number of sixes: none loses the 1 unit stake, one six wins 1, two sixes win 2, three sixes win 10. Calculate the expected net result per 1 unit bet to 4 decimal places. Return JSON with expectedNet.";
  const draft = '{"expectedNet": -0.0463}';
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    calls++;
    if (request.toolChoice === "none") return reply(draft);
    if (calls === 1) return { ...reply(""), toolCalls: [{ id: "ev", name: "calculate", args: { expression: "(-125 + 75 + 2*15 + 10*1)/216" } }] };
    if (calls === 3) {
      assert.match(request.messages.at(-1)!.content, /expectedNet[\s\S]*name_stderr/);
      return runPython("sim", ["expectedNet = -0.0458", "expectedNet_stderr = 0.0011"]);
    }
    return reply(draft);
  } }, numericConfig());
  assert.equal((await controller.interact(prompt)).content, draft);
  assert.equal(events.filter(e => e.type === "numeric_reconcile_requested").length, 0);
  assert.deepEqual(events.filter(e => e.type === "numeric_cross_check").map(e => [e.data.agreed, e.data.disagreed]), [[1, []]]);
});

test("a review's correction of an unexecuted value is kept while the executed value is restored", sandboxed, async t => {
  const prompt = "A simple pendulum is 1.37 m long with g = 9.81 m/s^2 and released from 0.5 rad. Give its period to 4 decimal places and its maximum speed in m/s as JSON.";
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    calls++;
    if (request.toolChoice === "none") return reply('{"period": 2.3481, "maxSpeed": 1.81}');
    if (calls === 1) return { ...reply(""), toolCalls: [{ id: "twopi", name: "calculate", args: { expression: "2*pi" } }] };
    if (calls === 2) return runPython("period", ["period = 2.3480408"]);
    // maxSpeed has no executed support: the provenance check asks once, the model keeps it.
    if (request.messages.at(-1)!.content.includes("Not delivered yet")) return reply('{"period": 2.3480, "maxSpeed": 1.9}');
    return reply('{"period": 2.3480, "maxSpeed": 1.9}');
  } }, numericConfig());
  assert.deepEqual(JSON.parse((await controller.interact(prompt)).content), { period: 2.348, maxSpeed: 1.81 });
  assert.equal(events.find(e => e.type === "calculation_answer_audit")?.data.restoredExecutedValues, 1);
});

const longDesignDraft = "The reservation state machine moves from held to confirmed under a conditional update. ".repeat(40);
const designPrompt = "Design a reservation service and specify its failure tests.";
const consistencyConfig = () => {
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", maxModelCalls: 5, maxTotalTokens: 64000, timeoutMs: 1_800_000 };
  return config;
};

test("long reasoned answers receive one separately metered consistency audit", async t => {
  const revised = `${longDesignDraft}Stale leaders are fenced by a per-shard epoch.`;
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return reply(longDesignDraft);
    assert.equal(request.toolChoice, "none");
    const packet = JSON.parse(request.messages[1].content);
    assert.equal(packet.request, designPrompt); assert.equal(packet.draft, longDesignDraft);
    assert.match(request.messages[0].content, /Internal consistency audit/);
    return reply(revised);
  } }, consistencyConfig());
  assert.equal((await controller.interact(designPrompt)).content, revised);
  assert.equal(calls, 2); assert.equal(controller.turnUsageSnapshot().modelCalls, 2);
  assert.equal(events.filter(e => e.type === "consistency_answer_audit").length, 1);
});



test("short answers skip the consistency audit", async t => {
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => { calls++; return reply("Use a conditional update."); } }, consistencyConfig());
  assert.match((await controller.interact("How do I avoid oversell?")).content, /conditional update/);
  assert.equal(calls, 1);
  assert.equal(events.filter(e => e.type.startsWith("consistency_answer_audit")).length, 0);
});

test("code-only answers skip the consistency audit however long they are", async t => {
  const code = `\`\`\`python\n${"value = 1\n".repeat(800)}\`\`\``;
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => { calls++; return reply(code); } }, consistencyConfig());
  await controller.interact("Show the module.");
  assert.equal(events.filter(e => e.type.startsWith("consistency_answer_audit")).length, 0);
  assert.ok(calls >= 1);
});

for (const [name, audited, reason] of [["a truncated rewrite", "Too short.", "shrank"], ["an empty rewrite", "", "empty"]] as const) test(`the consistency audit keeps the draft after ${name}`, async t => {
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => ++calls === 1 ? reply(longDesignDraft) : reply(audited) }, consistencyConfig());
  assert.equal((await controller.interact(designPrompt)).content, longDesignDraft);
  assert.equal(events.find(e => e.type === "consistency_answer_audit_rejected")?.data.reason, reason);
});

test("the consistency audit keeps the draft when the rewrite stops at a server output cap", async t => {
  const cut = `${longDesignDraft}Stale leaders are fenced by a per-shard epoch:\n\`\`\`ts\nconst epoch = shard.`;
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => ++calls === 1 ? reply(longDesignDraft) : reply(cut) }, consistencyConfig());
  assert.equal((await controller.interact(designPrompt)).content, longDesignDraft);
  assert.equal(events.find(e => e.type === "consistency_answer_audit_rejected")?.data.reason, "cut_off");
});

test("cut-off detection needs an open code fence or a mid-sentence stop on a round token count", () => {
  assert.equal(looksCutOff("Measure:\n\n- `tick_ms` p", 8192), true);
  assert.equal(looksCutOff("Measure:\n\n- `tick_ms` p", 7616), false);
  assert.equal(looksCutOff("A complete sentence.", 8192), false);
  assert.equal(looksCutOff("Done.\n```ts\nconst a = 1;\n```", 8192), false);
  assert.equal(looksCutOff("Done.\n```ts\nconst a = 1;"), true);
  assert.equal(looksCutOff(""), false);
});

for (const [name, audited, reason] of [
  ["its own input envelope", JSON.stringify({ request: designPrompt, output: {}, draft: longDesignDraft }), "envelope_echo"],
  ["an answer padded far beyond the draft", `${longDesignDraft}${"Further unrequested background. ".repeat(80)}`, "grew"],
] as const) test(`the consistency audit keeps the draft when the rewrite is ${name}`, async t => {
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => ++calls === 1 ? reply(longDesignDraft) : reply(audited) }, consistencyConfig());
  assert.equal((await controller.interact(designPrompt)).content, longDesignDraft);
  assert.equal(events.find(e => e.type === "consistency_answer_audit_rejected")?.data.reason, reason);
});

test("a long design that used the calculator keeps its figures: one consistency audit with the receipts, no equation rewrite", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "adaptive", maxModelCalls: 6, maxTotalTokens: 64000, calculator: true, timeoutMs: 1_800_000 };
  const draft = `${longDesignDraft}Each shard holds 40000/30 = 1333 reservations per second with a 60 s hold timer.`;
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "calc", name: "codali", args: { name: "calculate", args: { expression: "40000/30" } } }] };
    if (calls === 2) return reply(draft);
    assert.doesNotMatch(request.messages[0].content, /Independently solve/);
    assert.match(request.messages[0].content, /Preserve every concrete value/);
    const packet = JSON.parse(request.messages[1].content);
    assert.equal(packet.draft, draft); assert.equal(packet.calculationReceipts[0].args.expression, "40000/30");
    return reply(packet.draft);
  } }, config);
  assert.equal((await controller.interact(designPrompt)).content, draft);
  assert.equal(calls, 3);
  assert.equal(events.filter(e => e.type === "calculation_answer_audit").length, 0);
  assert.equal(events.filter(e => e.type === "consistency_answer_audit").length, 1);
});

test("an answer that stops at a server output cap is continued, not delivered half-written", async t => {
  const head = `${longDesignDraft}The fencing check is:\n\`\`\`ts\nconst epoch = shard.`, tail = "epoch + 1;\n```\nStale leaders are rejected by that comparison.";
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return reply(head);
    if (calls === 2) {
      assert.match(request.messages[0].content, /Write only the continuation/);
      assert.equal(JSON.parse(request.messages[1].content).partialAnswer, head);
      return reply(tail);
    }
    return reply(JSON.parse(request.messages[1].content).draft);
  } }, consistencyConfig());
  assert.equal((await controller.interact(designPrompt)).content, head + tail);
  assert.equal(events.filter(e => e.type === "answer_continued").length, 1);
});

test("rewrite defects and unretrieved links are detected deterministically", () => {
  const draft = "A complete draft answer. ".repeat(20), ok = { message: { content: draft } };
  assert.equal(rewriteDefect(draft, ok, { minRatio: 0.6, maxRatio: 1.5 }), undefined);
  assert.equal(rewriteDefect(draft, { message: { content: "" } }), "empty");
  assert.equal(rewriteDefect(draft, { message: { content: draft }, toolCalls: [{}] }), "tool_call");
  assert.equal(rewriteDefect(draft, { message: { content: `{"request":"x","draft":"y"}` } }), "envelope_echo");
  assert.equal(rewriteDefect(`{"a":1}`, { message: { content: `{"request":1}` } }), undefined, "a JSON answer may legitimately start with any key");
  assert.equal(rewriteDefect(draft, { message: { content: `${draft} and then it stops mid` }, usage: { outputTokens: 8192 } }), "cut_off");
  assert.equal(rewriteDefect(draft, { message: { content: "Short." } }, { minRatio: 0.6 }), "shrank");
  const retrieved = new Set([linkKey("https://example.org/spec"), linkKey("https://vendor.test/notes?v=2")]);
  const answer = "See [the spec](https://example.org/spec) and https://vendor.test/notes?v=2. Also [a memo](https://invented.test/memo) and https://invented.test/memo, plus https://other.test/a.";
  const marked = markUnretrievedLinks(answer, retrieved);
  assert.deepEqual(marked.unretrieved, ["https://invented.test/memo", "https://other.test/a"]);
  assert.equal(marked.answer, "See [the spec](https://example.org/spec) and https://vendor.test/notes?v=2. Also [a memo](https://invented.test/memo) (link not opened in this session) and https://invented.test/memo (link not opened in this session), plus https://other.test/a (link not opened in this session).");
  assert.deepEqual(markUnretrievedLinks("No links here.", retrieved), { answer: "No links here.", unretrieved: [] });
});

test("a printed call to a real but undeclared tool declares it instead of ending the investigation", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "gateway", toolExposure: "native", toolSelection: "progressive", initialTools: [], calculator: true };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    calls++;
    if (calls <= 2) {
      assert.ok(!request.tools?.some(tool => tool.name === (calls === 1 ? "calculate" : "no_such_tool")));
      return reply(`<tool_call>\n<function=${calls === 1 ? "calculate" : "no_such_tool"}>\n<parameter=expression>6*7</parameter>\n</function>\n</tool_call>`);
    }
    if (calls === 3) {
      assert.ok(request.tools?.some(tool => tool.name === "calculate"), "the printed tool is declared after the first repair");
      return { ...reply(""), toolCalls: [{ id: "c", name: "calculate", args: { expression: "6*7" } }] };
    }
    return { ...reply(""), toolCalls: [{ id: "a", name: "final_answer", args: { text: "42" } }] };
  } }, config);
  assert.equal((await controller.interact("What is six times seven? Use the calculator.")).content, "42");
  const repairs = events.filter(event => event.type === "interaction_protocol_repair");
  assert.deepEqual(repairs.map(event => event.data.declared), [["calculate"], []]);
  assert.equal(controller.turnUsageSnapshot().toolCalls, 1, "printed text is never executed");
});

test("a failed consistency audit returns the draft", async t => {
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => {
    if (++calls === 1) return reply(longDesignDraft);
    throw new Error("audit unavailable");
  } }, consistencyConfig());
  assert.equal((await controller.interact(designPrompt)).content, longDesignDraft);
  assert.equal(events.filter(e => e.type === "consistency_answer_audit_failed").length, 1);
});

test("the consistency audit is skipped when the shared budget cannot cover it", async t => {
  const config = consistencyConfig(); config.interaction = { ...config.interaction, maxModelCalls: 1 };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => { calls++; return reply(longDesignDraft); } }, config);
  assert.equal((await controller.interact(designPrompt)).content, longDesignDraft);
  assert.equal(calls, 1);
  assert.equal(events.find(e => e.type === "consistency_answer_audit_skipped")?.data.reason, "remaining_shared_budget");
});

for (const persistent of [false, true]) test(`failed tool batches ${persistent ? 'halt after repeated feedback' : 'allow a corrected response'}`, async t => {
  const config = structuredClone(base);
  config.interaction = { strategy: 'gateway', calculator: true, maxModelCalls: 12, maxInspectionSteps: 30, maxTotalTokens: 1000000 };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: 'fixture', supportsToolCalls: true, generate: async () => {
    calls++;
    if (!persistent && calls === 2) return reply('The invalid calculation was not executed.');
    assert.ok(calls <= 6, 'unchanged failures must eventually halt');
    return { ...reply(''), toolCalls: Array.from({ length: 6 }, (_, index) => ({ id: `invalid-${calls}-${index}`, name: 'codali', args: { name: 'calculate', args: {} } })) };
  } }, config);
  if (persistent) {
    await assert.rejects(controller.interact('Use the calculator if needed.'), /Repeated calculate failure/);
    assert.equal(calls, 6);
  } else {
    assert.equal((await controller.interact('Use the calculator if needed.')).content, 'The invalid calculation was not executed.');
    assert.equal(calls, 2);
    assert.equal(events.filter(event => event.type === 'tool_receipt').length, 6);
  }
});

test('inspection finalization can deliver requested code without creating a durable goal', async t => {
  const config = structuredClone(base); config.interaction = { strategy: 'gateway', maxModelCalls: 1 };
  const source = '```python\ndef double(x):\n    return 2 * x\n```';
  const { controller, events } = await fixture(t, { name: 'fixture', supportsToolCalls: true, generate: async request => {
    const answer = request.tools?.find(tool => tool.name === 'final_answer');
    assert.ok(answer);
    assert.equal(Object.prototype.hasOwnProperty.call(answer.inputSchema?.properties ?? {}, 'checks'), false);
    return { ...reply(''), toolCalls: [{ id: 'answer', name: 'final_answer', args: { text: source } }] };
  } }, config);
  assert.equal((await controller.interact('Return only a Python function in a fenced code block.')).content, source);
  assert.equal(controller.state, undefined);
  assert.equal(events.filter(event => event.type === 'tool_receipt').length, 0);
});

test("without write or command authorization, start_work is refused and the answer is delivered directly", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "adaptive" };
  let calls = 0; let refusal = "";
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "w", name: "codali", args: { name: "start_work", args: { task: "Write and verify module m.py" } } }] };
    refusal = request.messages.filter(message => message.role === "tool").map(message => message.content).join("\n");
    return reply("```python\ndef f():\n    return 1\n```");
  } }, config);
  const result = await controller.interact("Write a Python module f() returning 1. Return exactly one fenced python code block.");
  assert.match(result.content, /def f\(\)/);
  assert.match(refusal, /final_answer/);
  assert.ok(events.some(event => event.type === "execution_unavailable"));
  assert.ok(!events.some(event => event.type === "interaction_handoff"));
  assert.equal(controller.state, undefined);
});

test("near the deadline a finished answer is delivered instead of a code-drift repair call", async t => {
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", toolExposure: "native", toolSelection: "progressive", maxModelCalls: 6, maxTotalTokens: 32000 };
  let calls = 0;
  const answer = "```sql\nSELECT 2 AS v;\n```";
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => {
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "discover", name: "codali", args: { name: "tools_describe", args: { query: "SQL duckdb query data" } } }] };
    if (calls === 2) return { ...reply(""), toolCalls: [{ id: "q", name: "query_data", args: { sql: "SELECT 1 AS v", tables: [] } }] };
    return reply(answer);
  } }, config, undefined, false, { deadlineAt: Date.now() + 45_000 });
  const result = await controller.interact("Give a SQL query that returns one row. Return one fenced sql block.");
  const ran = events.some(event => event.type === "tool_receipt" && (event.data.receipt as { tool: string; status: string }).tool === "query_data" && (event.data.receipt as { status: string }).status === "success");
  if (!ran) { t.skip("query_data is unavailable on this host"); return; }
  assert.equal(result.content, answer);
  assert.equal(calls, 3, "no extra repair call after the answer");
  assert.ok(events.some(event => event.type === "code_drift_reminder_skipped"));
});

test("a search-engine page opened in the browser runs as a web search instead", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "adaptive", maxModelCalls: 10, maxTotalTokens: 160000 };
  t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
  t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
  const queries: string[] = [];
  t.mock.method(DocdexClient.prototype, "webResearch", async (query: string) => { queries.push(query); return { web_context: [{ url: "https://example.org/primary", content: "One experiment measured 27." }] }; });
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => {
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "engine", name: "codali", args: { name: "browser_open", args: { url: "https://html.duckduckgo.com/html/?q=experiment+measured+value" } } }] };
    return reply("One experiment measured 27.");
  } }, config, undefined, true, { allowWeb: true });
  await controller.interact("Research the measured value.");
  assert.deepEqual(queries, ["experiment measured value"]);
  assert.equal(events.find(event => event.type === "search_page_redirected")?.data.query, "experiment measured value");
  assert.ok(!events.some(event => event.type === "tool_receipt" && (event.data.receipt as { tool: string }).tool === "browser_open"));
});

test("final code that the session's last tests fail is re-run by the runtime and sent back once for repair", async t => {
  // .41 regression pack, cycle 5 case 28: every verify_tests run failed, then a
  // rewritten module was delivered untested and crashed on a base case.
  if (!executorStatus().available) { t.skip("OS isolation unavailable"); return; }
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", toolExposure: "native", toolSelection: "progressive", maxModelCalls: 8, maxTotalTokens: 64000 };
  const tests = "import unittest\nfrom approx import half\n\nclass T(unittest.TestCase):\n    def test_half(self):\n        self.assertEqual(half(4), 2)\n";
  let calls = 0, guidance = "";
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "discover", name: "codali", args: { name: "tools_describe", args: { query: "run python unittest tests sandbox verify" } } }] };
    if (calls === 2) return { ...reply(""), toolCalls: [{ id: "run", name: "verify_tests", args: { runner: "python", files: [{ path: "approx.py", content: "def half(x):\n    return x\n" }, { path: "test_approx.py", content: tests }] } }] };
    if (calls === 3) return reply("```python\ndef half(x):\n    return x + 1\n```\n");
    guidance = JSON.stringify(request.messages.at(-1));
    return reply("```python\ndef half(x):\n    return x // 2\n```\n");
  } }, config);
  const answer = await controller.interact("Write half(x) in Python and test it.");
  assert.match(guidance, /The runtime ran your final code against the tests from your last verify_tests run/);
  assert.match(answer.content, /x \/\/ 2/);
  const rerun = events.find(event => event.type === "final_code_rerun");
  assert.equal(rerun?.data.passed, false); assert.equal(rerun?.data.executed, true);
  assert.equal(events.filter(event => event.type === "final_code_rerun").length, 1);
});

test("a model request that never returns is abandoned and retried instead of holding the turn", async t => {
  const config = structuredClone(base);
  let calls = 0; let abandoned = false;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    // The first request is lost in transit: it settles only if its signal fires.
    if (++calls === 1) return new Promise((_, reject) => request.signal!.addEventListener("abort", () => { abandoned = true; reject(new Error("aborted")); }, { once: true }));
    return decision("answer", "Four.");
  } }, config, undefined, false, { modelStallMs: 40 });
  const started = Date.now();
  assert.equal((await controller.interact("What is 2+2?")).content, "Four.");
  assert.ok(abandoned, "the lost request was told to stop");
  assert.ok(events.some(event => event.type === "model_failure" && event.data.responseReason === "stalled"), "the stall is recorded");
  assert.ok(calls >= 2 && Date.now() - started < 15_000);
});

test("the stall allowance follows the model's pace and doubles on every stall of the same request", async () => {
  const { modelStallAllowanceMs } = await import("../OutageWait.js");
  // Ten minutes by default; four times the slowest answered request when that is longer.
  assert.equal(modelStallAllowanceMs(60_000, 65_536, 0), 600_000);
  assert.equal(modelStallAllowanceMs(60_000, 65_536, 226_000), 904_000);
  // A small request cannot need ten minutes: scheduling + prompt read + its whole output at 25 tokens a second.
  assert.equal(modelStallAllowanceMs(2_000, 256, 0), 120_000 + 2_000 + 256 * 40);
  assert.equal(modelStallAllowanceMs(30_000, 6_000, 0), 390_000);
  // Every stall doubles the wait, including for a small request on a model slower than those rates,
  // which the first version cut off at the same 390 s for ever.
  assert.deepEqual([0, 1, 2, 3].map(stalls => modelStallAllowanceMs(30_000, 6_000, 0, stalls)), [390_000, 780_000, 1_560_000, 3_120_000]);
  assert.equal(modelStallAllowanceMs(60_000, 65_536, 0, 1), 1_200_000);
  // Bounded at an hour, or at the base when one request may itself take longer.
  assert.equal(modelStallAllowanceMs(30_000, 6_000, 0, 6), 3_600_000);
  assert.equal(modelStallAllowanceMs(60_000, 65_536, 2_000_000, 3), 3_600_000);
  assert.equal(modelStallAllowanceMs(60_000, 100_000, 2_000_000, 3), 4_180_000);
  // The 158-minute hang of cycle 6 (67k prompt, 65k ceiling, slowest call 226 s) is cut at about 15 minutes.
  assert.ok(modelStallAllowanceMs(67_000, 65_536, 226_000) < 16 * 60_000);
});

test("a streaming request is stalled by silence, not by how long it has been generating", async () => {
  const { modelStreamGapAllowanceMs, modelStallAllowanceMs } = await import("../OutageWait.js");
  // Two minutes of silence, or three times the slowest answered call, never more than the full allowance.
  assert.equal(modelStreamGapAllowanceMs(600_000, 25_000), 120_000);
  assert.equal(modelStreamGapAllowanceMs(600_000, 90_000), 270_000);
  assert.equal(modelStreamGapAllowanceMs(100_000, 0), 100_000);
  // The full allowance before any output is unchanged: a 30k prompt, 65k output ceiling, slowest call 25 s.
  assert.equal(modelStallAllowanceMs(30_000, 65_536, 25_000), 600_000);
});

test("a live long generation in a short turn is never cut while it streams", async t => {
  // A 30-minute task writes one large file: the request streams for far longer than the
  // stall allowance (scaled here to 300 ms), with output every 60 ms. It must finish on its first attempt.
  const config = structuredClone(base); config.interaction = { strategy: "adaptive", timeoutMs: 30 * 60_000 };
  let calls = 0; let streamed: boolean | undefined;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    calls++; streamed = request.stream;
    for (let chunk = 0; chunk < 25; chunk++) {
      await new Promise(resolve => setTimeout(resolve, 60));
      if (request.signal?.aborted) throw new Error("aborted");
      request.onProgress?.();
    }
    return reply("The inventory module is written.");
  } }, config, undefined, false, { modelStallMs: 300 });
  assert.equal((await controller.interact("Write the inventory module.")).content, "The inventory module is written.");
  assert.equal(calls, 1, "the live stream was not abandoned");
  assert.equal(streamed, true, "requests ask for streaming so progress is visible");
  assert.ok(!events.some(event => event.type === "model_failure"));
});

test("a stream that goes silent is abandoned after the gap and sent again", async t => {
  const config = structuredClone(base); config.interaction = { strategy: "adaptive", timeoutMs: 30 * 60_000 };
  let calls = 0; let abandoned = false;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) {
      // Two chunks, then nothing: the connection was lost mid-stream.
      for (let chunk = 0; chunk < 2; chunk++) { await new Promise(resolve => setTimeout(resolve, 50)); request.onProgress?.(); }
      return new Promise((_, reject) => request.signal!.addEventListener("abort", () => { abandoned = true; reject(new Error("aborted")); }, { once: true }));
    }
    return reply("Recovered.");
  } }, config, undefined, false, { modelStallMs: 200 });
  assert.equal((await controller.interact("Summarise the outage notes.")).content, "Recovered.");
  assert.ok(abandoned); assert.equal(calls, 2);
  assert.equal(events.filter(event => event.type === "model_failure" && event.data.responseReason === "stalled").length, 1);
});

test("a gateway failure before generation does not spend its token reservation; a 504 keeps it", async t => {
  for (const failure of [() => new Response(null, { status: 502 }), () => Response.json({ error: { code: "upstream_unavailable" } }, { status: 503 })]) {
    const config = structuredClone(base); config.interaction = { strategy: "adaptive", maxModelCalls: 6, maxTotalTokens: 60000 };
    let calls = 0;
    const { controller, events } = await fixture(t, { name: "fixture", generate: async () => {
      if (++calls <= 2) throw await ModelServiceError.fromResponse(failure());
      return reply("The shipment left on Tuesday.");
    } }, config);
    assert.equal((await controller.interact("When did the shipment leave?")).content, "The shipment left on Tuesday.");
    assert.equal(calls, 3);
    const released = events.filter(e => e.type === "model_receipt" && e.data.status === "failed_without_output");
    assert.equal(released.length, 2);
    assert.ok(released.every(e => Number(e.data.releasedTokens) > 2048));
    assert.equal(events.filter(e => e.type === "model_receipt" && e.data.status === "outcome_unknown").length, 0);
    // Only the answered call's reported tokens are spent; both failed calls still count as calls.
    assert.equal(controller.usageSnapshot().tokens, 320);
    assert.equal(controller.usageSnapshot().modelCalls, 3);
    assert.equal(controller.usageSnapshot().estimated, false);
  }
  // A gateway timeout often arrives after the upstream generated: its reservation stays within budget.
  {
    const config = structuredClone(base); config.interaction = { strategy: "adaptive", maxModelCalls: 6, maxTotalTokens: 60000 };
    let calls = 0;
    const { controller, events } = await fixture(t, { name: "fixture", generate: async () => {
      if (++calls === 1) throw await ModelServiceError.fromResponse(new Response(null, { status: 504 }));
      return reply("The shipment left on Tuesday.");
    } }, config);
    await controller.interact("When did the shipment leave?");
    assert.equal(events.filter(e => e.type === "model_receipt" && e.data.status === "outcome_unknown").length, 1);
    assert.ok(controller.usageSnapshot().tokens > 320 + 2048);
  }
  const { failedWithoutOutput } = await import("../../providers/ModelServiceError.js");
  assert.equal(failedWithoutOutput(new TypeError("fetch failed")), false);
  assert.equal(failedWithoutOutput(new ModelServiceError("service_unavailable", 504, undefined, false, "stalled")), false);
  assert.equal(failedWithoutOutput(await ModelServiceError.fromResponse(new Response(null, { status: 504 }))), false);
  assert.equal(failedWithoutOutput(await ModelServiceError.fromResponse(new Response(null, { status: 500 }))), false);
  const partial = await ModelServiceError.fromResponse(new Response(null, { status: 502 })); partial.partialText = "The shipment";
  assert.equal(failedWithoutOutput(partial), false);
  assert.equal(failedWithoutOutput(await ModelServiceError.fromResponse(new Response(null, { status: 429 }))), false);
  assert.equal(failedWithoutOutput(ModelServiceError.fromRelayError({ code: "timeout", message: "Self-hosted scheduler reservation expired before dispatch completed" })), true);
});

test("a stalled request does not count as the model's pace, and its retry waits twice as long", async t => {
  const config = structuredClone(base);
  let calls = 0; const allowances: number[] = [];
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls <= 2) return new Promise((_, reject) => request.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    return decision("answer", "Four.");
  } }, config);
  // Record the scheduled delays. Timer delivery can be late on a busy host.
  const outage = await import("../OutageWait.js");
  t.mock.method(Object.getPrototypeOf(controller), "stallAllowanceMs", function (this: unknown, input: number, output: number, longest: number, stalls: number) {
    const allowance = outage.modelStallAllowanceMs(input, output, longest, stalls);
    allowances.push(allowance);
    return allowance / 6000;
  });
  assert.equal((await controller.interact("What is 2+2?")).content, "Four.");
  assert.equal(calls, 3);
  assert.equal(allowances[1], allowances[0] * 2);
  assert.equal(events.filter(event => event.type === "model_failure" && event.data.responseReason === "stalled").length, 2);
});

test("an investigation whose final answer cannot be written delivers its evidence instead of nothing", async t => {
  for (const failure of ["service", "time"] as const) {
    const config = structuredClone(base);
    config.interaction = { strategy: "adaptive", maxModelCalls: 6, maxTotalTokens: 80000, ...(failure === "time" ? { timeoutMs: 6_000 } : {}) };
    t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
    t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
    t.mock.method(DocdexClient.prototype, "webResearch", async () => ({ web_context: [{ url: "https://regulator.example/orders/14", content: "Emergency order 14 capped production at 38 aircraft a month from 4 March 2026 until the audit closes." }] }));
    let calls = 0;
    const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
      if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "web", name: "codali", args: { name: "docdex_web_research", args: { query: "production cap order" } } }] };
      // Every later request is the final answer, and it never succeeds.
      if (failure === "service") throw new ModelServiceError("service_unavailable", 504);
      return new Promise((_, reject) => request.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    } }, config, undefined, true, { allowWeb: true, modelStallMs: 600_000 });
    const answer = await controller.interact("Research the production cap and give its date and level.");
    assert.match(answer.content, /^I could not finish writing the answer: (the model service was unavailable \(service unavailable 504\)|the model did not return it before the time limit)\./);
    assert.match(answer.content, /evidence gathered, not an answer/);
    assert.match(answer.content, /1\. https:\/\/regulator\.example\/orders\/14\n {3}"Emergency order 14 capped production at 38 aircraft a month from 4 March 2026/);
    const delivered = events.find(event => event.type === "research_evidence_delivered")!;
    assert.equal(delivered.data.reason, failure === "service" ? "service_unavailable_504" : "time_limit");
    // A stuck research request is given up while the answer can still be written.
    assert.equal(events.some(event => event.type === "inspection_request_abandoned"), failure === "time");
    assert.ok(!events.some(event => event.type === "interaction_failed"));
  }
});

test("a research draft that names open points goes back to research while time remains", async t => {
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", maxModelCalls: 12, maxTotalTokens: 120000, timeoutMs: 1_800_000 };
  t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
  t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
  let searches = 0;
  t.mock.method(DocdexClient.prototype, "webResearch", async () => ++searches === 1
    ? { web_context: [{ url: "https://news.example/a", content: "An amendment to the order is reported to have followed in June 2026." }] }
    : { web_context: [{ url: "https://gazette.example/2026/114", content: "Amendment No. 2 to the order was published and took effect on 2 June 2026." }] });
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    calls++;
    if (calls === 1) return { ...reply(""), toolCalls: [{ id: "web1", name: "codali", args: { name: "docdex_web_research", args: { query: "order amendment" } } }] };
    if (calls === 2) return reply("The order was amended in June 2026. The exact date of the amendment could not be verified; it is alleged by one news site.");
    if (calls === 3) {
      // The draft was not delivered: the open points come back with the time that is left.
      assert.match(request.messages.at(-1)!.content, /Not delivered yet[\s\S]*your draft leaves these points open:\n- The exact date of the amendment could not be verified/);
      return { ...reply(""), toolCalls: [{ id: "web2", name: "codali", args: { name: "docdex_web_research", args: { query: "order amendment gazette date" } } }] };
    }
    if (calls === 4) return reply("The order was amended on 2 June 2026 (https://gazette.example/2026/114).");
    return reply("The order was amended on 2 June 2026, when Amendment No. 2 took effect (https://gazette.example/2026/114).");
  } }, config, undefined, true, { allowWeb: true });
  const answer = await controller.interact("Research the order and give the date of its amendment.");
  assert.match(answer.content, /2 June 2026/);
  assert.doesNotMatch(answer.content, /could not be verified|alleged/);
  assert.equal(searches, 2);
  const pushes = events.filter(event => event.type === "research_coverage_requested");
  assert.equal(pushes.length, 1); assert.equal(pushes[0].data.openPoints, 1);
});

test("requested items a draft silently leaves out go back to research, and nothing is appended to the answer", async t => {
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", maxModelCalls: 14, maxTotalTokens: 200000, timeoutMs: 1_800_000 };
  t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
  t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
  let searches = 0;
  t.mock.method(DocdexClient.prototype, "webResearch", async () => ++searches === 1
    ? { pages: [{ url: "https://agency.example/permits/tb-22", content: "Permit TB-22 was issued on 14 April 2026 and allows dredging of 180,000 cubic metres in Tamsin Bay." }] }
    : { pages: [{ url: "https://tribunal.example/appeals/2026-031", content: "Appeal 2026-031 against permit TB-22 was dismissed on 2 September 2026." }] });
  const prompt = `Research the Tamsin Bay harbour dredging permit and answer each point:
1. The date the environment agency issued the dredging permit.
2. The permitted dredging volume.
3. Whether the permit was appealed.
4. The date the seagrass monitoring report is due.`;
  // Neither answer admits a gap in any wording: items are simply left out.
  const first = "## Tamsin Bay dredging permit\n- Issued on 14 April 2026 by the environment agency (https://agency.example/permits/tb-22).\n- Permitted volume: 180,000 cubic metres (https://agency.example/permits/tb-22).";
  const second = `${first}\n- Appeal: dismissed on 2 September 2026 (https://tribunal.example/appeals/2026-031).`;
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    calls++;
    if (/Evidence audit/.test(String(request.messages[0]?.content))) return reply(JSON.parse(String(request.messages.at(-1)!.content)).draft);
    if (calls === 1) return { ...reply(""), toolCalls: [{ id: "web1", name: "codali", args: { name: "docdex_web_research", args: { query: "Tamsin Bay dredging permit issued volume" } } }] };
    if (calls === 2) return reply(first);
    if (calls === 3) {
      const push = request.messages.map(message => String(message.content)).find(content => content.startsWith("Not delivered yet"))!;
      assert.match(push, /the draft does not settle every requested item\.\n4 items requested, 2 settled\.\nRequested items nothing has been searched or opened for yet:\n- Whether the permit was appealed\n- The date the seagrass monitoring report is due/);
      assert.match(push, /items nothing was done for first/);
      // Every later step carries the state of the requested items.
      assert.match(String(request.messages.at(-1)!.content), /^Requested items, as decided from the request and the saved draft:/);
      return { ...reply(""), toolCalls: [{ id: "web2", name: "codali", args: { name: "docdex_web_research", args: { query: "Tamsin Bay permit appeal" } } }] };
    }
    return reply(second);
  } }, config, undefined, true, { allowWeb: true });
  const answer = await controller.interact(prompt);
  assert.equal(searches, 2);
  const pushes = events.filter(event => event.type === "research_coverage_requested");
  assert.equal(pushes.length, 2);
  assert.equal(pushes[0].data.openPoints, 0); assert.equal(pushes[0].data.itemsOpen, 2); assert.equal(pushes[1].data.itemsOpen, 1);
  assert.match(answer.content, /dismissed on 2 September 2026/);
  // Nothing is appended to the answer: it ends with the model's own last line,
  // and the item the research did not settle is recorded for diagnosis only.
  assert.equal(answer.content.trimEnd(), second.trimEnd());
  assert.doesNotMatch(answer.content, /Requested points this answer does not settle|not answered;/);
  const coverage = events.find(event => event.type === "research_item_coverage")!;
  assert.deepEqual([coverage.data.items, coverage.data.answered, coverage.data.absent], [4, 3, 1]);
});

test("open points are accepted when the time for more research has gone", async t => {
  const config = structuredClone(base);
  // Five minutes in all: the answer reserve leaves less than the four minutes more research needs.
  config.interaction = { strategy: "adaptive", maxModelCalls: 12, maxTotalTokens: 120000, timeoutMs: 300_000 };
  t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
  t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
  t.mock.method(DocdexClient.prototype, "webResearch", async () => ({ web_context: [{ url: "https://news.example/a", content: "An amendment to the order is reported to have followed in June 2026." }] }));
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => {
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "web1", name: "codali", args: { name: "docdex_web_research", args: { query: "order amendment" } } }] };
    return reply("The order was amended in June 2026 (https://news.example/a). The exact date could not be verified.");
  } }, config, undefined, true, { allowWeb: true });
  assert.match((await controller.interact("Research the order and give the date of its amendment.")).content, /could not be verified/);
  assert.ok(!events.some(event => event.type === "research_coverage_requested"));
});

test("a sign-in or quota refusal is reported as such, not papered over with an evidence report", async t => {
  for (const code of ["authentication_failed", "quota_exhausted", "invalid_request"] as const) {
    const config = structuredClone(base);
    config.interaction = { strategy: "adaptive", maxModelCalls: 6, maxTotalTokens: 80000 };
    t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
    t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
    t.mock.method(DocdexClient.prototype, "webResearch", async () => ({ pages: [{ url: "https://regulator.example/orders/14", content: "Emergency order 14 capped production at 38 aircraft a month from 4 March 2026 until the audit closes." }] }));
    let calls = 0;
    const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => {
      if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "web", name: "codali", args: { name: "docdex_web_research", args: { query: "production cap order" } } }] };
      throw new ModelServiceError(code, code === "authentication_failed" ? 401 : code === "quota_exhausted" ? 402 : 400);
    } }, config, undefined, true, { allowWeb: true });
    await assert.rejects(controller.interact("Research the production cap."), new RegExp(code));
    assert.ok(events.some(event => event.type === "interaction_failed"));
    assert.ok(!events.some(event => event.type === "research_evidence_delivered"));
  }
});

test("a draft sent back for open points is delivered if the extra research cannot be finished", async t => {
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", maxModelCalls: 12, maxTotalTokens: 120000, timeoutMs: 1_800_000 };
  t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
  t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
  t.mock.method(DocdexClient.prototype, "webResearch", async () => ({ pages: [{ url: "https://news.example/a", content: "An amendment to the order is reported to have followed in June 2026, according to the ministry." }] }));
  const draft = "The order was amended in June 2026 (https://news.example/a). The exact day could not be verified.";
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => {
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "web1", name: "codali", args: { name: "docdex_web_research", args: { query: "order amendment" } } }] };
    if (calls === 2) return reply(draft);
    // The model service goes down while the open point is being researched.
    throw new ModelServiceError("service_unavailable", 504);
  } }, config, undefined, true, { allowWeb: true });
  const answer = await controller.interact("Research the order and give the date of its amendment.");
  assert.match(answer.content, /The order was amended in June 2026[\s\S]*The exact day could not be verified\./);
  assert.equal(events.find(event => event.type === "research_draft_delivered")!.data.reason, "service_unavailable_504");
  assert.ok(!events.some(event => event.type === "research_evidence_delivered"));
});


test("a research turn writes a draft part-way through, uses its open points, and falls back to it", async t => {
  for (const ending of ["final answer arrives", "model service fails"] as const) {
    const config = structuredClone(base);
    config.interaction = { strategy: "adaptive", maxModelCalls: 14, maxTotalTokens: 200000, timeoutMs: 1_800_000 };
    t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
    t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
    let searches = 0;
    t.mock.method(DocdexClient.prototype, "webResearch", async () => ({ pages: [{ url: `https://gazette.example/notice/${++searches}`, content: `Notice ${searches}: the order was amended in June 2026 and the regulator published guidance on its scope afterwards.` }] }));
    const draft = "The order was amended in June 2026 (https://gazette.example/notice/1). The regulator published guidance on its scope afterwards (https://gazette.example/notice/2). The exact day of the amendment could not be verified from the pages read so far.";
    let calls = 0, draftAsked = false;
    const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
      calls++;
      const last = request.messages.at(-1)!.content;
      if (/Pause the research for one step/.test(last)) {
        // The draft request carries no tools and comes once, after two rounds of evidence.
        assert.equal(draftAsked, false); draftAsked = true;
        assert.equal(request.toolChoice, "none"); assert.equal(searches, 2);
        return reply(draft);
      }
      if (!draftAsked) return { ...reply(""), toolCalls: [{ id: `web${calls}`, name: "codali", args: { name: "docdex_web_research", args: { query: `order amendment ${calls}` } } }] };
      // After the draft the model is told what stays open and how long it has.
      if (searches === 2) {
        assert.match(last, /That draft is saved and is what will be delivered if time runs out\. About \d+ minutes of research remain\. It leaves these points open:\n- The exact day of the amendment could not be verified/);
        if (ending === "model service fails") throw new ModelServiceError("service_unavailable", 504);
        return { ...reply(""), toolCalls: [{ id: "web-open", name: "codali", args: { name: "docdex_web_research", args: { query: "order amendment exact day" } } }] };
      }
      if (ending === "model service fails") throw new ModelServiceError("service_unavailable", 504);
      return reply("The order was amended on 2 June 2026 (https://gazette.example/notice/3); the regulator published guidance afterwards (https://gazette.example/notice/2).");
    } }, config, undefined, true, { allowWeb: true, researchDraftShare: 0 });
    const answer = await controller.interact("Research the order and give the date of its amendment.");
    const saved = events.filter(event => event.type === "research_draft_saved");
    assert.equal(saved.length, 1); assert.equal(saved[0].data.openPoints, 1);
    if (ending === "final answer arrives") {
      assert.match(answer.content, /2 June 2026/); assert.equal(searches, 3);
      assert.ok(!events.some(event => event.type === "research_draft_delivered"));
    } else {
      // Not an evidence list and not nothing: the draft itself.
      assert.match(answer.content, /The order was amended in June 2026[\s\S]*could not be verified/);
      assert.equal(events.find(event => event.type === "research_draft_delivered")!.data.reason, "service_unavailable_504");
      assert.ok(!events.some(event => event.type === "research_evidence_delivered" || event.type === "interaction_failed"));
    }
  }
});

test("no mid-run draft is written early in a turn or without evidence", async t => {
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", maxModelCalls: 10, maxTotalTokens: 120000, timeoutMs: 1_800_000 };
  t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
  t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
  t.mock.method(DocdexClient.prototype, "webResearch", async () => ({ pages: [{ url: "https://gazette.example/notice/1", content: "Notice 1: the order was amended on 2 June 2026, as published in the official gazette." }] }));
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    assert.doesNotMatch(request.messages.at(-1)!.content, /Pause the research/);
    if (++calls <= 3) return { ...reply(""), toolCalls: [{ id: `web${calls}`, name: "codali", args: { name: "docdex_web_research", args: { query: `order amendment ${calls}` } } }] };
    return reply("The order was amended on 2 June 2026 (https://gazette.example/notice/1).");
  } }, config, undefined, true, { allowWeb: true });
  assert.match((await controller.interact("Research the order and give the date of its amendment.")).content, /2 June 2026/);
  assert.ok(!events.some(event => event.type.startsWith("research_draft")));
});

test("when the turn's own time limit cuts into a tool call, the evidence gathered so far is still delivered", async t => {
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", maxModelCalls: 6, maxTotalTokens: 80000, timeoutMs: 8_000 };
  // 8 s, not 3 s: on a slow CI runner routing alone could use 3 s, so the turn
  // ended before the hanging search this test is about.
  t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
  t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
  let searches = 0;
  t.mock.method(DocdexClient.prototype, "webResearch", async (...args: unknown[]) => {
    if (++searches === 1) return { pages: [{ url: "https://regulator.example/orders/14", content: "Emergency order 14 capped production at 38 aircraft a month from 4 March 2026 as recorded by https://regulator.example/unopened." }] };
    // The second search hangs past the turn's limit (a stuck site, a dead network).
    const signal = (args.find(arg => arg && typeof arg === "object" && "signal" in (arg as object)) as { signal?: AbortSignal } | undefined)?.signal;
    return new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error("search never answered")), 60_000); timer.unref(); signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); }, { once: true }); });
  });
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => {
    calls++;
    return { ...reply(""), toolCalls: [{ id: `web${calls}`, name: "codali", args: { name: "docdex_web_research", args: { query: `production cap ${calls}` } } }] };
  } }, config, undefined, true, { allowWeb: true });
  const started = Date.now();
  const answer = await controller.interact("Research the production cap and give its date and level.");
  assert.ok(Date.now() - started < 20_000);
  // On a slow host the guard may abort the in-flight request first; both are the time limit.
  assert.match(answer.content, /^I could not finish writing the answer: (the time limit for this answer was reached|the model did not return it before the time limit)/);
  assert.match(answer.content, /capped production at 38 aircraft a month from 4 March 2026/);
  assert.ok(answer.content.includes("https://regulator.example/unopened (link not opened in this session)"));
  assert.ok(answer.content.includes("https://regulator.example/orders/14\n"));
  assert.equal(events.find(event => event.type === "research_evidence_delivered")!.data.reason, "turn_time_limit");
});

test("a research turn cut off by a crash is continued from its saved evidence and draft after resume", async t => {
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", maxModelCalls: 14, maxTotalTokens: 200000, timeoutMs: 1_800_000 };
  t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
  t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
  let searches = 0, refused = false;
  const uniquePassage = "The harbour office published its amended schedule for summer crossings";
  const refusedAddress = "https://gazette.example/notice-1";
  t.mock.method(DocdexClient.prototype, "webResearch", async () => ({ pages: [{ url: `https://gazette.example/notice/${++searches}`, content: `Notice ${searches}: the order was amended in June 2026 and the regulator published guidance on its scope afterwards. ${searches === 1 ? uniquePassage : ""}` }] }));
  const draft = "The order was amended in June 2026 (https://gazette.example/notice/1); the regulator published guidance afterwards (https://gazette.example/notice/2). The exact day of the amendment could not be verified yet.";
  // First process: two searches, a saved draft, then the process dies mid-call.
  let calls = 0;
  const { controller, root, storage } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    calls++;
    if (/Pause the research for one step/.test(request.messages.at(-1)!.content)) return reply(draft);
    if (calls <= 2) return { ...reply(""), toolCalls: [{ id: `web${calls}`, name: "codali", args: { name: "docdex_web_research", args: { query: `order amendment ${calls}` } } }] };
    if (!refused) {
      refused = true;
      return { ...reply(""), toolCalls: [{ id: "refused", name: "codali", args: { name: "browser_open", args: { url: refusedAddress } } }] };
    }
    throw new Error("process killed");
  } }, config, undefined, true, { allowWeb: true, researchDraftShare: 0 });
  const browser = controller.registry.list().find(tool => tool.name === "browser_open")!;
  const refusedOpen = t.mock.method(browser, "handler", async () => { throw new Error("Page request refused"); });
  await assert.rejects(controller.interact("Research the order and give the date of its amendment."), /process killed/);
  assert.equal(refusedOpen.mock.callCount(), 1);
  const sessionId = controller.sessionId!;
  // Second process: resume finds the unfinished answer with its evidence and draft.
  let resumedCalls = 0; let sawEarlier = false;
  const resumed = new SessionController({ workspaceRoot: root, storageRoot: storage, resolved: { config, hash: orchestrationHash(config), source: "test" }, docdex: true, allowWeb: true, userInstructionsPath: false,
    provider: { name: "fixture", supportsToolCalls: true, generate: async request => {
      resumedCalls++;
      sawEarlier ||= request.messages.some(message => /was interrupted earlier[\s\S]*gazette\.example\/notice\/2[\s\S]*Draft written before the interruption/.test(message.content));
      if (resumedCalls === 1) return { ...reply(""), toolCalls: [{ id: "web3", name: "codali", args: { name: "docdex_web_research", args: { query: "order amendment exact day" } } }] };
      return reply("The order was amended on 2 June 2026 (https://gazette.example/notice/3). The earlier notice remains available (https://gazette.example/notice/1).\n" + uniquePassage + " (" + refusedAddress + ").");
    } } });
  await resumed.resume(sessionId);
  assert.deepEqual(resumed.unfinishedInteraction, { prompt: "Research the order and give the date of its amendment.", evidence: 2, draft: true });
  const answer = await resumed.continueInteraction();
  assert.match(answer.content, /2 June 2026/);
  assert.match(answer.content, /https:\/\/gazette\.example\/notice\/1\)\./);
  assert.ok(answer.content.includes(refusedAddress + " (link not opened in this session)"), "a refusal before the interruption still vetoes a plausible repair");
  assert.ok(sawEarlier, "the continued turn is told what was already gathered");
  assert.equal(searches, 3, "only the missing point was searched again");
  assert.equal(resumed.unfinishedInteraction, undefined);
});

// Cycle 7 (.43 WP-F1/F4). Fresh variants: the gateway envelope mixed with a
// native calculate call, a nameless codali call, and an answer-only session.
test("mixed gateway/native call forms run, a nameless codali call says how to fix it, and answer-only sessions do not offer start_work", async t => {
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", toolExposure: "native", toolSelection: "progressive", maxModelCalls: 8, maxTotalTokens: 64000 };
  let calls = 0; const toolLists: string[][] = []; let rejection = "";
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    toolLists.push((request.tools ?? []).map(tool => tool.name));
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "a", name: "codali", args: { name: "codali", args: { name: "calculate", expression: "17*3" } } }] };
    if (calls === 2) return { ...reply(""), toolCalls: [{ id: "b", name: "calculate", args: { name: "calculate", args: { expression: "51+9" } } }] };
    if (calls === 3) return { ...reply(""), toolCalls: [{ id: "c", name: "codali", args: { name: "codali", args: { expression: "60/4" } } }] };
    rejection = request.messages.filter(message => message.role === "tool").at(-1)!.content;
    return reply("15");
  } }, config);
  assert.equal((await controller.interact("Compute 17*3, add 9, then divide by 4.")).content, "15");
  const ran = events.filter(event => event.type === "tool_receipt").map(event => event.data.receipt as { tool: string; status: string });
  assert.deepEqual(ran.map(receipt => [receipt.tool, receipt.status]), [["calculate", "success"], ["calculate", "success"]]);
  assert.ok(events.some(event => event.type === "interaction_call_unwrapped" && event.data.name === "calculate"));
  assert.match(rejection, /names no tool to run: [\\"]*codali[\\"]* is the gateway itself/);
  assert.match(rejection, /calculate/);
  assert.doesNotMatch(rejection, /Final answers\/work transitions/);
  for (const tools of toolLists) assert.ok(!tools.includes("start_work"), tools.join(","));
});

// Cycle 7 (.43 WP-F3). Fresh variant: a test-only verify call after one that
// carried the module, then final code re-typed differently but still correct.
test("a test-only verify call reuses the session's module, and re-typed final code that passes is delivered without another round", async t => {
  if (!executorStatus().available) { t.skip("OS isolation unavailable"); return; }
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", toolExposure: "native", toolSelection: "progressive", maxModelCalls: 8, maxTotalTokens: 64000 };
  const tests = "import unittest\nfrom clampmod import clamp\n\nclass T(unittest.TestCase):\n    def test_clamp(self):\n        self.assertEqual(clamp(9, 0, 5), 5)\n        self.assertEqual(clamp(-2, 0, 5), 0)\n";
  let calls = 0, carriedSeen = "";
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "discover", name: "codali", args: { name: "tools_describe", args: { names: ["verify_tests"] } } }] };
    if (calls === 2) return { ...reply(""), toolCalls: [{ id: "full", name: "verify_tests", args: { runner: "python", files: [{ path: "clampmod.py", content: "def clamp(x, lo, hi):\n    return max(lo, min(x, hi))\n" }, { path: "test_clampmod.py", content: tests }] } }] };
    if (calls === 3) return { ...reply(""), toolCalls: [{ id: "only-test", name: "verify_tests", args: { runner: "python", files: [{ path: "test_clampmod.py", content: tests + "    def test_inside(self):\n        self.assertEqual(clamp(3, 0, 5), 3)\n" }] } }] };
    carriedSeen = request.messages.filter(message => message.role === "tool").at(-1)!.content;
    return reply("```python\ndef clamp(x, lo, hi):\n    if x < lo:\n        return lo\n    return hi if x > hi else x\n```\n");
  } }, config);
  const answer = await controller.interact("Write clamp(x, lo, hi) in Python and test it.");
  assert.match(carriedSeen, /clampmod\.py was not in this call/);
  assert.match(carriedSeen, /\\"passed\\":true/);
  assert.ok(events.some(event => event.type === "test_files_carried"));
  const rerun = events.find(event => event.type === "final_code_rerun");
  assert.equal(rerun?.data.passed, true);
  assert.match(answer.content, /if x < lo/);
  assert.equal(calls, 4, "the passing re-typed code needed no further model round");
});

test("a web search that timed out is not run again in other words; the model is sent to the body's own site", async t => {
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", maxModelCalls: 8, maxTotalTokens: 120000 };
  t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
  t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
  const searched: string[] = [];
  t.mock.method(DocdexClient.prototype, "webResearch", async (query: string) => {
    searched.push(query);
    if (/dredging/.test(query)) throw new Error("The operation was aborted due to timeout");
    return { web_context: [{ url: "https://orrinharbour.example/ferries/winter", content: "The winter ferry timetable adds a fourth daily crossing from 3 November 2026." }] };
  });
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    calls++;
    if (calls === 1) return { ...reply(""), toolCalls: [{ id: "web1", name: "codali", args: { name: "docdex_web_research", args: { query: "Orrin Harbour Authority dredging permit approval date" } } }] };
    if (calls === 2) {
      const receipt = request.messages.at(-1)!.content;
      // The timeout is final for this sub-question and says where to go instead.
      assert.match(receipt, /\\"retryable\\":false|"retryable":false/);
      assert.match(receipt, /open the responsible organisation's own site with browser_open/);
      return { ...reply(""), toolCalls: [
        { id: "web2", name: "codali", args: { name: "docdex_web_research", args: { query: "Orrin Harbour Authority dredging permit approved date announcement" } } },
        { id: "web3", name: "codali", args: { name: "docdex_web_research", args: { query: "Orrin Harbour winter ferry timetable 2026" } } }] };
    }
    if (calls === 3) {
      const results = request.messages.slice(-2).map(message => message.content).join("\n");
      assert.match(results, /Not run: the same search in other words/);
      assert.match(results, /fourth daily crossing/);
    }
    return reply("The winter timetable adds a fourth daily crossing from 3 November 2026 (https://orrinharbour.example/ferries/winter). The dredging permit date was not found: the search timed out.");
  } }, config, undefined, true, { allowWeb: true });
  await controller.interact("Research the Orrin Harbour dredging permit approval date and the winter ferry timetable.");
  // The reworded repeat cost nothing; the other sub-question was searched.
  assert.deepEqual(searched, ["Orrin Harbour Authority dredging permit approval date", "Orrin Harbour winter ferry timetable 2026"]);
  assert.equal(events.filter(event => event.type === "web_search_repeat_skipped").length, 1);
});

test("the per-step evidence digest lists the sources but does not repeat passages still in the conversation", async t => {
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", maxModelCalls: 10, maxTotalTokens: 400000 };
  t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
  t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
  let searches = 0;
  t.mock.method(DocdexClient.prototype, "webResearch", async () => ({ web_context: [{ url: `https://lockkeepers.example/bulletin/${++searches}`,
    content: `Bulletin ${searches}: lock ${searches} on the Varne canal closes for gate replacement from ${searches} February 2027 for ${searches + 2} weeks, with boats diverted through the river section.` }] }));
  let calls = 0, digests = 0;
  const { controller } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    calls++;
    const digest = request.messages.find(message => message.role === "user" && message.content.startsWith("Evidence retained from this investigation"));
    if (digest) {
      digests++;
      assert.match(digest.content, /"sources":\[/);
      // The bulletins are all still in the conversation's tool results.
      assert.doesNotMatch(digest.content, /"passages"|Bulletin \d/);
    }
    if (calls <= 5) return { ...reply(""), toolCalls: [{ id: `web${calls}`, name: "codali", args: { name: "docdex_web_research", args: { query: `Varne canal lock ${calls} closure` } } }] };
    return reply("Locks 1-5 on the Varne canal close in February 2027 (https://lockkeepers.example/bulletin/1).");
  } }, config, undefined, true, { allowWeb: true });
  await controller.interact("Research the Varne canal lock closures in early 2027.");
  assert.ok(digests >= 1);
});

test("a held research draft is delivered with what was read after it when the final answer cannot be written", async t => {
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", maxModelCalls: 14, maxTotalTokens: 200000, timeoutMs: 1_800_000 };
  t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
  t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
  let searches = 0;
  const pages = [
    "Working group 7 opened the ballot on revision 4.2 of the sensor interface specification in March 2027.",
    "The ballot on revision 4.2 drew comments from eleven member bodies on the timing annex.",
    "Working group 7 announced that revision 4.2 was approved by ballot on 14 May 2027 with 23 votes in favour and 2 against.",
  ];
  t.mock.method(DocdexClient.prototype, "webResearch", async () => ({ pages: [{ url: `https://wg7.example/news/${searches + 1}`, content: pages[searches++] }] }));
  const draft = "Revision 4.2 of the sensor interface specification went to ballot in March 2027 (https://wg7.example/news/1); member bodies commented on the timing annex (https://wg7.example/news/2). The ballot result is not yet established.";
  let calls = 0, draftWritten = false;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    calls++;
    if (/Pause the research for one step/.test(request.messages.at(-1)!.content)) { draftWritten = true; return reply(draft); }
    if (!draftWritten || searches < 3) return { ...reply(""), toolCalls: [{ id: `web${calls}`, name: "codali", args: { name: "docdex_web_research", args: { query: `working group 7 revision 4.2 ballot ${calls}` } } }] };
    // The research after the draft found the result; then the model service goes down.
    throw new ModelServiceError("service_unavailable", 504);
  } }, config, undefined, true, { allowWeb: true, researchDraftShare: 0 });
  const answer = await controller.interact("Research the ballot on revision 4.2 of the working group 7 sensor interface specification: when it opened and its result.");
  assert.ok(answer.content.startsWith(draft));
  assert.match(answer.content, /Found after the answer above was written[\s\S]*https:\/\/wg7\.example\/news\/3\n {3}"Working group 7 announced that revision 4\.2 was approved by ballot on 14 May 2027/);
  // Pages the draft already had are not listed again.
  assert.doesNotMatch(answer.content.slice(draft.length), /news\/1|news\/2/);
  const delivered = events.find(event => event.type === "research_draft_delivered")!;
  assert.equal(delivered.data.reason, "service_unavailable_504");
  assert.equal(delivered.data.postDraftPackets, 1);
});

test("a research answer's audit runs bounded by the time left instead of being skipped when the final call was the slowest", async t => {
  const config = structuredClone(base);
  // Two and a half minutes in all: room for the audit, though not 1.5 times the slowest call.
  config.interaction = { strategy: "adaptive", maxModelCalls: 8, maxTotalTokens: 120000, timeoutMs: 150_000 };
  t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
  t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
  t.mock.method(DocdexClient.prototype, "webResearch", async () => ({ web_context: [{ url: "https://tramways.example/orders/2027-3", content: "Order 2027/3 sets the Line 4 tram speed limit on the bridge at 25 km/h from 1 June 2027." }] }));
  let calls = 0, audited = false;
  const answer = "The Line 4 bridge speed limit is 25 km/h from 1 June 2027 (https://tramways.example/orders/2027-3).";
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    calls++;
    if (calls === 1) return { ...reply(""), toolCalls: [{ id: "web", name: "codali", args: { name: "docdex_web_research", args: { query: "Line 4 tram bridge speed limit order" } } }] };
    if (/Evidence audit/.test(request.messages[0].content)) { audited = true; return reply(answer); }
    // The final answer was the slowest call of the turn: 200 s.
    (controller as unknown as { longestModelMs: number }).longestModelMs = 200_000;
    return reply(answer);
  } }, config, undefined, true, { allowWeb: true });
  assert.match((await controller.interact("Research the Line 4 tram bridge speed limit and its start date.")).content, /25 km\/h/);
  assert.equal(audited, true);
  assert.ok(events.some(event => event.type === "research_answer_audit_bounded"));
  assert.ok(!events.some(event => event.type === "research_answer_audit_skipped"));
});

test("an interrupted browser intent is qualified on first and subsequent resume", async t => {
  const prompt = "Research the harbour depth and cite the inspection.";
  const source = "https://survey.example/harbour/sounding-18", interrupted = "https://survey.example/harbour/sounding/18";
  const passage = "The June survey at Marker S18 measured a navigable depth of 34 metres below the western approach.";
  const draft = "“" + passage + "” (" + interrupted + ").";
  const run = async (resumes: number, failContinuation = false) => {
    const config = structuredClone(base);
    config.interaction = { strategy: "adaptive", experiments: { researchAudit: false }, maxModelCalls: 8, maxTotalTokens: 120000 };
    const options = { name: "fixture", supportsToolCalls: true, generate: async () => reply(draft) };
    const { controller, root, storage } = await fixture(t, options, config);
    const metadata = await controller.store.createSession({ repoRoot: root, task: prompt, kind: "conversation" });
    const sessionId = metadata.sessionId;
    const receipt = { id: "read-receipt", tool: "browser_open", status: "success", args: { url: source }, at: new Date().toISOString(), inputHashes: {}, output: JSON.stringify({ url: source, content: passage, httpStatus: 200 }) };
    const records = [
      { type: "interaction_request", data: { prompt } },
      { type: "tool_receipt", data: { receipt } },
      { type: "research_evidence", data: { packet: { source, tool: "browser_open", passage } } },
      { type: "tool_intent", data: { receipt: { ...receipt, id: "interrupted-receipt", status: "pending", args: { url: interrupted }, output: undefined } } },
    ];
    for (const [i, e] of records.entries()) await controller.store.appendTranscript(sessionId, { type: "note", data: { event: {
      ...e, sequence: i + 1, schemaVersion: 1, sessionId, id: String(i), at: receipt.at } } });
    let client = controller;
    for (let n = 0; n < resumes; n++) {
      client = new SessionController({ workspaceRoot: root, storageRoot: storage, provider: options, resolved: { config, hash: orchestrationHash(config), source: "test" },
        docdex: false, workingStyle: false, userInstructionsPath: false });
      await client.resume(sessionId);
    }
    if (failContinuation) {
      t.mock.method(client as unknown as { loadInstructions(): Promise<void> }, "loadInstructions",
        async () => { throw new Error("temporary instruction read failure"); }, { times: 1 });
      await assert.rejects(client.continueInteraction(), /temporary instruction read failure/);
      assert.equal(client.unfinishedInteraction?.evidence, 1);
    }
    return (await client.continueInteraction()).content;
  };
  const first = await run(1), second = await run(2);
  assert.equal(first, second);
  assert.equal(await run(1, true), first);
  assert.ok(first.includes(interrupted + " (link not opened in this session)"));
});

test("final research presentation repair qualifies new narrative URLs and preserves JSON identifiers and numbers", async t => {
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", experiments: { researchAudit: false }, maxModelCalls: 10, maxTotalTokens: 120000 };
  const read = "https://survey.example/record", missing = "https://survey.example/unseen";
  t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
  t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
  t.mock.method(DocdexClient.prototype, "webResearch", async () => ({ pages: [{ url: read, content: "The station survey covers the western entrance to the sheltered harbour." }] }));
  let calls = 0, formatted = false;
  const { controller } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async req => {
    if (req.messages[0].content.includes("Repair only the final answer")) {
      formatted = true;
      return reply('{"id":9007199254740993,"document":"' + read + '","note":"Another record is ' + missing + '."}');
    }
    if (calls++ === 0) return { ...reply(""), toolCalls: [{ id: "survey", name: "codali", args: { name: "docdex_web_research", args: { query: "station survey" } } }] };
    return reply("The survey covers the western entrance (" + read + ").");
  } }, config, undefined, true, { allowWeb: true });
  const { content } = await controller.interact("Research the survey. Return only JSON with the document, an integer ID and a narrative note.");
  assert.ok(formatted);
  assert.equal(content, '{"id":9007199254740993,"document":"' + read + '","note":"Another record is ' + missing + ' (link not opened in this session)."}');
});

test("failed-only research still qualifies an unsupported citation at delivery", async t => {
  const url = "https://survey.example/unseen";
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", maxModelCalls: 10, maxTotalTokens: 120000 };
  t.mock.method(DocdexClient.prototype, "initialize", async () => ({ repoId: "fixture" }));
  t.mock.method(DocdexClient.prototype, "waitForIndex", async () => ({ num_docs: 1 }));
  t.mock.method(DocdexClient.prototype, "webResearch", async () => { throw new Error("Fixture retrieval failed"); });
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => {
    if (calls++ === 0) return { ...reply(""), toolCalls: [{ id: "search", name: "codali", args: { name: "docdex_web_research", args: { query: "station survey" } } }] };
    return reply("The survey is listed at " + url + ".");
  } }, config, undefined, true, { allowWeb: true });
  const { content } = await controller.interact("Research the station survey.");
  assert.ok(events.some(e => e.type === "tool_receipt" && (e.data.receipt as {status:string}).status === "failed"));
  assert.equal(content, "The survey is listed at " + url + " (link not opened in this session).");
});
