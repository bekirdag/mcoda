import { numberValues, squash, type AnswerCheck, type FigureResult, type TargetResult } from "./FigureCheck.js";
import type { AnswerEdit } from "./AnswerEdits.js";

/** Guards around a consistency audit, decided from calculator results rather
 * than from the audit's own judgement. In cycle 7 the audit doubled figures
 * the calculator had just confirmed (243 cartridges a year became 486) and
 * "corrected" a right figure into a tenfold error, and nothing checked its
 * output. */

const same = (a: number, b: number): boolean => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
const contains = (values: number[], value: number): boolean => values.some(other => same(other, value));
/** Kept, allowing for the rounding of a restated value (233.28 written as 233.3). */
const keeps = (values: number[], value: number): boolean => values.some(other => Math.abs(other - value) <= 0.01 * Math.abs(value));
/** Small whole numbers occur everywhere; protecting them would refuse ordinary edits. */
const distinctive = (value: number): boolean => !(Number.isInteger(value) && Math.abs(value) < 10);

/** Figures in a mismatch the audit should resolve: not those whose expression
 * uses numbers the draft and request never state. A difference of exactly a
 * unit factor stays flagged, marked as a possible slip: it may be the
 * expression's slip or a real unit error in the draft, and the audit judges which. */
export const flaggedFigures = (check: AnswerCheck | undefined): FigureResult[] =>
  (check?.figures ?? []).filter(figure => !figure.error && !figure.matches && figure.suspect !== "inputs_not_in_text");

const inputsOf = (figure: FigureResult): number[] => numberValues(figure.expression.replace(/\[[^\]]*\]/gu, " "));

/** Values the calculator confirmed and the text states, which an edit may not
 * change. A confirmed figure that uses a flagged figure as an input is not
 * protected: correcting the input must be able to carry through. */
export const protectedFigures = (check: AnswerCheck | undefined, text: string): FigureResult[] => {
  const flagged = flaggedFigures(check).map(figure => figure.stated), stated = numberValues(text);
  // A figure that matched only once a slip of its expression was undone is not
  // confirmed strongly enough to refuse edits to it.
  return (check?.figures ?? []).filter(figure => figure.matches && !figure.error && !figure.normalised && figure.computed !== undefined && distinctive(figure.stated)
    && contains(stated, figure.stated) && !inputsOf(figure).some(input => contains(flagged, input)));
};

/** The protected figures that stay protected under a set of edits. When an
 * edit changes an input of a protected figure (3 shifts become 4), that figure
 * must be free to change with it, and so must every figure built on it, or the
 * answer is left saying 4 x 81 = 243. The new values are then judged by the
 * re-check, not by the protection. */
export const stillProtected = (guarded: FigureResult[], edits: AnswerEdit[]): FigureResult[] => {
  const removed = edits.flatMap(edit => { const after = numberValues(edit.replace); return numberValues(edit.find).filter(value => !keeps(after, value)); });
  const freed = new Set<FigureResult>();
  // Inputs changed directly (not themselves protected results), then whatever depends on a freed result.
  let changed = removed.filter(value => !guarded.some(figure => same(figure.stated, value)));
  while (changed.length) {
    const next = guarded.filter(figure => !freed.has(figure) && inputsOf(figure).some(input => contains(changed, input)));
    for (const figure of next) freed.add(figure);
    changed = next.map(figure => figure.stated).filter(value => contains(removed, value));
  }
  return guarded.filter(figure => !freed.has(figure));
};

/** Whether two passages of one text share a stretch of it: one contains the
 * other, or the end of one is the start of the other. */
const overlaps = (a: string, b: string): boolean => {
  if (!a || !b) return false;
  if (a.includes(b) || b.includes(a)) return true;
  for (const [first, second] of [[a, b], [b, a]]) for (let length = Math.min(first.length, second.length) - 1; length >= 8; length--) if (first.endsWith(second.slice(0, length))) return true;
  return false;
};

/** Why an edit must be refused: it removes a protected value from the passage
 * it replaces. With `scope`, a figure is protected only in its own passage: the
 * edit must touch the claim that states it. The same number elsewhere is
 * another quantity (in cycle 9 a confirmed "12.5x shortfall" refused the
 * correction of a staffing row that also read 12.5). A claim that cannot be
 * found in the text is protected by value, as without `scope`. */
export const editChangesProtected = (edit: AnswerEdit, guarded: FigureResult[], scope?: { text: string }): string | undefined => {
  const before = numberValues(edit.find), after = numberValues(edit.replace);
  const body = scope ? squash(scope.text) : "", find = scope ? squash(edit.find) : "";
  const own = (figure: FigureResult): boolean => { if (!scope) return true; const claim = squash(figure.claim); return !claim || !body.includes(claim) || overlaps(find, claim); };
  const hit = guarded.find(figure => contains(before, figure.stated) && !keeps(after, figure.stated) && own(figure));
  return hit ? `confirmed_figure:${hit.stated}` : undefined;
};

/** Protected values that a full rewrite dropped. */
export const droppedProtected = (guarded: FigureResult[], revised: string): number[] => {
  const after = numberValues(revised);
  return guarded.filter(figure => !keeps(after, figure.stated)).map(figure => figure.stated);
};

/** A re-check difference that more likely comes from the second extraction
 * than from the revised text: a unit-factor slip, an input the texts never
 * state, or a gap no larger than a decimal/binary prefix (1000 vs 1024, 2.4%).
 * In cycle 8 such differences undid three correct fixes (1.8 TB against a
 * 1024-based 1.743; 49.9 GB against 0.04987). */
const extractionNoise = (figure: FigureResult): boolean => {
  if (figure.suspect) return true;
  if (figure.computed === undefined) return true;
  const scale = Math.max(Math.abs(figure.stated), Math.abs(figure.computed));
  return scale > 0 && Math.abs(figure.stated - figure.computed) <= 0.025 * scale;
};
/** The same target's achieved value read in a neighbouring unit (0.55 s
 * before, 550 after: the expression mixed ms and s), not a changed design. */
const UNIT_FACTORS = [1000, 1e6, 1e9, 1024, 1024 ** 2, 8, 60, 3600, 86400, 24, 100];
const unitShift = (before: number | undefined, after: number | undefined): boolean => {
  if (!before || !after || Math.sign(before) !== Math.sign(after)) return false;
  const ratio = Math.max(Math.abs(after / before), Math.abs(before / after));
  return ratio <= 1.025 || UNIT_FACTORS.some(factor => Math.abs(ratio / factor - 1) <= 0.02);
};
const added = (edit: AnswerEdit): number[] => { const before = numberValues(edit.find); return numberValues(edit.replace).filter(value => !contains(before, value)); };
const removed = (edit: AnswerEdit): number[] => { const after = numberValues(edit.replace); return numberValues(edit.find).filter(value => !contains(after, value)); };

export interface IntroducedFailures { values: number[]; inputs: number[]; targets: string[]; revert: AnswerEdit[]; }

/** Verified regressions in the re-check of a revised text, and the edits that
 * caused them. The re-check is a second model extraction with its own error
 * rate, so a flagged figure is not by itself a regression. One counts only when
 * it is beyond extraction noise and an edit touched it:
 * - an edit wrote the flagged value, and the value it replaced was closer to the
 *   calculator (the edit moved the figure away from it), or replaced nothing;
 * - the previous check confirmed the figure, and an edit changed one of the
 *   inputs it was confirmed with while leaving the figure (3 crews became 4,
 *   243 pallets stayed);
 * - a target the previous check found met is now missed, not merely in a
 *   neighbouring unit, and an edit wrote the text that gives its value.
 * Edits are matched on the figure's own value or on the input they replaced,
 * never on an input number that merely recurs. `edits` are the applied edits;
 * a full rewrite is passed as one edit of the whole text. */
export const introducedFailures = (after: AnswerCheck, previousText: string, previous: AnswerCheck | undefined, edits: AnswerEdit[] = []): IntroducedFailures => {
  const earlier = numberValues(previousText);
  const confirmedBefore = (previous?.figures ?? []).filter(figure => figure.matches && !figure.error && figure.computed !== undefined);
  const flaggedBefore = flaggedFigures(previous).map(figure => figure.stated);
  const values: number[] = [], inputs: number[] = [], revert = new Set<AnswerEdit>();
  for (const figure of flaggedFigures(after).filter(figure => !extractionNoise(figure))) {
    const computed = figure.computed!;
    const before = confirmedBefore.find(other => same(other.stated, figure.stated));
    if (before) {
      const oldInputs = inputsOf(before), changed = inputsOf(figure).filter(input => !contains(oldInputs, input));
      // Correcting an input the previous check flagged is a fix whose dependents
      // are now open questions, not a regression to undo.
      const culprits = edits.filter(edit => changed.some(input => contains(added(edit), input))
        && removed(edit).some(value => contains(oldInputs, value) && !contains(flaggedBefore, value)));
      if (!culprits.length) continue;
      values.push(figure.stated); inputs.push(...changed); culprits.forEach(edit => revert.add(edit));
      continue;
    }
    if (contains(earlier, figure.stated)) continue;
    const culprits = edits.filter(edit => {
      if (!contains(added(edit), figure.stated)) return false;
      const replaced = removed(edit);
      if (!replaced.length) return true;
      // The value this one replaced: the nearest in magnitude among those the edit removed.
      const old = replaced.reduce((best, value) => Math.abs(Math.log(Math.abs(value) + 1e-12) - Math.log(Math.abs(figure.stated) + 1e-12))
        < Math.abs(Math.log(Math.abs(best) + 1e-12) - Math.log(Math.abs(figure.stated) + 1e-12)) ? value : best);
      const reference = (previous?.figures ?? []).find(other => same(other.stated, old) && other.computed !== undefined && !other.error)?.computed ?? computed;
      return Math.abs(figure.stated - computed) > Math.abs(old - reference);
    });
    if (!culprits.length) continue;
    values.push(figure.stated); culprits.forEach(edit => revert.add(edit));
  }
  const key = (target: TargetResult): string => target.requirement.trim().toLowerCase();
  const metBefore = new Map((previous?.targets ?? []).filter(target => target.met && !target.error).map(target => [key(target), target.achieved] as const));
  const targets: string[] = [];
  for (const target of after.targets.filter(target => !target.met && !target.error && metBefore.has(key(target)) && !unitShift(metBefore.get(key(target)), target.achieved))) {
    const claim = target.achievedClaim;
    if (!claim || previousText.includes(claim)) continue;
    const culprits = edits.filter(edit => edit.replace.includes(claim) && !edit.find.includes(claim));
    if (!culprits.length) continue;
    targets.push(target.requirement); culprits.forEach(edit => revert.add(edit));
  }
  return { values, inputs, targets, revert: edits.filter(edit => revert.has(edit)) };
};

/** The edits to undo for introduced failures (decided by introducedFailures). */
export const editsToRevert = (edits: AnswerEdit[], failures: IntroducedFailures): AnswerEdit[] => edits.filter(edit => failures.revert.includes(edit));

/** The check that stands after edits were undone: the figures and targets the
 * undone edits introduced are gone with them, the rest is still open and can
 * be handed to a further audit round. */
export const withoutReverted = (check: AnswerCheck, failures: IntroducedFailures): AnswerCheck => ({
  ...check,
  figures: check.figures.filter(figure => !contains(failures.values, figure.stated)),
  targets: check.targets.filter(target => !failures.targets.includes(target.requirement)),
});

/** Edits that left the answer contradicting itself: the re-check lists a pair
 * of statements that cannot both be true, and one of them is text an edit
 * wrote (it was not in the answer before). The usual case is a figure
 * corrected in one place while its old value stays in another. `unattributed`
 * is set when such a statement cannot be tied to one edit. Used when no further
 * audit round will resolve the pair. */
export const conflictingEdits = (after: AnswerCheck, previousText: string, edits: AnswerEdit[]): { revert: AnswerEdit[]; unattributed: boolean } => {
  const before = squash(previousText), revert = new Set<AnswerEdit>();
  let unattributed = false;
  for (const conflict of after.conflicts) for (const side of [conflict.first, conflict.second].map(squash)) {
    if (!side || before.includes(side)) continue;
    const culprits = edits.filter(edit => overlaps(squash(edit.replace), side));
    if (culprits.length) culprits.forEach(edit => revert.add(edit)); else unattributed = true;
  }
  return { revert: edits.filter(edit => revert.has(edit)), unattributed };
};

/** Edits that wrote a number the re-check does not support: the re-check
 * reads a figure in text an edit wrote, the edit put one of that claim's
 * numbers there, and the calculator either disagrees with it beyond
 * extraction noise or could not evaluate it at all. Matched by passage, so a
 * number written with a magnitude word is found (in cycle 9 an edit's
 * "27.0 M readings" was flagged at 27,000,000 and matched no edit by value).
 * Unlike introducedFailures this does not ask whether the old value was worse:
 * it is for a single audit round, where nothing later can settle the figure. */
export const unsupportedEdits = (after: AnswerCheck, previousText: string, edits: AnswerEdit[]): AnswerEdit[] => {
  const before = squash(previousText), revert = new Set<AnswerEdit>();
  for (const figure of after.figures) {
    if (!figure.error && (figure.matches || extractionNoise(figure))) continue;
    const claim = squash(figure.claim);
    if (!claim || before.includes(claim)) continue;
    const stated = numberValues(figure.claim);
    for (const edit of edits) if (overlaps(squash(edit.replace), claim) && added(edit).some(value => contains(stated, value))) revert.add(edit);
  }
  return edits.filter(edit => revert.has(edit));
};

/** A focused re-check (only the edited passages and their dependents were
 * extracted again) completed with the earlier results that still stand: a
 * figure from the previous check is kept when the new extraction did not list
 * its value again, its passage is still in the text (or was never quoted
 * exactly and its value is still stated), and neither its value nor any of its
 * inputs is a number an edit removed. Targets and conflicts are always
 * re-extracted for the whole text. */
export const carryForward = (fresh: AnswerCheck, previous: AnswerCheck | undefined, previousText: string, text: string, edits: AnswerEdit[]): AnswerCheck => {
  if (!previous) return fresh;
  const body = squash(text), before = squash(previousText), stated = numberValues(text), gone = edits.flatMap(removed);
  const kept = previous.figures.filter(figure => !fresh.figures.some(other => same(other.stated, figure.stated))
    && (body.includes(squash(figure.claim)) || (!before.includes(squash(figure.claim)) && contains(stated, figure.stated)))
    && !contains(gone, figure.stated) && !inputsOf(figure).some(input => contains(gone, input)));
  return { ...fresh, figures: [...fresh.figures, ...kept] };
};

/** Open problems a check hands to the audit: flagged figures, missed targets, conflicts. */
export const openIssues = (check: AnswerCheck | undefined): number =>
  flaggedFigures(check).length + (check?.targets ?? []).filter(target => !target.met && !target.error).length + (check?.conflicts.length ?? 0);
