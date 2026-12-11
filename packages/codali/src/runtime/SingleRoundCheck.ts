import { evaluateWithUnits, numberValues, parseUnit, type AnswerCheck, type FigureResult } from "./FigureCheck.js";
import type { DraftQuantity, IndependentSolve, SolvedQuantity } from "./IndependentSolve.js";

const numericToken = /[-+]?(?:\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)(?:e[-+]?\d+)?/giu;

/** Bind the extraction to the value and unit that the quoted passage actually states. */
function quotesValue(claim: string, value: number, unit = ""): boolean {
  for (const token of claim.matchAll(numericToken)) {
    if (Number(token[0].replace(/,/gu, "")) !== value) continue;
    const suffix = claim.slice(token.index! + token[0].length).trimStart();
    if (unit && suffix.startsWith(unit) && !/^[\p{L}\d/%]/u.test(suffix.slice(unit.length))) return true;
    if (!unit && !/^(?:%|[kMGT]i?[Bb](?:ytes?)?|ms|s|h|hours?|seconds?|minutes?|million|billion|[kMGT])(?:\b|$)/u.test(suffix)) return true;
  }
  return false;
}

/** A strict pilot receipt needs an exact quote, unambiguous units and inputs found
 * independently of the proposed result. The full arm keeps its original checker. */
export function singleRoundCheck(check: AnswerCheck, draft: string, inputText: string): AnswerCheck {
  const inputs = numberValues(inputText);
  const figures = check.figures.map((figure): FigureResult => {
    const unavailable = { ...figure, matches: false, error: figure.error ?? "unsupported extraction" };
    if (figure.error || figure.suspect || figure.normalised || !figure.claim.trim() || !draft.includes(figure.claim)
      || !quotesValue(figure.claim, figure.stated, figure.unit)) return unavailable;
    const operands = numberValues(figure.expression.replace(/\[[^\]]*\]/gu, ""));
    if (!operands.length || operands.some(value => !inputs.includes(value) && value !== 1)) return unavailable;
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
      && quantity.uses.every(name => solve.inputs.some(input => input.name === name && !input.assumed && quotesValue(input.quote, input.value, input.unit)));
  };
  return { ...solve, quantities: solve.quantities.filter(comparable) };
}
