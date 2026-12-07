import test from "node:test";
import assert from "node:assert/strict";
import { betterHeld, definesCode, firstDifference, heldCodeAnswer, moduleBlocks, programRerun, requestAsksForCode, testRunNote, testRunSources } from "../CodeDeliverable.js";

// Fresh variants written for cycle 8 WP-E; none comes from a benchmark task.

test("the held version is the test run with the most passing tests, and a test run outranks a bare program", () => {
  const program = { origin: "run_code" as const, files: [{ content: "def f():\n    return 1\n" }] };
  const run = (passedTests: number) => ({ origin: "verify_tests" as const, files: [{ path: "m.py", content: `# ${passedTests}` }], passedTests, total: 9 });
  assert.equal(betterHeld(program, undefined), true);
  assert.equal(betterHeld(run(3), program), true);
  assert.equal(betterHeld(program, run(3)), false);
  assert.equal(betterHeld(run(5), run(3)), true);
  assert.equal(betterHeld(run(5), run(5)), true, "a tie goes to the later version");
  assert.equal(betterHeld(run(2), run(5)), false, "a regression does not replace a better version");
});

test("a later timing probe cannot displace a program with more of the requested API", () => {
  const program = (content: string) => ({ origin: "run_code" as const, files: [{ language: "python" as const, content }] });
  const full = program("def encode(x): return x\ndef decode(x): return x\n");
  const probe = program("def time_call(f): return f(1)\n");
  const request = "Implement encode(x) and decode(x).";
  assert.equal(betterHeld(probe, full, request), false);
  assert.equal(betterHeld(full, probe, request), true);
  assert.equal(betterHeld(full, full, request), true);
});

test("the delivered held version says what it is and keeps the code unchanged", () => {
  const code = "def merge_spans(spans):\n    return sorted(spans)\n";
  const text = heldCodeAnswer({ origin: "verify_tests", files: [{ path: "spans.py", language: "python", content: code }], passedTests: 4, total: 6 }, "the model did not return it before the time limit");
  assert.match(text, /^I could not finish writing the answer: the model did not return it before the time limit\./);
  assert.match(text, /passed 4 of 6 \(the tests were written in this session/);
  assert.ok(text.includes("```python\ndef merge_spans(spans):\n    return sorted(spans)\n```"));
  const two = heldCodeAnswer({ origin: "verify_tests", files: [{ path: "a.js", language: "javascript", content: "export const a = 1;" }, { path: "b.js", language: "javascript", content: "export const b = 2;" }], passedTests: 2, total: 2 }, "x");
  assert.match(two, /a\.js:\n```javascript\nexport const a = 1;\n```\n\nb\.js:/);
  assert.doesNotMatch(two, /were not checked/);
});

test("source files of a test run exclude the test files", () => {
  const files = testRunSources({ runner: "python", files: [{ path: "ledger.py", content: "def total(x):\n    return x\n" }, { path: "test_ledger.py", content: "import unittest\n" }] });
  assert.deepEqual(files.map(file => file.path), ["ledger.py"]);
});

test("module blocks are fenced code that defines something; usage snippets are not", () => {
  assert.equal(moduleBlocks("```python\nprint(area(2))\n```").length, 0);
  assert.equal(moduleBlocks("```python\n@cache\ndef area(r):\n    return 3.14 * r * r\n```")[0].language, "python");
  assert.equal(moduleBlocks("```js\nexport const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));\n```").length, 1);
  assert.equal(moduleBlocks("```ts\nexport function id<T>(x: T): T { return x; }\n```")[0].language, "typescript");
  assert.equal(definesCode("src='''def f():\n    return 1\n'''\nopen('/tmp/m.py','w').write(src)\nprint(len(src))", "python"), false, "a program that only saves source defines nothing");
  assert.equal(definesCode("def f():\n    return 1\nprint(f())", "python"), true);
});

test("a check program is re-run with the final definitions in place of the checked ones", () => {
  const harness = [
    "from math import isqrt",
    "",
    "def count_squarefree(n):",
    "    \"\"\"Count squarefree k in 1..n.",
    "Counted by inclusion-exclusion.\"\"\"",
    "    return sum(1 for k in range(1, n + 1) if all(k % (d * d) for d in range(2, isqrt(k) + 1)))",
    "",
    "def brute(n):",
    "    return len([k for k in range(1, n + 1) if not any(k % (d * d) == 0 for d in range(2, k + 1))])",
    "",
    "bad = [n for n in range(1, 60) if count_squarefree(n) != brute(n)]",
    "print('bad', len(bad))",
  ].join("\n");
  const answer = "Here it is.\n\n```python\nfrom math import isqrt\n\ndef count_squarefree(n):\n    return sum(1 for k in range(1, n) if all(k % (d * d) for d in range(2, isqrt(k) + 1)))\n\nif __name__ == \"__main__\":\n    print(count_squarefree(10))\n```\n";
  const rerun = programRerun(answer, [{ language: "python", source: harness, stdout: "bad 0\n" }])!;
  assert.deepEqual(rerun.replaced, ["count_squarefree"]);
  assert.equal(rerun.expected, "bad 0\n");
  assert.match(rerun.source, /range\(1, n\) if all/);
  assert.doesNotMatch(rerun.source, /range\(1, n \+ 1\) if all/, "the checked definition is removed, docstring and all");
  assert.doesNotMatch(rerun.source, /__main__/, "the final code's own demo does not run inside the check");
  assert.match(rerun.source, /def brute\(n\)[\s\S]*print\('bad', len\(bad\)\)/);
  // Exactly the executed text: nothing to re-run.
  assert.equal(programRerun("```python\n" + harness.split("\n").slice(2, 6).join("\n") + "\n```", [{ language: "python", source: harness, stdout: "bad 0\n" }]), undefined);
  // A program that checks a differently named function does not test the final code.
  assert.equal(programRerun("```python\ndef squarefree_count(n):\n    return n\n```", [{ language: "python", source: harness, stdout: "bad 0\n" }]), undefined);
});

test("a JavaScript check program is re-run with the final function", () => {
  const harness = "function rotl(x, k) {\n  return ((x << k) | (x >>> (32 - k))) >>> 0;\n}\nconst ref = (x, k) => Number((BigInt(x) << BigInt(k) | BigInt(x) >> BigInt(32 - k)) & 0xffffffffn);\nlet bad = 0;\nfor (let k = 1; k < 32; k++) if (rotl(0x80000001, k) !== ref(0x80000001, k)) bad++;\nconsole.log('bad', bad);";
  const rerun = programRerun("```javascript\nexport function rotl(x, k) {\n  return ((x << k) | (x >>> (31 - k))) >>> 0;\n}\n```", [{ language: "javascript", source: harness, stdout: "bad 0\n" }])!;
  assert.deepEqual(rerun.replaced, ["rotl"]);
  assert.match(rerun.source, /31 - k[\s\S]*const ref/);
  assert.equal((rerun.source.match(/function rotl/g) ?? []).length, 1);
});

test("the first differing output line is reported", () => {
  assert.equal(firstDifference("bad 0\n", "bad 0"), undefined);
  assert.deepEqual(firstDifference("rows 4\nbad 0\n", "rows 4\nbad 3\n"), { line: 2, expected: "bad 0", actual: "bad 3" });
});

test("a failing test run asks for the expectation to be checked against the request, and stalled runs are told to stop", () => {
  const progress = { best: -1, stalled: 0 };
  const first = testRunNote({ passed: false, total: 7, passedTests: 6, failedTests: 1 }, progress)!;
  assert.match(first, /check each failing test's expected value against the request/);
  assert.doesNotMatch(first, /Stop revising/);
  assert.doesNotMatch(testRunNote({ passed: false, total: 7, passedTests: 6, failedTests: 1 }, progress)!, /Stop revising/);
  const third = testRunNote({ passed: false, total: 8, passedTests: 5, failedTests: 3 }, progress)!;
  assert.match(third, /2 runs in a row have not passed more tests than the best version \(6 of 8\)\. Stop revising: deliver the version that passed 6/);
  // Progress resets the count.
  assert.doesNotMatch(testRunNote({ passed: false, total: 8, passedTests: 7, failedTests: 1 }, progress)!, /Stop revising/);
  assert.match(testRunNote({ passed: true, total: 8, passedTests: 8, failedTests: 0 }, progress)!, /deliver this exact code now, unchanged/);
  assert.equal(testRunNote(undefined, progress), undefined);
});

test("a request whose deliverable is code is told from one that only uses programs as helpers", () => {
  for (const request of ["Write merge_spans(spans) in Python.", "Implement a rate limiter class with a token bucket.", "Fix this function:\n```js\nconst f = x => x +\n```", "Create a script that renames photos by date.", "Port the parser to TypeScript."]) assert.equal(requestAsksForCode(request), true, request);
  for (const request of ["Roughly how many litres of rain run off a 120 m² roof in a year?", "Explain how exponential backoff with jitter spaces out retries.", "Research the GPAI code of practice signatories.", "Provide the postal code of the town hall.", "Summarise the treaty in German."]) assert.equal(requestAsksForCode(request), false, request);
});
