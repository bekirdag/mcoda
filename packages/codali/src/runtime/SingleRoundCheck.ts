import type { AnswerEdit } from "./AnswerEdits.js";
import { evaluateWithUnits, numberValues, parseUnit, type AnswerCheck, type FigureResult } from "./FigureCheck.js";
import type { DraftQuantity, IndependentSolve, SolvedQuantity } from "./IndependentSolve.js";

const numericToken = /[-+]?(?:\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)(?:e[-+]?\d+)?/giu;

/** Bind the extraction to the value and unit that the quoted passage actually states. */
function quotesValue(claim: string, value: number, unit = "", allowNamedCount = false): boolean {
  for (const token of claim.matchAll(numericToken)) {
    if (Number(token[0].replace(/,/gu, "")) !== value) continue;
    const suffix = claim.slice(token.index! + token[0].length).trimStart();
    if (unit && suffix.startsWith(unit) && !/^[\p{L}\d/%]/u.test(suffix.slice(unit.length))) return true;
    if (!unit && !/^[%/\p{L}]/u.test(suffix)) return true;
    if (!unit && allowNamedCount) {
      const noun = /^[a-z]+s\b/iu.exec(suffix)?.[0];
      const counted = noun && parseUnit(noun, "bytes", true);
      if (counted && counted.factor === 1 && Object.keys(counted.dims).every(key => key.startsWith("#")) && Object.keys(counted.dims).length) return true;
    }
  }
  return false;
}

/** A strict pilot receipt needs an exact quote, unambiguous units and inputs found
 * independently of the proposed result. The full arm keeps its original checker. */
export function singleRoundCheck(check: AnswerCheck, draft: string, request: string, previousDraft = draft): AnswerCheck {
  const prior = new Set(numberValues(request + "\n" + previousDraft));
  const current = new Set(numberValues(request + "\n" + draft));
  const figures = check.figures.map((figure): FigureResult => {
    const unavailable = { ...figure, matches: false, error: figure.error ?? "unsupported extraction" };
    if (figure.error || figure.suspect || figure.normalised || !figure.claim.trim() || !draft.includes(figure.claim)
      || !quotesValue(figure.claim, figure.stated, figure.unit)) return unavailable;
    const operands = numberValues(figure.expression.replace(/\[[^\]]*\]/gu, ""));
    if (!operands.length || operands.some(value => value !== 1 && (!prior.has(value) || !current.has(value)))) return unavailable;
    // A literal readback cannot independently verify arithmetic.
    if (!/[+*/^]|\d\s*-\s*\d/u.test(figure.expression.replace(/\[[^\]]*\]/gu, ""))) return unavailable;
    if (figure.unit && !figure.expression.includes("[")) return unavailable;
    try {
      const computed = evaluateWithUnits(figure.expression, figure.unit, true);
      return { ...figure, computed, matches: Math.abs(computed - figure.stated) <= 0.02 * Math.max(Math.abs(computed), Math.abs(figure.stated)) };
    } catch { return unavailable; }
  });
  // The target extractor can identify a plan parameter as a hard limit, or lose
  // the unit of the achieved value. Neither is a basis for steering an edit.
  return { figures, targets: [], conflicts: check.conflicts };
}

/** Compare only unambiguous named lookups whose counted and physical units
 * survived both extractions. Missing rows say nothing about the draft. */
export function singleRoundLookup(solve: IndependentSolve, found: DraftQuantity[]): IndependentSolve {
  const comparable = (quantity: SolvedQuantity): boolean => {
    const matches = found.filter(row => row.name === quantity.name);
    if (quantity.value === undefined || quantity.alternative !== undefined || quantity.countsDisagree || matches.length !== 1) return false;
    const row = matches[0], theirs = parseUnit(row.unit, "bytes", true), ours = parseUnit(quantity.unit, "bytes", true);
    if (!theirs || !ours || !quotesValue(row.claim, row.stated, row.unit)) return false;
    const dims = (counts: Record<string, number>) => JSON.stringify(Object.entries(counts).filter(([, count]) => count).sort());
    return dims(theirs.dims) === dims(ours.dims) && quantity.uses.length > 0
      && quantity.uses.every(name => solve.inputs.some(input => input.name === name && !input.assumed && quotesValue(input.quote, input.value, input.unit, true)));
  };
  return { ...solve, quantities: solve.quantities.filter(comparable) };
}

export const SINGLE_RECHECK_PROMPT = `Check the draft's arithmetic and consistency after a scoped edit. Return only JSON. For each calculation give claim (exact quote), expression (arithmetic with physical or counted units in square brackets on its inputs), stated (the value written in the passage), and unit (the result unit copied from the passage). For each conflict give first and second (exact statements) and why.
Recheck only these edits, their dependencies (including conclusions and repeated mentions), and any conflicting occurrences. Each numbered edit needs one editChecks entry. Copy its complete replacement into passage. Set supported true only if EVERY changed assertion follows from the request or unchanged facts and the rest of the answer still agrees. Give basis as an exact supporting quote from the request or the original unchanged text, and explain the inference briefly in reason. Preserve the wording of calculations when substituting corrected numbers. Use a directly quoted basis for changes to other assertions. List exact quotes of dependent or repeated claims elsewhere in dependents, or [] if none. Recompute each changed number and each dependent calculation in figures, with the exact passage as claim and units on the operands. For a stipulated value, quote the stipulation in basis. Include each still-present possibleDependentClaims passage in figures even if its value stayed the same. Return conflicts relevant to the edits only, including ones between two unchanged passages that now conflict. Return valid JSON with figures, conflicts and editChecks. Example entry shape: {"edit":0,"passage":"...","supported":true,"basis":"...","reason":"...","dependents":[]}. If support or coverage is uncertain, mark the edit unsupported.`;


/** A previous derivation that consumes a removed value is a candidate for
 * rechecking. Equal numbers nominate a passage; only its own recalculation
 * can decide its fate. Include downstream derivations and keep their identity. */
export function possibleDependents(previous: AnswerCheck, edits: AnswerEdit[], revised: string): string[] {
  const changed = new Set(edits.flatMap(edit => numberValues(edit.find).filter(n => !numberValues(edit.replace).includes(n))));
  const required = new Set<string>();
  let count = -1;
  while (count !== changed.size) {
    count = changed.size;
    for (const figure of previous.figures) {
      if (!numberValues(figure.expression.replace(/\[[^\]]*\]/gu, "")).some(n => changed.has(n))) continue;
      changed.add(figure.stated);
      if (revised.includes(figure.claim)) required.add(figure.claim);
    }
  }
  return [...required];
}

function parsedObject(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/u, "").replace(/\s*```$/u, ""));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch { /* An invalid extraction cannot validate a revision. */ }
  return undefined;
}

/** Validate fresh evidence against the exact candidate. No carried-forward
 * figure can establish a changed claim or one of its dependencies. */
export function completeSingleExtraction(raw: string): boolean {
  const data = parsedObject(raw);
  return !!data && Array.isArray(data.figures) && Array.isArray(data.conflicts);
}

/** Independent assertions must include the surrounding sentence or complete JSON member.
 * A schedule fragment or affirmative phrase inside a prohibition is not an assertion. */
function statements(text: string): string[] {
  return text.split(/(?<=[.!?])(?:\s+|$)|\n+/u).map(part => part.trim()).filter(Boolean);
}
const identity = (text: string): string => text.toLowerCase().replace(/^the\s+/u, "").replace(/[\s_-]+/gu, " ").trim();
const assertion = (text: string): string => text.trim().replace(/[.!?]$/u, "");
interface Readback { key: string; value: string; text: string }
function readback(text: string): Readback | undefined {
  const match = /^([\p{L}][\p{L}0-9 _-]*?)(?:\s+is\s+|\s*=\s*|:\s+)([^:;\n]+)$/u.exec(assertion(text));
  if (!match) return undefined;
  return { key: identity(match[1]), value: match[2].trim(), text };
}
function surrounding(text: string, part: string): string | undefined {
  const found = statements(text).filter(statement => statement.includes(part));
  return found.length === 1 ? found[0] : undefined;
}
function stipulated(original: string, revised: string, edit: AnswerEdit, request: string, basis: string): boolean {
  const old = surrounding(original, edit.find), next = surrounding(revised, edit.replace);
  if (!old || !next || !statements(request).some(s => assertion(s) === assertion(next) && assertion(s) === assertion(basis))) return false;
  const from = readback(old), to = readback(next);
  return !!from && !!to && from.key === to.key && old.replace(edit.find, edit.replace) === next;
}

const wordsWithNumberSlots = (text: string): string => text.replace(numericToken, "#").replace(/\s+/gu, " ").trim();

/** Check each changed clause. A recalculation can support a numeric replacement
 * within the same statement. A different assertion needs a quoted basis. */
function unsupportedClause(edit: AnswerEdit): boolean {
  const clauses = (text: string) => text.split(/(?:[;\n]+|(?<=[.!?])\s+|\s+(?:and|but|so|therefore)\s+)/iu).map(part => part.trim()).filter(Boolean);
  const original = clauses(edit.find), replacement = clauses(edit.replace);
  if (replacement.length < original.length) return true;
  return replacement.some((clause, index) => {
    if (clause === original[index]) return false;
    return !original[index] || !numberValues(clause).length || wordsWithNumberSlots(original[index]) !== wordsWithNumberSlots(clause);
  });
}

export function singleRevisionDefect(raw: string, fresh: AnswerCheck, request: string, original: string, revised: string,
  edits: AnswerEdit[], required: string[]): string | undefined {
  const data = parsedObject(raw);
  if (!data || !Array.isArray(data.figures) || !Array.isArray(data.conflicts) || !Array.isArray(data.editChecks)
    || data.editChecks.length !== edits.length) return "incomplete_edit_check";
  // Malformed or unanchored conflicts cannot be parsed away to clear a candidate.
  if (data.conflicts.length || fresh.conflicts.length) return "unresolved_conflict";
  const checked = fresh.figures.filter(f => f.matches && !f.error);
  if (checked.length !== fresh.figures.length || data.figures.length !== checked.length) return "unsupported_figure";
  if (required.some(claim => !checked.some(f => f.claim.includes(claim)))) return "unchecked_dependency";

  for (const [index, edit] of edits.entries()) {
    const row = data.editChecks.find(entry => entry && entry.edit === index);
    if (!row || row.supported !== true || row.passage !== edit.replace || !row.passage.trim() || !revised.includes(row.passage)
      || typeof row.basis !== "string" || row.basis.trim().length < 4 || typeof row.reason !== "string" || !row.reason.trim()
      || !Array.isArray(row.dependents)) return "incomplete_edit_check";
    const fromRequest = request.includes(row.basis);
    if (!fromRequest && (!original.includes(row.basis) || !revised.includes(row.basis)
      || edits.some(change => change.find.includes(row.basis) || change.replace.includes(row.basis)))) return "unanchored_basis";
    const given = stipulated(original, revised, edit, request, row.basis);
    if (!given && unsupportedClause(edit)) return "unsupported_changed_claim";
    for (const claim of row.dependents) {
      if (typeof claim !== "string" || claim.trim().length < 4 || !revised.includes(claim)) return "unchecked_dependency";
      if (numberValues(claim).length && !checked.some(f => f.claim.includes(claim) || claim.includes(f.claim))
        && !edits.some(other => other.replace === claim)) return "unchecked_dependency";
    }
    // Each number in an edited passage must have a receipt in this very passage, or the request
    // must stipulate this passage itself. A matching value elsewhere cannot clear it.
    const replacement = edit.replace;
    const tokens = [...replacement.matchAll(numericToken)];
    for (const token of tokens) {
      const value = Number(token[0].replace(/,/gu, ""));
      if (given) continue;
      const covered = checked.some(figure => {
        if (figure.stated !== value || revised.indexOf(figure.claim) !== revised.lastIndexOf(figure.claim)) return false;
        if (figure.claim.includes(replacement)) return true;
        const position = replacement.indexOf(figure.claim);
        return position >= 0 && token.index! >= position && token.index! + token[0].length <= position + figure.claim.length;
      });
      if (!covered) return "unchecked_changed_value";
    }
  }
  return undefined;
}
