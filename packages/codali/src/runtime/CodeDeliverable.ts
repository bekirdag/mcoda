import { isTestFile } from "../tools/verification/VitestTool.js";
import type { TestRun } from "./AnswerVerification.js";
import { noteInsideCodeBlock } from "./InteractionContract.js";

/** The deliverable of a code or answer turn as the runtime holds it between
 * model requests: an executed version chosen for delivery if time runs out.
 *
 * Cycle 8 (rerun-1, case 23): a module that the grader scored 100 was sent to
 * verify_tests three times; the final request then hung until the workflow
 * deadline and the turn ended with nothing, because only research turns had a
 * fallback. The model's draft lived only inside tool arguments. Holding it here
 * makes "write the deliverable first, test after" safe for every turn kind. */
export type CodeLanguage = "python" | "javascript" | "typescript";
export interface HeldCode {
  origin: "verify_tests" | "run_code" | "failed_inline_check";
  files: Array<{ path?: string; language?: CodeLanguage; content: string }>;
  /** verify_tests only: the run's own counts. */
  passedTests?: number;
  total?: number;
}
/** A run_code program that ran to completion, with what it printed and the time it was given. */
export interface ExecutedProgram { language: "python" | "javascript"; source: string; stdout: string; timeoutSeconds?: number }

/** Whether the request's deliverable is code: it asks to write, implement,
 * fix or complete a function, class, module, program or script, or to write
 * something in a programming language. A helper program the model runs to
 * compute or illustrate a non-code answer is not the deliverable, so it is
 * neither held for delivery nor checked for drift. */
export function requestAsksForCode(request: string): boolean {
  const text = request.replace(/\s+/g, " ");
  const verb = "(?:write|implement|create|build|code|develop|provide|produce|fix|debug|repair|refactor|complete|finish|port|translate|rewrite|optimi[sz]e|modify|extend|define)";
  // "code" but not a postal code or a code of practice.
  const noun = "(?:functions?|methods?|class(?:es)?|modules?|programs?|scripts?|(?<!(?:zip|postal|area|country|tax|dress|building|penal|civil|criminal|ethics|legal|tariff|airport|promo|discount|access) )code(?! of\\b)|implementation|library|snippet|algorithm|routines?|parser|endpoint|component|unit tests?|test suite|CLI|SQL query)";
  if (new RegExp(`\\b${verb}\\b[^.?!]{0,80}?\\b${noun}\\b`, "i").test(text)) return true;
  // "Write merge_spans(spans) in Python", "Implement `parse()`".
  if (new RegExp(`\\b${verb}\\s+(?:an?\\s+|the\\s+)?\`?[A-Za-z_$][\\w$.]*\\s*\\(`, "i").test(text)) return true;
  if (new RegExp(`\\b${verb}\\b[^.?!]{0,120}?\\bin (?:(?:python|javascript|typescript|node(?:\\.js)?|rust|go|java|ruby|php|kotlin|swift|bash|sql)\\b|c\\+\\+|c#)`, "i").test(text)) return true;
  return /```/.test(request) && new RegExp(`\\b(?:fix|debug|repair|refactor|complete|finish|port|translate|rewrite|optimi[sz]e)\\b`, "i").test(text);
}

export const languageOfPath = (path: string): CodeLanguage | undefined =>
  path.endsWith(".py") ? "python" : /\.[cm]?ts$/.test(path) ? "typescript" : /\.[cm]?js$/.test(path) ? "javascript" : undefined;
const FENCE_LANGUAGE: Record<string, CodeLanguage> = { python: "python", py: "python", javascript: "javascript", js: "javascript", mjs: "javascript", typescript: "typescript", ts: "typescript" };
const normalize = (value: string) => value.replace(/\r\n/g, "\n").trim();

/** Lines that start a top-level statement, and the names each one declares.
 * Indentation decides for Python; for JavaScript a top-level line starts at
 * column 0 and is not a closing bracket, a comment or a chained call, which
 * holds for formatted code. Lines inside triple-quoted strings, template
 * literals and block comments are never starts. Heuristic by design: a wrong
 * split makes a rerun fail to build, which is reported as "not re-run", never
 * as a failure of the code. */
interface Chunk { start: number; end: number; names: string[]; kind: "function" | "declaration" | "statement" }
const chunks = (source: string, language: "python" | "javascript"): { lines: string[]; chunks: Chunk[] } => {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const starts: number[] = [];
  let open: string | undefined;
  lines.forEach((line, index) => {
    const inside = open !== undefined;
    const delimiters = language === "python" ? /"""|'''/g : /`|\/\*|\*\//g;
    for (const match of line.matchAll(delimiters)) {
      if (language === "javascript" && /^\s*\/\//.test(line)) break;
      const token = match[0];
      if (open === undefined) { if (token !== "*/") open = token === "/*" ? "*/" : token; }
      else if (token === open) open = undefined;
    }
    if (inside || !line.trim() || /^\s/.test(line)) return;
    if (language === "python" ? /^[#)\]}]/.test(line) : /^(?:[)\]}.]|\/\/|\/\*|\*)/.test(line)) return;
    starts.push(index);
  });
  // A decorator belongs to the definition under it.
  const merged = starts.filter((start, i) => !(language === "python" && i > 0 && /^@/.test(lines[starts[i - 1]])));
  const result: Chunk[] = [];
  for (let i = 0; i < merged.length; i++) {
    const start = merged[i], end = merged[i + 1] ?? lines.length;
    let head = start;
    if (language === "python" && /^@/.test(lines[start])) while (head + 1 < end && !/^(?:async\s+def|def|class)\s/.test(lines[head])) head++;
    const line = lines[head];
    const fn = language === "python"
      ? /^(?:async\s+def|def|class)\s+([A-Za-z_]\w*)/.exec(line)
      : /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\s*\*?\s*|class\s+)([A-Za-z_$][\w$]*)/.exec(line);
    if (fn) { result.push({ start, end, names: [fn[1]], kind: "function" }); continue; }
    const declaration = language === "python"
      ? /^(?:import\s|from\s+\S+\s+import\s)/.test(line) ? [] : /^([A-Za-z_][\w]*(?:\s*,\s*[A-Za-z_]\w*)*)\s*(?::[^=]+)?=(?!=)/.exec(line)?.[1].split(",").map(name => name.trim())
      : /^import\s/.test(line) ? [] : /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/.exec(line)?.slice(1);
    const isImport = language === "python" ? /^(?:import\s|from\s+\S+\s+import\s)/.test(line) : /^import\s/.test(line);
    result.push({ start, end, names: declaration ?? [], kind: isImport || declaration ? "declaration" : "statement" });
  }
  return { lines, chunks: result };
};

/** Fenced code blocks that define a function or class: the deliverable kind
 * of code, not a usage example or a one-line command. */
export function moduleBlocks(text: string): Array<{ language: CodeLanguage; code: string }> {
  const blocks: Array<{ language: CodeLanguage; code: string }> = [];
  for (const match of text.matchAll(/^```(python|py|javascript|js|mjs|typescript|ts)\s*\n([\s\S]*?)^```\s*$/gm)) {
    const language = FENCE_LANGUAGE[match[1]], code = normalize(match[2]);
    const defines = language === "python" ? /^(?:async\s+def|def|class)\s+\w+/m
      : /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\s*\*?\s*\w+|class\s+\w+)|^(?:export\s+)?(?:const|let)\s+\w+\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|\w+\s*=>)/m;
    if (code && defines.test(code)) blocks.push({ language, code });
  }
  return blocks;
}

/** Whether a run_code program is a deliverable (it defines code), not only a computation. */
export const definesCode = (source: string, language: "python" | "javascript"): boolean =>
  chunks(source, language).chunks.some(chunk => chunk.kind === "function");

/** Preserve an unverified module draft only when Python reached a top-level
 * self-check after defining a function named in the request. Retain the exact
 * declaration prefix, without the inline test driver that fails on import. */
export function draftBeforeFailedCheck(source: string, stderr: string, request: string): HeldCode | undefined {
  if (!/^AssertionError(?:$|:)/.test(stderr.trimEnd().split("\n").at(-1) ?? "")) return;
  const frame = [...stderr.matchAll(/^\s*File "([^"]+)", line (\d+), in ([^\n]+)$/gm)].at(-1);
  if (!frame || frame[1] !== "main.py" || frame[3].trim() !== "<module>") return;
  const parsed = chunks(source, "python");
  const failedLine = Number(frame[2]) - 1;
  const check = parsed.chunks.find(chunk => chunk.kind === "statement");
  if (!check || check.start > failedLine || !/^assert\b/.test(parsed.lines[check.start]) || !/^assert\b/.test(parsed.lines[failedLine] ?? "")) return;
  const requested = new Set([...request.matchAll(/\b([A-Za-z_]\w*)\s*\(/g)].map(match => match[1]));
  if (!parsed.chunks.some(chunk => chunk.start < check.start && chunk.kind === "function" && chunk.names.some(name => requested.has(name)))) return;
  const content = parsed.lines.slice(0, check.start).join("\n").trimEnd();
  const used = new Set(content.match(/[A-Za-z_]\w*/g));
  const missingDefinition = parsed.chunks.some(chunk => chunk.start > check.start && chunk.kind === "function" &&
    chunk.names.some(name => requested.has(name) || used.has(name)));
  if (missingDefinition) return;
  return { origin: "failed_inline_check", files: [{ language: "python", content }] };
}

/** The source files of a test run (everything that is not a test file). */
export function testRunSources(run: TestRun): Array<{ path: string; content: string }> {
  const runner = run.runner === "python" || run.runner === "node" ? run.runner : undefined;
  return run.files.filter(file => !isTestFile(file, runner ?? (file.path.endsWith(".py") ? "python" : "vitest")));
}

/** Whether a newly executed version should replace the held one. A verify_tests
 * run outranks a bare program run; among test runs the one with more passing
 * tests is kept. Bare programs are compared by requested function coverage.
 * Ties go to the later run. */
export function betterHeld(next: HeldCode, held: HeldCode | undefined, request = ""): boolean {
  if (!held) return true;
  if (held.origin === "failed_inline_check") return true;
  if (next.origin === "failed_inline_check") return false;
  if (next.origin !== held.origin) return next.origin === "verify_tests";
  if (next.origin === "run_code") {
    // A later timing or diagnostic program can run successfully while omitting
    // the public functions the user asked for. Prefer the more complete draft.
    const named = new Set([...request.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)].map(match => match[1]));
    const coverage = (program: HeldCode) => {
      const file = program.files[0];
      if (!file || (file.language !== "python" && file.language !== "javascript")) return 0;
      const declarations = chunks(file.content, file.language).chunks.filter(chunk => chunk.kind === "function").flatMap(chunk => chunk.names);
      return new Set(declarations.filter(name => named.has(name))).size;
    };
    return !named.size || coverage(next) >= coverage(held);
  }
  return (next.passedTests ?? 0) >= (held.passedTests ?? 0);
}

/** The answer delivered from the held version when the model's own final
 * answer cannot be had. It says what it is and what its last run showed. */
export function heldCodeAnswer(held: HeldCode, reason: string, codeOnly = false): string {
  const what = held.origin === "verify_tests"
    ? `the version of the code that passed the most of this session's tests, unchanged; ${held.total ? `it passed ${held.passedTests ?? 0} of ${held.total}${(held.passedTests ?? 0) < held.total ? " (the tests were written in this session and were not checked against the request)" : ""}` : "its test run reported no counts"}`
    : held.origin === "failed_inline_check"
      ? "an unverified draft of the module. A sandbox assertion failed after these definitions. The inline self-checks are omitted"
      : "a program that ran to completion in this session and may contain only a partial implementation";
  const blocks = held.files.map(file => `${held.files.length > 1 && file.path ? `${file.path}:\n` : ""}\`\`\`${file.language ?? ""}\n${file.content.replace(/\r\n/g, "\n").replace(/\n+$/, "")}\n\`\`\``);
  const notice = `I could not finish writing the answer: ${reason}. Below is ${what}.`;
  if (codeOnly && blocks.length === 1) {
    const annotated = noteInsideCodeBlock(blocks[0], `Incomplete delivery: ${reason}. This is ${what}.`);
    if (annotated) return annotated;
  }
  return `${notice}\n\n${blocks.join("\n\n")}\n`;
}

export interface TestRunCounts { passed?: boolean; total?: number; passedTests?: number; failedTests?: number; }
/** Guidance returned with a test run. In cycle 8, 68% of code tokens were
 * spent after a module the grader scored 100 already existed: the model's own
 * expected values were wrong and it kept rewriting working code to match them.
 * A failing test is first checked against the request, a full pass is
 * delivered as is, and runs that stop improving end the revision loop.
 * `progress` is updated in place (best passing count, runs since it rose). */
export function testRunNote(data: TestRunCounts | undefined, progress: { best: number; stalled: number }): string | undefined {
  if (!data || typeof data.total !== "number") return undefined;
  if (data.passed === true) return "Every test in this run passed. If these tests cover the request, deliver this exact code now, unchanged: retyped code is code that has not run.";
  const passed = typeof data.passedTests === "number" ? data.passedTests : data.total - (data.failedTests ?? 0);
  if (passed > progress.best) { progress.best = passed; progress.stalled = 0; } else progress.stalled++;
  const check = "Before changing the code, check each failing test's expected value against the request and name the sentence it follows: hand-written expected values are often wrong for long specifications, and code that passes most tests may already be right. Change the code only for failures that trace to the request; correct or remove a test whose expectation does not. Where you can, compute expected values with a brute-force or reference version written from the request instead of typing them. The version that passed the most tests so far is kept and is delivered if time runs out.";
  if (progress.stalled < 2) return check;
  return `${check} ${progress.stalled} runs in a row have not passed more tests than the best version (${progress.best} of ${data.total}). Stop revising: deliver the version that passed ${progress.best}, unchanged, and list the failing expectations you could not trace to the request.`;
}

/** The last successful check program with the final answer's definitions in
 * place of the executed ones, and the output that program printed before.
 * Anchor case 28 of cycle 5 (cycle 8 rerun-3): a module checked only with
 * run_code against brute force was retyped in the final answer with an
 * indexing bug; nothing re-ran it because the final rerun covered only
 * verify_tests. Undefined unless the mapping is unambiguous: one module block
 * in a program language, not already executed as written, and a program that
 * defines and then uses one of its functions. */
export function programRerun(text: string, programs: ExecutedProgram[]): { language: "python" | "javascript"; source: string; code: string; expected: string; replaced: string[]; original: ExecutedProgram } | undefined {
  const blocks = moduleBlocks(text).filter(block => block.language !== "typescript");
  if (blocks.length !== 1 || blocks[0].code.length > 40_000) return;
  const block = blocks[0] as { language: "python" | "javascript"; code: string };
  const candidates = programs.filter(program => program.language === block.language);
  if (candidates.some(program => normalize(program.source).includes(block.code))) return;
  const final = chunks(block.code, block.language);
  // Only the final code's definitions go in: not its demo prints or main block.
  const finalDeclarations = final.chunks.filter(chunk => chunk.kind !== "statement");
  const finalNames = new Set(finalDeclarations.flatMap(chunk => chunk.names));
  const finalFunctions = new Set(final.chunks.filter(chunk => chunk.kind === "function").flatMap(chunk => chunk.names));
  if (!finalFunctions.size) return;
  for (const program of [...candidates].reverse()) {
    const harness = chunks(program.source, program.language);
    const replacedChunks = harness.chunks.filter(chunk => chunk.kind !== "statement" && chunk.names.some(name => finalNames.has(name)));
    const replaced = [...new Set(replacedChunks.flatMap(chunk => chunk.names))].filter(name => finalFunctions.has(name));
    if (!replaced.length) continue;
    const kept = harness.chunks.filter(chunk => !replacedChunks.includes(chunk));
    const keptText = kept.map(chunk => harness.lines.slice(chunk.start, chunk.end).join("\n")).join("\n");
    // The check must call what it replaces; otherwise it does not test the final code.
    if (!replaced.some(name => new RegExp(`(?<![\\w$.])${name.replace(/\$/g, "\\$")}\\s*\\(`).test(keptText))) continue;
    const insertion = finalDeclarations.map(chunk => final.lines.slice(chunk.start, chunk.end).join("\n")).join("\n").trimEnd();
    const first = replacedChunks[0];
    const out: string[] = [];
    for (const chunk of harness.chunks) {
      if (chunk === first) out.push(insertion);
      else if (!replacedChunks.includes(chunk)) out.push(harness.lines.slice(chunk.start, chunk.end).join("\n"));
    }
    // Lines before the first top-level statement (a leading comment, a shebang).
    const lead = harness.chunks.length ? harness.lines.slice(0, harness.chunks[0].start).join("\n") : "";
    return { language: program.language, source: `${lead ? `${lead}\n` : ""}${out.join("\n")}\n`, code: block.code, expected: program.stdout, replaced, original: program };
  }
}

/** The first line where two outputs differ, for a short report. */
export function firstDifference(expected: string, actual: string): { line: number; expected: string; actual: string } | undefined {
  const a = normalize(expected).split("\n"), b = normalize(actual).split("\n");
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? "").trimEnd() !== (b[i] ?? "").trimEnd()) return { line: i + 1, expected: (a[i] ?? "(no line)").slice(0, 300), actual: (b[i] ?? "(no line)").slice(0, 300) };
}
