import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionController, type SessionEvent, type SessionControllerOptions } from "../SessionController.js";
import { orchestrationHash, type OrchestrationConfig } from "../../config/OrchestrationConfig.js";
import type { Provider, ProviderResponse } from "../../providers/ProviderTypes.js";
import { executorStatus } from "../../tools/shell/IsolatedExecutor.js";
import { ModelServiceError } from "../../providers/ModelServiceError.js";
import { betterHeld, draftBeforeFailedCheck } from "../CodeDeliverable.js";

// Cycle 8 WP-E: code delivery at the deadline and a tested final. Every task
// here is a fresh variant written for these tests, not a benchmark task.
const base: OrchestrationConfig = { schemaVersion: 1, profile: "test", providers: { local: { adapter: "openai-compatible", baseUrl: "http://127.0.0.1:1/v1" } }, models: { model: { provider: "local", catalogId: "test", revision: "1", operations: ["chat.completions"], contextWindow: 32768, maxOutputTokens: 2048, supportsTools: true } }, bindings: { lead: { candidates: ["model"] }, router: { useBinding: "lead" }, reviewer: { useBinding: "lead" } } };
const reply = (content: string): ProviderResponse => ({ message: { role: "assistant", content }, usage: { inputTokens: 300, outputTokens: 20, totalTokens: 320 } });
const fixture = async (t: test.TestContext, provider: Provider, config = base, options: Partial<SessionControllerOptions> = {}) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "codali-held-")));
  const storage = await fs.mkdtemp(path.join(os.tmpdir(), "codali-held-state-"));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); await fs.rm(storage, { recursive: true, force: true }); });
  const events: SessionEvent[] = [];
  const controller = new SessionController({ workspaceRoot: root, storageRoot: storage, resolved: { config, hash: orchestrationHash(config), source: "test" }, provider, docdex: false, userInstructionsPath: false, onEvent: e => events.push(e), workingStyle: false, ...options });
  return { controller, events };
};
const discover = (query: string) => ({ ...reply(""), toolCalls: [{ id: "discover", name: "codali", args: { name: "tools_describe", args: { query } } }] });
const hang = (signal?: AbortSignal) => new Promise<ProviderResponse>((_, reject) => signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));

// Interval merging: the module is right; two of the session's own tests expect
// touching intervals to stay apart, which the request does not say.
const spans = "def merge_spans(spans):\n    out = []\n    for lo, hi in sorted(spans):\n        if out and lo <= out[-1][1]:\n            out[-1][1] = max(out[-1][1], hi)\n        else:\n            out.append([lo, hi])\n    return [tuple(s) for s in out]\n";
const spanTests = "import unittest\nfrom spans import merge_spans\n\nclass T(unittest.TestCase):\n"
  + "    def test_empty(self):\n        self.assertEqual(merge_spans([]), [])\n"
  + "    def test_one(self):\n        self.assertEqual(merge_spans([(1, 2)]), [(1, 2)])\n"
  + "    def test_overlap(self):\n        self.assertEqual(merge_spans([(1, 4), (2, 6)]), [(1, 6)])\n"
  + "    def test_unsorted(self):\n        self.assertEqual(merge_spans([(8, 9), (1, 3)]), [(1, 3), (8, 9)])\n"
  + "    def test_touching(self):\n        self.assertEqual(merge_spans([(1, 2), (2, 3)]), [(1, 2), (2, 3)])\n"
  + "    def test_touching_chain(self):\n        self.assertEqual(merge_spans([(0, 1), (1, 5), (5, 7)]), [(0, 1), (1, 5), (5, 7)])\n";
const verifySpans = { ...reply(""), toolCalls: [{ id: "run", name: "verify_tests", args: { runner: "python", files: [{ path: "spans.py", content: spans }, { path: "test_spans.py", content: spanTests }] } }] };

test("a code turn whose final request never returns delivers its last tested module before the time limit", async t => {
  if (!executorStatus().available) { t.skip("OS isolation unavailable"); return; }
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", toolExposure: "native", toolSelection: "progressive", maxModelCalls: 3, maxTotalTokens: 64000, timeoutMs: 20_000 };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return discover("run python unittest tests sandbox verify");
    if (calls === 2) return verifySpans;
    return hang(request.signal);
  } }, config);
  const started = Date.now();
  const answer = await controller.interact("Write merge_spans(spans) in Python: merge overlapping closed intervals and return them sorted. Test it.");
  assert.ok(Date.now() - started < 19_000, "delivered before the turn's own limit");
  assert.match(answer.content, /^I could not finish writing the answer: the model did not return it before the time limit\./);
  assert.match(answer.content, /passed 4 of 6/);
  assert.ok(answer.content.includes(`\`\`\`python\n${spans.trimEnd()}\n\`\`\``), "the tested module, unchanged");
  const held = events.find(event => event.type === "held_deliverable_delivered")!;
  assert.equal(held.data.reason, "time_limit"); assert.equal(held.data.origin, "verify_tests"); assert.equal(held.data.finalizing, true);
  assert.ok(!events.some(event => event.type === "interaction_failed"));
});

test("a code turn whose model service keeps failing delivers its last tested module", async t => {
  if (!executorStatus().available) { t.skip("OS isolation unavailable"); return; }
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", toolExposure: "native", toolSelection: "progressive", maxModelCalls: 6, maxTotalTokens: 64000 };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => {
    if (++calls === 1) return discover("run python unittest tests sandbox verify");
    if (calls === 2) return verifySpans;
    throw new ModelServiceError("service_unavailable", 504);
  } }, config);
  const answer = await controller.interact("Write merge_spans(spans) in Python: merge overlapping closed intervals and return them sorted. Test it.");
  assert.match(answer.content, /the model service was unavailable \(service unavailable 504\)/);
  assert.ok(answer.content.includes(spans.trimEnd()));
  assert.equal(events.find(event => event.type === "held_deliverable_delivered")!.data.reason, "service_unavailable_504");
});

test("a failing test run asks for the expectation to be checked against the request before the code is changed", async t => {
  if (!executorStatus().available) { t.skip("OS isolation unavailable"); return; }
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", toolExposure: "native", toolSelection: "progressive", maxModelCalls: 6, maxTotalTokens: 64000 };
  let calls = 0, toolResult = "";
  const { controller } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return discover("run python unittest tests sandbox verify");
    if (calls === 2) return verifySpans;
    toolResult = request.messages.filter(message => message.role === "tool").map(message => message.content).join("\n");
    return reply(`\`\`\`python\n${spans}\`\`\`\n`);
  } }, config);
  const answer = await controller.interact("Write merge_spans(spans) in Python: merge overlapping closed intervals and return them sorted. Test it.");
  assert.match(toolResult, /check each failing test's expected value against the request/);
  assert.ok(answer.content.includes(spans.trimEnd()));
  assert.doesNotMatch(answer.content, /Runtime check/);
});

// Nearest smaller value to the left, checked only with run_code against brute force.
const nearest = "def nearest_smaller_left(xs):\n    out, stack = [], []\n    for x in xs:\n        while stack and stack[-1] >= x:\n            stack.pop()\n        out.append(stack[-1] if stack else None)\n        stack.append(x)\n    return out\n";
const harness = `import random\n\n${nearest}\ndef brute(xs):\n    return [next((xs[j] for j in range(i - 1, -1, -1) if xs[j] < xs[i]), None) for i in range(len(xs))]\n\nrandom.seed(5)\nbad = sum(nearest_smaller_left(xs) != brute(xs) for xs in ([random.randint(0, 4) for _ in range(random.randint(0, 9))] for _ in range(400)))\nprint("bad", bad)\n`;

test("final code checked only with run_code is re-run in the check program, and a changed result goes back to the model", async t => {
  if (!executorStatus().available) { t.skip("OS isolation unavailable"); return; }
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", toolExposure: "native", toolSelection: "progressive", maxModelCalls: 8, maxTotalTokens: 64000 };
  // The retyped final keeps equal values on the stack: wrong for repeated values.
  const retyped = nearest.replace("stack[-1] >= x", "stack[-1] > x");
  let calls = 0, guidance = "";
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return discover("run python program sandbox run_code");
    if (calls === 2) return { ...reply(""), toolCalls: [{ id: "check", name: "run_code", args: { language: "python", source: harness } }] };
    if (calls === 3) return reply(`Checked against brute force.\n\n\`\`\`python\n${retyped}\`\`\`\n`);
    guidance = JSON.stringify(request.messages.at(-1));
    return reply(`\`\`\`python\n${nearest}\`\`\`\n`);
  } }, config);
  const answer = await controller.interact("Write nearest_smaller_left(xs) in Python: for each element, the closest earlier element that is strictly smaller, or None.");
  const ran = events.some(event => event.type === "tool_receipt" && (event.data.receipt as { tool: string; status: string }).tool === "run_code" && (event.data.receipt as { status: string }).status === "success");
  if (!ran) { t.skip("run_code is unavailable on this host"); return; }
  assert.match(guidance, /re-ran your last successful check program \(run_code\) with the final answer's nearest_smaller_left/);
  assert.match(guidance, /its output changed/);
  assert.ok(answer.content.includes("stack[-1] >= x"));
  assert.doesNotMatch(answer.content, /stack\[-1\] > x/);
  const rerun = events.find(event => event.type === "final_code_rerun")!;
  assert.equal(rerun.data.tool, "run_code"); assert.equal(rerun.data.passed, false);
});

test("with no time to repair, a re-run that fails is stated in the answer instead of passing as checked", async t => {
  if (!executorStatus().available) { t.skip("OS isolation unavailable"); return; }
  const config = structuredClone(base);
  // Three calls: the third request is the final one, so no repair round is possible.
  config.interaction = { strategy: "adaptive", toolExposure: "native", toolSelection: "progressive", maxModelCalls: 3, maxTotalTokens: 64000 };
  const retyped = nearest.replace("stack[-1] >= x", "stack[-1] > x");
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => {
    if (++calls === 1) return discover("run python program sandbox run_code");
    if (calls === 2) return { ...reply(""), toolCalls: [{ id: "check", name: "run_code", args: { language: "python", source: harness } }] };
    return reply(`\`\`\`python\n${retyped}\`\`\`\n`);
  } }, config);
  const answer = await controller.interact("Write nearest_smaller_left(xs) in Python: for each element, the closest earlier element that is strictly smaller, or None.");
  if (!events.some(event => event.type === "tool_receipt" && (event.data.receipt as { tool: string }).tool === "run_code")) { t.skip("run_code is unavailable on this host"); return; }
  assert.match(answer.content, /Runtime check: the final code was re-run with this session's last successful check program and its output changed \(output line 1: "bad \d+", expected "bad 0"\); treat it as not verified\./);
});

test("a code answer is not sent through the equation review because of a trivial calculation", async t => {
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", toolExposure: "native", toolSelection: "progressive", maxModelCalls: 6, maxTotalTokens: 64000 };
  let calls = 0; const systems: string[] = [];
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    systems.push(String(request.messages[0]?.content ?? ""));
    if (++calls === 1) return { ...reply(""), toolCalls: [{ id: "probe", name: "codali", args: { name: "calculate", args: { expression: "2+2" } } }] };
    return reply("```python\ndef weekday_count(start, end):\n    return sum(1 for d in range((end - start).days + 1) if (start.weekday() + d) % 7 < 5)\n```\n");
  } }, config);
  const answer = await controller.interact("Write weekday_count(start, end) in Python counting Monday-Friday dates in the inclusive range.");
  if (!events.some(event => event.type === "tool_receipt" && (event.data.receipt as { tool: string; status: string }).tool === "calculate" && (event.data.receipt as { status: string }).status === "success")) { t.skip("calculate is unavailable"); return; }
  assert.match(answer.content, /def weekday_count/);
  assert.ok(!systems.some(system => /Independently solve the original quantitative request/.test(system)), "no equation review");
  assert.equal(events.find(event => event.type === "calculation_answer_audit_skipped")?.data.reason, "code_answer");
});

// Review fixes (cycle 8): fresh variants.
const runCode = (source: string, timeoutSeconds?: number) => ({ ...reply(""), toolCalls: [{ id: "check", name: "run_code", args: { language: "python", source, ...(timeoutSeconds ? { timeoutSeconds } : {}) } }] });
const ranCode = (events: SessionEvent[]) => events.some(event => event.type === "tool_receipt" && (event.data.receipt as { tool: string; status: string }).tool === "run_code" && (event.data.receipt as { status: string }).status === "success");

test("a code-only fallback preserves its incomplete-delivery notice inside the block", async t => {
  if (!executorStatus().available) { t.skip("OS isolation unavailable"); return; }
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", toolExposure: "native", toolSelection: "progressive", maxModelCalls: 6, maxTotalTokens: 64000 };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) {
      assert.match(request.messages[0].content, /complete implementation/);
      return discover("run python program sandbox run_code");
    }
    if (calls === 2) return runCode("def sample(x): return x\nprint(sample(1))");
    throw new ModelServiceError("service_unavailable", 503);
  } }, config);
  const answer = await controller.interact("Implement encode(x) and decode(x) in Python. Return exactly one fenced python code block, no prose.");
  assert.ok(ranCode(events));
  assert.match(answer.content, /^```python\n[\s\S]*# Incomplete delivery: [^\n]*partial implementation[^\n]*\n```$/);
});

test("a final-call timeout delivers an unverified module after its inline check failed", async t => {
  if (!executorStatus().available) { t.skip("OS isolation unavailable"); return; }
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", toolExposure: "native", toolSelection: "progressive", maxModelCalls: 3, maxTotalTokens: 64000, timeoutMs: 20_000 };
  const implementation = "def area(w, h):\n    return w * h\n";
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) return discover("run python program sandbox run_code");
    if (calls === 2) return runCode(implementation + "\nassert area(2, 3) == 7");
    return hang(request.signal);
  } }, config);
  const answer = await controller.interact("Write area(w, h) in Python. Return exactly one fenced python code block, no prose.");
  assert.ok(answer.content.includes(implementation));
  assert.match(answer.content, /# Incomplete delivery: [^\n]*unverified draft[^\n]*assertion failed/);
  assert.doesNotMatch(answer.content, /assert area/);
  assert.equal(events.find(event => event.type === "held_deliverable_delivered")?.data.origin, "failed_inline_check");
});

test("failed inline checks cannot displace successful code or hide a dependency or implementation failure", () => {
  const prompt = "Write area(w, h) in Python.";
  const source = "def area(w, h): return w * h\nassert area(2, 3) == 7";
  const error = '  File "main.py", line 2, in <module>\nAssertionError';
  const draft = draftBeforeFailedCheck(source, error, prompt)!;
  assert.ok(draft);
  const passed = { ...draft, origin: "run_code" as const };
  assert.equal(betterHeld(draft, passed, prompt), false);
  assert.equal(betterHeld(passed, draft, prompt), true);
  assert.equal(draftBeforeFailedCheck(source, error.replace("<module>", "area"), prompt), undefined);
  assert.equal(draftBeforeFailedCheck(source, error.replace("AssertionError", "NameError"), prompt), undefined);
  assert.equal(draftBeforeFailedCheck(source, error, "Write perimeter(w, h) in Python."), undefined);
  assert.equal(draftBeforeFailedCheck(source.replace("w * h", "product(w, h)") + "\ndef product(w, h): return w * h", error, prompt), undefined);
});

test("an ordered numeric trace gets the execution tool early and keeps its draft when only arithmetic ran", async t => {
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", toolExposure: "native", toolSelection: "progressive", maxModelCalls: 3, maxTotalTokens: 64000 };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    if (++calls === 1) {
      assert.match(request.messages[0].content, /execute the sequence in run_code/);
      return { ...reply(""), toolCalls: [{ id: "part", name: "codali", args: { name: "calculate", args: { expression: "3+7" } } }] };
    }
    assert.doesNotMatch(request.messages[0].content, /Independently solve the original quantitative request/);
    return reply('{"balance":12}');
  } }, config);
  const answer = await controller.interact("Apply these transactions in order to a balance of 3: add 7, withdraw 2, then add 4. Return only JSON with the balance.");
  assert.equal(answer.content, '{"balance":12}');
  assert.ok(events.some(e => e.type === "calculation_answer_audit_skipped" && e.data.reason === "requires_executed_trace"));
});

test("a check program whose own output is not reproducible does not make a retyped final look changed", async t => {
  if (!executorStatus().available) { t.skip("OS isolation unavailable"); return; }
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", toolExposure: "native", toolSelection: "progressive", maxModelCalls: 3, maxTotalTokens: 64000 };
  const mean = "def sample_mean(xs):\n    return sum(xs) / len(xs)\n";
  // Unseeded: every run prints other numbers, whatever the code.
  const check = `import random\n\n${mean}\nxs = [random.random() for _ in range(6)]\nprint(round(sum(xs), 9), abs(sample_mean(xs) - sum(xs) / 6) < 1e-12)\n`;
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => {
    if (++calls === 1) return discover("run python program sandbox run_code");
    if (calls === 2) return runCode(check);
    return reply(`\`\`\`python\ndef sample_mean(xs):\n    total = sum(xs)\n    return total / len(xs)\n\`\`\`\n`);
  } }, config);
  const answer = await controller.interact("Write sample_mean(xs) in Python returning the arithmetic mean of a non-empty list.");
  if (!ranCode(events)) { t.skip("run_code is unavailable on this host"); return; }
  assert.doesNotMatch(answer.content, /its output changed/);
  const rerun = events.find(event => event.type === "final_code_rerun")!;
  assert.equal(rerun.data.passed, false); assert.equal(rerun.data.reproducible, false);
});

test("the final rerun keeps the checked program's time limit and is skipped when it cannot finish before the deadline", async t => {
  if (!executorStatus().available) { t.skip("OS isolation unavailable"); return; }
  const retyped = nearest.replace("stack[-1] >= x", "stack[-1] > x");
  const run = async (timeoutMs: number, timeoutSeconds: number) => {
    const config = structuredClone(base);
    config.interaction = { strategy: "adaptive", toolExposure: "native", toolSelection: "progressive", maxModelCalls: 3, maxTotalTokens: 64000, timeoutMs };
    let calls = 0;
    const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => {
      if (++calls === 1) return discover("run python program sandbox run_code");
      if (calls === 2) return runCode(harness, timeoutSeconds);
      return reply(`\`\`\`python\n${retyped}\`\`\`\n`);
    } }, config);
    const answer = await controller.interact("Write nearest_smaller_left(xs) in Python: for each element, the closest earlier element that is strictly smaller, or None.");
    return { answer, events };
  };
  const roomy = await run(600_000, 45);
  if (!ranCode(roomy.events)) { t.skip("run_code is unavailable on this host"); return; }
  assert.equal(roomy.events.find(event => event.type === "final_code_rerun")!.data.timeoutSeconds, 45);
  assert.match(roomy.answer.content, /its output changed/);
  // 90 s turn, 120 s program limit: a rerun could run past the deadline.
  const tight = await run(90_000, 120);
  assert.ok(!tight.events.some(event => event.type === "final_code_rerun"));
  assert.equal(tight.events.find(event => event.type === "final_code_rerun_skipped")!.data.reason, "deadline");
  assert.doesNotMatch(tight.answer.content, /its output changed/);
});

test("a non-code answer is not replaced by a helper program when the model service fails", async t => {
  if (!executorStatus().available) { t.skip("OS isolation unavailable"); return; }
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", toolExposure: "native", toolSelection: "progressive", maxModelCalls: 6, maxTotalTokens: 64000 };
  let calls = 0;
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async () => {
    if (++calls === 1) return discover("run python program sandbox run_code");
    if (calls === 2) return runCode("def runoff(area, mm, loss):\n    return area * mm * (1 - loss)\n\nprint(runoff(120, 640, 0.15))\n");
    throw new ModelServiceError("service_unavailable", 503);
  } }, config);
  const outcome = await controller.interact("Roughly how many litres of rain run off a 120 m² roof in a year with 640 mm of rainfall if 15% is lost?").then(answer => answer.content, (error: Error) => `error: ${error.message}`);
  if (!ranCode(events)) { t.skip("run_code is unavailable on this host"); return; }
  assert.doesNotMatch(outcome, /last program executed|def runoff/);
  assert.ok(!events.some(event => event.type === "held_deliverable_delivered"));
});

test("an illustrative function in a non-code answer is not checked for drift against helper programs", async t => {
  if (!executorStatus().available) { t.skip("OS isolation unavailable"); return; }
  const config = structuredClone(base);
  config.interaction = { strategy: "adaptive", toolExposure: "native", toolSelection: "progressive", maxModelCalls: 6, maxTotalTokens: 64000 };
  const helper = "def delays(n, base=1.0):\n    return [base * 2 ** i for i in range(n)]\n\nprint(delays(5))\n";
  const final = "Each retry waits twice as long as the one before, up to a cap, plus random jitter so clients do not retry in step. With a 1 s base the waits are 1, 2, 4, 8 and 16 s.\n\n```python\ndef delays(n, base=1.0, cap=30.0):\n    return [min(cap, base * 2 ** i) for i in range(n)]\n```\n";
  let calls = 0; const prompts: string[] = [];
  const { controller, events } = await fixture(t, { name: "fixture", supportsToolCalls: true, generate: async request => {
    prompts.push(JSON.stringify(request.messages.at(-1)));
    if (++calls === 1) return discover("run python program sandbox run_code");
    if (calls === 2) return runCode(helper);
    return reply(final);
  } }, config);
  const answer = await controller.interact("Explain how exponential backoff with jitter spaces out retries, with a short illustration of the waits.");
  if (!ranCode(events)) { t.skip("run_code is unavailable on this host"); return; }
  assert.doesNotMatch(answer.content, /Runtime check/);
  assert.ok(!prompts.some(prompt => /differs from code actually executed/.test(prompt)), "no drift reminder");
  assert.ok(!events.some(event => ["untested_final_code", "final_code_rerun", "code_drift_reminder_skipped"].includes(event.type)));
});
