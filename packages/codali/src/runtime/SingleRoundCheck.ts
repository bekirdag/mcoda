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

export const SINGLE_SOLVE_NOTE = `
Use names that match the request's explicit field labels ("Pass time" is pass_time). Quote each complete input declaration, including its subject and unit. For textual stipulations return a readbacks list of complete, verbatim request statements assigning a named field. For calculations give formulas over named inputs or other named quantities.`;
export const SINGLE_RECHECK_PROMPT = `Check the draft's arithmetic and consistency after a scoped edit. Return only JSON. For each calculation give claim (exact quote), expression (arithmetic with physical or counted units in square brackets on its inputs), stated (the value written in the passage), and unit (the result unit copied from the passage). For each calculated result copy its complete labeled assertion as claim. Add operands, the ordered list of independent input or quantity names for the numeric literals in expression. Expanded or chained formulas may be used; recheck every intermediate quantity you use. For each derived field and each intermediate it uses, add a methods entry with its name and statement, a complete governing relationship quoted verbatim from the request or from an unchanged draft fact also stated in a retrieved passage. The statement must bind the result, the operands and the operator (for example "Travel time equals distance divided by speed." or "For total delay, setup and transfer run in sequence; the duration ends when both finish."). Quoting just the numerical input values is insufficient. Use that governing statement as the edit's basis. For each conflict give first and second (exact statements) and why.
Recheck only these edits, their dependencies (including conclusions and repeated mentions), and any conflicting occurrences. Each numbered edit needs one editChecks entry. Copy its complete replacement into passage. Set supported true only if EVERY changed assertion follows from the request or unchanged facts and the rest of the answer still agrees. Give basis as an exact supporting quote from the request or the original unchanged text, and explain the inference briefly in reason. Preserve the wording of calculations when substituting corrected numbers. Use a directly quoted basis for changes to other assertions. List exact quotes of dependent or repeated claims elsewhere in dependents, or [] if none. Recompute each changed number and each dependent calculation in figures, with the exact passage as claim and units on the operands. For a stipulated value, quote the stipulation in basis. Include each still-present possibleDependentClaims passage in figures even if its value stayed the same. Return conflicts relevant to the edits only, including ones between two unchanged passages that now conflict. Return valid JSON with figures, conflicts and editChecks. Example entry shape: {"edit":0,"passage":"...","supported":true,"basis":"...","reason":"...","dependents":[]}. For each supplied occurrence copy its edit, statement position, offset, token, quantity and entire passage into occurrenceChecks (use the field names provided). Each offset identifies one numeric token in that passage. Return relation "same", "different" or "unknown"; for "different" quote as subject the whole named subject of the clause governing that exact token. Silent or ambiguous occurrences leave the draft in place. If support or coverage is uncertain, mark the edit unsupported.`;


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
  const body = text.trim();
  if (body.startsWith("{")) {
    const data = parsedObject(body);
    if (!data) return [];
    const members = [...body.matchAll(/(?:^\{|,)\s*("(?:[^"\\]|\\.)*"\s*:\s*(?:"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?|true|false|null))\s*(?=[,}])/giu)].map(match => match[1]);
    // A nested object or duplicate key needs a path-aware proof.
    if (members.length !== Object.keys(data).length || Object.values(data).some(value => value !== null && typeof value === "object")) return [];
    return members;
  }
  return text.split(/(?<=[.!?])(?:\s+|$)|\n+/u).map(part => part.trim()).filter(Boolean);
}
const identity = (text: string): string => text.replace(/([a-z])([A-Z])/gu, "$1 $2").toLowerCase().replace(/^the\s+/u, "").replace(/[\s_-]+/gu, " ").trim();
const assertion = (text: string): string => text.trim().replace(/[.!?]$/u, "");
interface Readback { key: string; value: string; text: string }
function readback(text: string): Readback | undefined {
  if (text.startsWith('"')) {
    const member = parsedObject("{" + text + "}");
    if (!member || Object.keys(member).length !== 1) return undefined;
    const [key, value] = Object.entries(member)[0];
    return { key: identity(key), value: String(value), text };
  }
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
  if (!old || !next || !statements(request).includes(basis)) return false;
  const source = readback(basis), from = readback(old), to = readback(next);
  if (!source || !to || source.key !== to.key || source.value !== to.value) return false;
  if (statements(request).map(readback).some(other => other?.key === source.key && other.value !== source.value)) return false;
  return !!from && !!to && from.key === to.key && old.replace(edit.find, edit.replace) === next;
}

const scalarToken = /^(?<value>-?(?:\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)(?:e[-+]?\d+)?)(?:\s+(?<unit>[a-z%][a-z0-9%/ -]*))?$/iu;
function scalar(field: Readback) {
  const match = scalarToken.exec(field.value);
  return match?.groups && { value: Number(match.groups.value.replace(/,/gu, "")), unit: match.groups.unit ?? "" };
}

function formula(expression: string, resolve: (name: string) => string | undefined): string | undefined {
  const source = expression.replace(/\s+/gu, "");
  const tokens = source.match(/[a-z_][a-z_0-9]*|[()+*/-]/giu) ?? [];
  if (tokens.join("") !== source || tokens.length > 150) return undefined;
  let pos = 0;
  const term = (): string | undefined => {
    const next = tokens[pos++];
    if (next !== "(") return next && resolve(next);
    const inside = sum(0);
    return tokens[pos++] === ")" ? inside : undefined;
  };
  const sum = (min: number): string | undefined => {
    let left = term();
    while (left && pos < tokens.length) {
      const op = tokens[pos], level = op === "*" || op === "/" ? 2 : op === "+" || op === "-" ? 1 : 0;
      if (!level || level < min) break;
      pos++;
      const right = sum(level + 1);
      if (!right) return undefined;
      left = `(${left}${op}${right})`;
    }
    return left;
  };
  const tree = sum(0);
  return pos === tokens.length ? tree : undefined;
}

function groundedInputs(solve: IndependentSolve, request: string) {
  const fields = statements(request).map(readback).filter((f): f is Readback => !!f);
  return new Map(solve.inputs.flatMap(input => {
    const matches = fields.filter(field => field.key === identity(input.name));
    const field = matches[0], value = field && scalar(field);
    return matches.length === 1 && !input.assumed && field.text === input.quote && value && value.value === input.value && value.unit === (input.unit ?? "")
      ? [[input.name, input] as const] : [];
  }));
}

export function groundedSolve(solve: IndependentSolve, request: string, raw: string): DesignSolve | undefined {
  const inputs = groundedInputs(solve, request);
  const known = new Set(inputs.keys()), valid = new Set<SolvedQuantity>();
  for (let size = -1; size !== known.size;) {
    size = known.size;
    for (const q of solve.quantities) {
      if (known.has(q.name) || q.value === undefined || q.countsDisagree || q.alternative !== undefined) continue;
      // A different field's value, even multiplied by one, is not a derivation.
      const copied = q.uses.some(ref => {
        const input = inputs.get(ref);
        return input && (input.unit ?? "") === (q.unit ?? "") && equalValue(input.value, q.value!);
      });
      if (!copied && formula(q.expression, ref => known.has(ref) ? ref : undefined)) {
        known.add(q.name);
        valid.add(q);
      }
    }
  }
  const readbacks = checkedReadbacks(raw, request);
  if (!valid.size && !readbacks.length) return undefined;
  return { inputs: [...inputs.values()], quantities: [...valid], readbacks, requestedQuantities: solve.quantities.length };
}

/** Read an equation from a complete source statement. Only named operands,
 * arithmetic operators and parentheses are executable. A serial duration
 * statement is an alternative spelling of addition for two named activities. */
function governingTree(quote: string, quantity: string, unit: string | undefined, names: Map<string, string>): string | undefined {
  const source = assertion(quote).toLowerCase();
  const equation = /^(.+?) (?:equals|=) (.+)$/u.exec(source);
  if (equation && identity(equation[1]) === identity(quantity)) {
    let body = equation[2].replace(/\b(?:divided by|multiplied by|times|plus|minus)\b/gu, word =>
      word === "divided by" ? "/" : word === "minus" ? "-" : word === "plus" ? "+" : "*");
    // Each space-separated operand is one complete named field; unknown prose
    // or an extra qualifier cannot be removed to manufacture a formula.
    body = body.replace(/[a-z_][a-z0-9_]*(?:\s+[a-z_][a-z0-9_]*)*/gu, words => names.get(identity(words)) ?? "?");
    return formula(body, name => names.has(identity(name)) ? name : undefined);
  }
  const pair = /^for (.+?), (.+?) and (.+?) run (in sequence|in parallel); the duration ends when both finish$/u.exec(source);
  if (!pair || identity(pair[1]) !== identity(quantity)) return undefined;
  const dims = Object.entries(parseUnit(unit, "bytes", true)?.dims ?? {}).filter(([, value]) => value);
  if (dims.length !== 1 || dims[0][0] !== "time" || dims[0][1] !== 1) return undefined;
  const left = names.get(identity(pair[2])), right = names.get(identity(pair[3]));
  if (!left || !right || left === right) return undefined;
  return pair[4] === "in sequence" ? `(${left}+${right})` : `max(${left},${right})`;
}

/** Verify each method independently of its inputs and numerical result. The
 * source must establish the operator and the roles in this specific result.
 * Missing methods anywhere in a chain prevent that chain from certifying edits. */
function checkedMethods(solve: IndependentSolve, request: string, records: unknown, original: string, revised: string, retrieved: string[]): Map<string, string> {
  const valid = new Map<string, string>();
  if (!Array.isArray(records)) return valid;
  const before = new Set(statements(original)), after = new Set(statements(revised));
  const observed = new Set(retrieved.flatMap(statements));
  const source = new Set(statements(request));
  // A page can corroborate an unchanged draft assertion. All available page
  // assertions are still evidence when checking that relationship for disagreement.
  for (const claim of observed) if (before.has(claim) && after.has(claim)) source.add(claim);
  const evidence = new Set([...source, ...observed]);
  const names = new Map([...solve.inputs, ...solve.quantities].map(item => [identity(item.name), item.name]));
  const proven = new Set(solve.inputs.map(input => input.name));
  for (let size = -1; size !== proven.size;) {
    size = proven.size;
    for (const q of solve.quantities) {
      if (proven.has(q.name)) continue;
      const rows = records.filter(row => row && row.name === q.name);
      if (rows.length !== 1 || typeof rows[0].statement !== "string" || !source.has(rows[0].statement)) continue;
      const expected = formula(q.expression, name => proven.has(name) ? name : undefined);
      if (!expected || governingTree(rows[0].statement, q.name, q.unit, names) !== expected) continue;
      if ([...evidence].some(claim => {
        const relation = governingTree(claim, q.name, q.unit, names);
        if (relation !== undefined) return relation !== expected;
        if (!observed.has(claim)) return false;
        const words = identity(claim).match(/[a-z0-9]+/gu)?.join(" ") ?? "";
        return (" " + words + " ").includes(" " + identity(q.name) + " ");
      })) continue;
      proven.add(q.name);
      valid.set(identity(q.name), rows[0].statement);
    }
  }
  return valid;
}

export function verifiedClaims(solve: IndependentSolve, request: string, draft: string, raw: string, check: AnswerCheck, retrieved: string[]): Set<string> {
  const parsed = parsedObject(raw), figures = parsed?.figures;
  const methods = checkedMethods(solve, request, parsed?.methods, draft, draft, retrieved);
  return Array.isArray(figures) ? new Set([...namedReceipts(solve, request, draft, figures, check)].filter(claim => methods.has(readback(claim)?.key ?? ""))) : new Set();
}

type Receipt = FigureResult & { operands: string[] };

/** Each leaf in a candidate formula names either an identified input of the
 * independent solve, or another checked result. Magnitudes are never identities. */
function namedReceipts(solve: IndependentSolve, request: string, revised: string, raw: unknown[], fresh: AnswerCheck): Set<string> {
  const inputs = groundedInputs(solve, request);
  const quantities = new Map(solve.quantities.flatMap(q => q.value !== undefined && !q.countsDisagree && q.alternative === undefined ? [[q.name, q] as const] : []));
  const receipts = fresh.figures.flatMap((f, index) => {
    const field = readback(f.claim), value = field && scalar(field);
    const operands = (raw[index] as { operands?: unknown } | null)?.operands;
    return field && value && value.value === f.stated && value.unit === (f.unit ?? "") && statements(revised).includes(f.claim)
      && Array.isArray(operands) && operands.length && operands.every(n => typeof n === "string")
      ? [{ ...f, operands } as Receipt] : [];
  });
  const result = new Set<string>();
  for (const q of quantities.values()) {
    const memo = new Map<string, string>();
    const expand = (name: string, path = new Set<string>()): string | undefined => {
      if (inputs.has(name)) return name;
      if (path.has(name)) return undefined;
      const cached = memo.get(name);
      if (cached) return cached;
      const expression = quantities.get(name)?.expression;
      const tree = expression && formula(expression, operand => expand(operand, new Set([...path, name])));
      if (tree && tree.length <= 2048) { memo.set(name, tree); return tree; }
      return undefined;
    };
    const expected = expand(q.name);
    if (!expected) continue;
    // A later quantity may precede the receipt it uses. Verify the graph by
    // recursion, refusing every cycle and any readback for a different field.
    const verified = new Map<string, boolean>();
    const verify = (name: string, path: Set<string>): boolean => {
      if (path.has(name)) return false;
      if (verified.has(name)) return verified.get(name)!;
      const quantity = quantities.get(name);
      if (!quantity) return false;
      const wanted = expand(name);
      if (!wanted) return false;
      const reachable = new Set<string>();
      const visit = (ref: string) => {
        if (reachable.has(ref)) return;
        reachable.add(ref);
        quantities.get(ref)?.expression.match(/[a-z_][a-z_0-9]*/giu)?.forEach(visit);
      };
      visit(name);
      const matches = receipts.filter(r => readback(r.claim)?.key === identity(name));
      if (!matches.length) return false;
      const valid = matches.every(r => {
        if (r.error || !r.matches || r.normalised || r.suspect || (quantity.unit ?? "") !== (r.unit ?? "") || !equalValue(quantity.value!, r.stated)) return false;
        let index = 0, ok = true;
        const symbolic = r.expression.replace(/(?:\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)(?:e[-+]?\d+)?(?:\s*\[([^\]]+)\])?/giu, (literal, unit: string | undefined) => {
          const ref = r.operands[index++], input = inputs.get(ref), other = quantities.get(ref);
          const value = Number(literal.split("[")[0].trim().replace(/,/gu, ""));
          if (!reachable.has(ref) || ref === name || !(input || other) || (unit ?? "") !== (input?.unit ?? other?.unit ?? "")
            || !equalValue(value, input?.value ?? other?.value ?? NaN) || (!input && !verify(ref, new Set([...path, name])))) ok = false;
          return ref ?? "?";
        });
        return ok && index === r.operands.length && formula(symbolic, ref => expand(ref)) === wanted;
      });
      verified.set(name, valid);
      if (valid) matches.forEach(r => result.add(r.claim));
      return valid;
    };
    verify(q.name, new Set());
  }
  return result;
}
const equalValue = (a: number, b: number): boolean => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));

export type DesignSolve = IndependentSolve & { readbacks?: string[]; requestedQuantities?: number };
export function checkedReadbacks(raw: string, text: string): string[] {
  const claims = parsedObject(raw)?.readbacks;
  if (!Array.isArray(claims)) return [];
  const actual = new Set(statements(text).filter(s => !!readback(s)));
  return claims.filter((claim): claim is string => typeof claim === "string" && actual.has(claim));
}

export function scopedFields(original: string, revised: string, edits: AnswerEdit[]): boolean {
  if (!edits.length || !editedFields(original, revised, edits).every(Boolean)) return false;
  if (!original.trim().startsWith("{")) return true;
  const before = parsedObject(original), after = parsedObject(revised);
  return !!before && !!after && Object.keys(before).length === Object.keys(after).length
    && Object.keys(before).every(key => Object.prototype.hasOwnProperty.call(after, key) && typeof before[key] === typeof after[key]);
}

function editedFields(original: string, revised: string, edits: AnswerEdit[]) {
  return edits.map(edit => {
    const old = surrounding(original, edit.find), next = surrounding(revised, edit.replace);
    const from = old && readback(old), to = next && readback(next);
    return from && to && from.key === to.key && old!.replace(edit.find, edit.replace) === next ? { from, to } : undefined;
  });
}

export interface DraftDependency { result: string; operands: string[] }

export function draftDependencies(raw: string, draft: string): DraftDependency[] {
  const rows = parsedObject(raw)?.figures;
  if (!Array.isArray(rows)) return [];
  const body = new Set(statements(draft));
  return rows.flatMap(row => {
    if (!row || typeof row.claim !== "string" || !body.has(row.claim) || !Array.isArray(row.operands)
      || !row.operands.length || !row.operands.every((v: unknown) => typeof v === "string" && /^[a-z_][a-z0-9_]*$/iu.test(v))) return [];
    const field = readback(row.claim);
    return field ? [{ result: field.key, operands: row.operands.map(identity) }] : [];
  });
}

/** Follow names in the independent formulas, not coincidentally equal operands.
 * Include each affected result still stated in the candidate under its own label. */
export function possibleDependents(original: string, revised: string, edits: AnswerEdit[], solve?: IndependentSolve, draftLinks: DraftDependency[] = []): string[] {
  const changed = new Set(editedFields(original, revised, edits).flatMap(pair => pair ? [pair.from.key] : []));
  const downstream = new Set<string>();
  const links = [...draftLinks, ...(solve?.quantities ?? []).map(q => ({ result: identity(q.name),
    operands: (q.expression.match(/[a-z_][a-z0-9_]*/giu) ?? []).map(identity) }))];
  for (let size = -1; size !== changed.size;) {
    size = changed.size;
    for (const link of links) {
      if (!link.operands.some(ref => changed.has(ref))) continue;
      downstream.add(link.result);
      changed.add(link.result);
    }
  }
  return statements(revised).filter(s => downstream.has(readback(s)?.key ?? ""));
}

interface Occurrence { edit: number; position: number; offset: number; token: string; quantity: string; passage: string }

const labelWords = (label: string): string[] => identity(label).split(" ").filter(word => word && !/^(?:the|an?)$/u.test(word)).map(word => word.replace(/s$/u, ""));
// Referents and relative qualifiers cannot identify an independent entity.
// The controlled prose form requires a definite, explicit subject and object.
const referential = /\b(?:i|me|my|we|us|our|you|your|he|him|his|she|her|it|its|they|their|them|this|that|these|those|one|ones|other|same|former|latter|previous|next|original|current|old|new|above|below|each|either|neither|both)\b/iu;

function distinctOwner(subject: string, quantity: string, object = ""): boolean {
  if (referential.test(subject) || referential.test(object)) return false;
  const owner = labelWords(subject), affected = labelWords(quantity);
  // Shared quantity heads ("archive interval", "upload interval") are
  // comparable only if both still name distinct owners after removing the head.
  if (owner.at(-1) === affected.at(-1)) { owner.pop(); affected.pop(); }
  const participants = [...owner, ...labelWords(object)];
  return owner.length > 0 && affected.length > 0 && !participants.some(word => affected.includes(word));
}

// A quantity can be written as a measure or as a hyphenated modifier.
// Read its unit without normalizing the passage or moving the token offset.
const unitTerm = /[\p{L}%]+(?:\^?[23])?/u.source;
const rateSuffix = String.raw`(?:(?:\s*\/\s*|\s+per\s+)${unitTerm})*`;
const followingUnit = new RegExp(String.raw`^(?:\p{Dash}|\s*)(${unitTerm}${rateSuffix})`, "iu");
const declaredUnits = new RegExp(String.raw`(${unitTerm}(?:\s+or\s+${unitTerm})*)(${rateSuffix})`, "giu");

function sameRemovedScalar(passage: string, match: RegExpMatchArray, old: { value: number; unit: string }): boolean {
  const value = Number(match[0].replace(/,/gu, ""));
  const prefix = passage.slice(0, match.index!), suffix = passage.slice(match.index! + match[0].length);
  const dash = /^\s*\p{Dash}\s*/u.exec(suffix);
  if (dash && value === old.value) return true;
  const from = parseUnit(old.unit, "bytes", true);
  if (!old.unit || !from) return value === old.value;
  const equivalent = (found: NonNullable<typeof from>): boolean => {
    const dimensions = new Set([...Object.keys(from.dims), ...Object.keys(found.dims)]);
    return [...dimensions].every(key => (from.dims[key] ?? 0) === (found.dims[key] ?? 0))
      && equalValue(old.value * from.factor, value * found.factor);
  };

  const unit = followingUnit.exec(dash ? suffix.slice(dash[0].length) : suffix)?.[1];
  const found = unit && parseUnit(unit, "bytes", true);
  if (found && (Object.keys(found.dims).some(name => !name.startsWith("#")) || /[ /]/u.test(unit))) {
    if (equivalent(found)) return true;
    // Ordinary attached units and adjectival compounds such as "a 15-second
    // interval" bind this number locally. A sentence dash can start new prose.
    const modifier = dash && !/\s/u.test(dash[0]) && /\b(?:a|an|the|each|every)\s+$/iu.test(prefix)
      && /^\s+[\p{L}-]+(?=\s*(?:[.,;!?]|$))/u.test(suffix.slice(dash[0].length + unit.length));
    if (!dash || modifier) return false;
  }
  if (value === old.value) return true;

  // A bare number can inherit a preceding unit. Consider each possible unit
  // in the statement, including alternatives with a shared denominator.
  // This only identifies a candidate; it does not establish who owns it.
  for (const declaration of prefix.matchAll(declaredUnits)) {
    for (const numerator of declaration[1].split(/\s+or\s+/iu)) {
      const candidate = parseUnit(numerator + declaration[2], "bytes", true);
      if (candidate && equivalent(candidate)) return true;
    }
  }
  return false;
}

/** A complete scalar member names its owner directly. In prose keep the exact
 * token offset: a sentence may assert the same value about two different things. */
export function designOccurrences(original: string, revised: string, edits: AnswerEdit[]): Occurrence[] {
  const rows = statements(revised);
  return editedFields(original, revised, edits).flatMap((fields, edit) => {
    if (!fields) return [];
    const old = scalar(fields.from);
    if (!old) return [];
    return rows.flatMap((passage, position) => {
      const field = readback(passage);
      if (field && scalar(field) && distinctOwner(field.key, fields.to.key)) return [];
      return [...passage.matchAll(numericToken)].flatMap(match =>
        sameRemovedScalar(passage, match, old)
          ? [{ edit, position, offset: match.index!, token: match[0], quantity: fields.to.key, passage }] : []);
    });
  });
}

/** Read ownership from the candidate itself. Only a complete duration or spacing
 * assertion can bind an unlabelled value. Anaphora, subordinate clauses and
 * additional values within the same predicate have no executable readback. */
function occurrenceOwner(item: Occurrence): string | undefined {
  let start = 0, end = item.passage.length;
  for (const delimiter of item.passage.matchAll(/;\s*(?:and\s+)?|,?\s+and\s+(?=the\b)/giu)) {
    if (delimiter.index! > item.offset) { end = delimiter.index!; break; }
    start = delimiter.index! + delimiter[0].length;
  }
  const before = item.passage.slice(start, item.offset), after = item.passage.slice(item.offset + item.token.length, end);
  const valueUnit = followingUnit.exec(after);
  if (!valueUnit) return undefined;
  const clause = assertion((before + "@" + after.slice(valueUnit[0].length)).trim());
  const matches = /^(the [\p{L}-]+(?: [\p{L}-]+){0,3}) keeps ([\p{L}-]+) (?:for @|@ apart|on (?:a|an) @ interval)$/iu.exec(clause);
  if (!matches || !distinctOwner(matches[1], item.quantity, matches[2])) return undefined;
  const unit = parseUnit(valueUnit[1], "bytes", true);
  return unit?.dims.time === 1 && Object.keys(unit.dims).length === 1 ? matches[1] : undefined;
}

function closedOccurrences(raw: unknown, expected: Occurrence[]): boolean {
  if (raw === undefined) return expected.length === 0;
  if (!Array.isArray(raw) || raw.length !== expected.length) return false;
  return expected.every(item => {
    const matches = raw.filter(row => row && row.edit === item.edit && row.position === item.position && row.offset === item.offset);
    if (matches.length !== 1) return false;
    const row = matches[0], owner = occurrenceOwner(item);
    return owner !== undefined && row.subject === owner && row.token === item.token
      && row.passage === item.passage && row.quantity === item.quantity && row.relation === "different";
  });
}

export function singleRevisionDefect(raw: string, fresh: AnswerCheck, request: string, original: string, revised: string,
  edits: AnswerEdit[], required: string[], solve?: DesignSolve, previous?: AnswerCheck, retrieved: string[] = []): string | undefined {
  const data = parsedObject(raw);
  if (original.trim().startsWith("{") && !scopedFields(original, revised, edits)) return "invalid_structured_edit";
  if (!data || !Array.isArray(data.figures) || !Array.isArray(data.conflicts) || !Array.isArray(data.editChecks)
    || data.editChecks.length !== edits.length) return "incomplete_edit_check";
  // Malformed or unanchored conflicts cannot be parsed away to clear a candidate.
  if (data.conflicts.length || fresh.conflicts.length) return "unresolved_conflict";
  const proven = solve ? namedReceipts(solve, request, revised, data.figures, fresh) : new Set<string>();
  const methods = solve ? checkedMethods(solve, request, data.methods, original, revised, retrieved) : new Map<string, string>();
  const checked = fresh.figures.filter(f => f.matches && !f.error);
  if (checked.length !== fresh.figures.length || data.figures.length !== checked.length) return "unsupported_figure";
  if (required.some(claim => !proven.has(claim) || !methods.has(readback(claim)?.key ?? ""))) return "unchecked_dependency";
  if (!closedOccurrences(data.occurrenceChecks, designOccurrences(original, revised, edits))) return "unresolved_occurrence";

  for (const [index, edit] of edits.entries()) {
    const row = data.editChecks.find(entry => entry && entry.edit === index);
    if (!row || row.supported !== true || row.passage !== edit.replace || !row.passage.trim() || !revised.includes(row.passage)
      || typeof row.basis !== "string" || row.basis.trim().length < 4 || typeof row.reason !== "string" || !row.reason.trim()
      || !Array.isArray(row.dependents)) return "incomplete_edit_check";
    const fromRequest = request.includes(row.basis);
    if (!fromRequest && (!original.includes(row.basis) || !revised.includes(row.basis)
      || edits.some(change => change.find.includes(row.basis) || change.replace.includes(row.basis)))) return "unanchored_basis";
    const pair = editedFields(original, revised, [edit])[0];
    if (!pair) return "unsupported_changed_claim";
    if (statements(request).map(readback).some(source => source?.key === pair.to.key && source.value !== pair.to.value)) return "request_disagrees";
    if (statements(revised).some(s => {
      const other = readback(s);
      return other?.key === pair.to.key && other.value !== pair.to.value;
    })) return "unresolved_occurrence";
    if (previous?.conflicts.some(c => [c.first, c.second].every(side => revised.includes(side)) &&
      [c.first, c.second].some(side => identity(side).includes(pair.to.key)))) return "unresolved_conflict";
    const given = !!solve?.readbacks?.includes(row.basis) && stipulated(original, revised, edit, request, row.basis);
    if (!given && (!scalar(pair.from) || !scalar(pair.to))) return "unsupported_changed_claim";
    for (const claim of row.dependents) {
      if (typeof claim !== "string" || claim.trim().length < 4 || !revised.includes(claim)) return "unchecked_dependency";
      if (numberValues(claim).length && !proven.has(claim)
        && !edits.some(other => other.replace === claim)) return "unchecked_dependency";
    }
    if (!given && !proven.has(pair.to.text)) return "unchecked_changed_value";
    if (!given && methods.get(pair.to.key) !== row.basis) return "unsupported_governing_relationship";
  }
  return undefined;
}
