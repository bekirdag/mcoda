import test from "node:test";
import assert from "node:assert/strict";
import { activeWorkContext, assertWholeGoalOrder, createWorkState, replaceWorkPlan, updateWorkPlan, claimWorkTask, assertWorkAttempt, recordIntegratedWorkEvidence, recordWorkEvidence, verifyWorkTask, completeWorkGoal, amendWorkGoal, recordDecision, refreshStaleEvidence, releaseWorkTask, reopenVerifiedTask } from "../WorkState.js";
import type { EvidenceReceipt, WorkState } from "../WorkTypes.js";
import { rescopeWorkTask } from "../WorkState.js";

const task = (id: string, dependsOn: string[] = []) => ({ id, title: id, requirementIds: ["R1"], dependsOn, allowedPaths: ["src"] });
const evidence = (state: WorkState, attempt: string) => recordWorkEvidence(state, "T1", attempt, { id: "E1", taskId: "T1", criterionIds: ["R1"], kind: "tool", ok: true, summary: "Regression check passed", invocationId: "I1", inputHashes: { "src/a.ts": "old" }, at: new Date().toISOString() });

for (const phased of [false, true]) {
  test(`whole-goal verification cannot be assigned before dependent work (phased=${phased})`, () => {
    const state = createWorkState("Deliver an exporter with a verified round trip.");
    state.requirements.push({ id: "export", description: "Write the export file.", required: true },
      { id: "roundtrip", description: "Prove the file can be restored.", required: true });
    const phases = phased ? [
      { id: "build", title: "Build", dependsOn: [], exitRequirementIds: ["export"] },
      { id: "check", title: "Check", dependsOn: ["build"], exitRequirementIds: ["roundtrip"] },
    ] : [];
    const build = { ...task("implement"), phaseId: phased ? "build" : undefined, requirementIds: ["R1", "export", "roundtrip"] };
    const check = { ...task("restore", phased ? [] : ["implement"]), phaseId: phased ? "check" : undefined, requirementIds: ["roundtrip"] };
    replaceWorkPlan(state, [build, check], phases);
    const persisted = structuredClone(state);
    assert.throws(() => assertWholeGoalOrder(persisted), /whole-goal.*final/i);
    assert.deepEqual(state, persisted);
    replaceWorkPlan(state, [build, { ...check, requirementIds: ["roundtrip", "R1"] }], phases);
    assert.throws(() => assertWholeGoalOrder(state), /whole-goal.*final/i);
    replaceWorkPlan(state, [{ ...build, requirementIds: ["export"] }, { ...check, requirementIds: ["roundtrip", "R1"] }], phases);
    assert.doesNotThrow(() => assertWholeGoalOrder(state));
    assert.deepEqual(state.tasks.map(t => t.status), ["ready", "planned"]);
  });
}

test("deferred whole-goal evidence requires independent integration before completion", () => {
  const state = createWorkState("Deliver an exporter with round-trip verification.");
  state.requirements.push({ id: "encode", description: "Export records", required: true },
    { id: "restore", description: "Restore records", required: true });
  replaceWorkPlan(state, [{ ...task("encode"), requirementIds: ["R1", "encode"] },
    { ...task("restore", ["encode"]), requirementIds: ["restore"] }]);
  assertWholeGoalOrder(state);
  const proof = (id: string): EvidenceReceipt => ({ id: `proof-${id}`, kind: "review", ok: true, taskId: id,
    at: new Date().toISOString(), summary: id, criterionIds: state.tasks.find(task => task.id === id)!.requirementIds,
    inputHashes: {} });
  const first = claimWorkTask(state, "encode").attemptId!;
  recordWorkEvidence(state, "encode", first, { ...proof("encode"), deferredGoalCriterion: "R1" });
  verifyWorkTask(state, "encode", first, {});
  const last = claimWorkTask(state, "restore").attemptId!;
  const scopedOnly = structuredClone(state);
  recordWorkEvidence(scopedOnly, "restore", last, proof("restore"));
  verifyWorkTask(scopedOnly, "restore", last, {});
  assert.throws(() => completeWorkGoal(scopedOnly, {}), /Unverified\/stale criterion: R1/);
  recordIntegratedWorkEvidence(state, "restore", last, proof("restore"), { goalRevision: state.goalRevision,
    planRevision: state.planRevision!, criterionIds: state.requirements.map(r => r.id) });
  verifyWorkTask(state, "restore", last, {});
  completeWorkGoal(state, {});
  assert.equal(state.status, "completed");
});

test("scope recovery retains contracts and history but fences old attempts atomically", () => {
  const state = createWorkState("Implement the original contract");
  replaceWorkPlan(state, [task("T1"), task("T2", ["T1"])]);
  const old = claimWorkTask(state, "T1").attemptId!;
  evidence(state, old);
  const requirements = structuredClone(state.requirements), sibling = structuredClone(state.tasks[1]);
  const next = rescopeWorkTask(state, "T1", old, ["src", "test", "package.json"], "Include regression tests");
  assert.notEqual(next.attemptId, old);
  assert.deepEqual(state.requirements, requirements); assert.deepEqual(state.tasks[1], sibling);
  assert.deepEqual(next.allowedPaths, ["src", "test", "package.json"]);
  assert.deepEqual(next.requirementIds, ["R1"]); assert.equal(state.evidence.length, 1);
  assert.throws(() => assertWorkAttempt(state, "T1", old));
  const before = structuredClone(state);
  assert.throws(() => rescopeWorkTask(state, "T1", next.attemptId!, ["../escape"], "invalid"));
  assert.deepEqual(state, before);
  assert.throws(() => rescopeWorkTask(state, "T1", next.attemptId!, ["src"], ""));
  assert.deepEqual(state, before);
});

function integrationFixture() {
  const state = createWorkState("Deliver A and B together.");
  state.requirements.push({ id: "A", description: "Deliver A", required: true }, { id: "B", description: "Deliver B", required: true });
  replaceWorkPlan(state, [
    { id: "A", title: "A", requirementIds: ["A"], dependsOn: [], allowedPaths: ["a.txt"] },
    { id: "B", title: "B", requirementIds: ["B"], dependsOn: ["A"], allowedPaths: ["b.txt"] },
    { id: "integration", title: "Final integration", requirementIds: ["R1"], dependsOn: ["B"], allowedPaths: [] },
  ]);
  for (const id of ["A", "B"]) {
    const attempt = claimWorkTask(state, id).attemptId!;
    const inputHashes = { "a.txt": "A", "b.txt": id === "A" ? "old B" : "B" };
    recordWorkEvidence(state, id, attempt, { id: `old-${id}`, taskId: id, criterionIds: [id], kind: "review", ok: true,
      summary: `Accepted ${id}`, inputHashes, at: new Date().toISOString() });
    verifyWorkTask(state, id, attempt, inputHashes);
  }
  const attempt = claimWorkTask(state, "integration").attemptId!;
  const proof: EvidenceReceipt = { id: "integrated", taskId: "integration", criterionIds: ["R1"], kind: "review", ok: true,
    summary: "Every criterion was independently reviewed at the final tree", inputHashes: { "a.txt": "A", "b.txt": "B" }, at: new Date().toISOString() };
  const coverage = { goalRevision: state.goalRevision, planRevision: state.planRevision!, criterionIds: state.requirements.map(r => r.id) };
  return { state, attempt, proof, coverage };
}

test("whole-goal review records new final-tree proofs while retaining stale assessments for audit", () => {
  const { state, attempt, proof, coverage } = integrationFixture();
  const historical = structuredClone(state.evidence);
  recordIntegratedWorkEvidence(state, "integration", attempt, proof, coverage);
  verifyWorkTask(state, "integration", attempt, proof.inputHashes);
  assert.deepEqual(refreshStaleEvidence(state, proof.inputHashes), []);
  assert.deepEqual(state.evidence.slice(0, 2), historical);
  assert.equal(state.evidence.length, 5);
  for (const id of ["A", "B"]) {
    const renewed = state.evidence.filter(e => e.taskId === id).at(-1)!;
    assert.equal(renewed.integrationReview?.id, proof.id);
    assert.deepEqual(renewed.integrationReview?.priorEvidenceIds, [`old-${id}`]);
    assert.deepEqual(renewed.inputHashes, proof.inputHashes);
    assert.deepEqual(renewed.criterionIds, [id]);
  }
  completeWorkGoal(state, proof.inputHashes);
  assert.equal(state.status, "completed");
  assert.deepEqual(refreshStaleEvidence(state, { ...proof.inputHashes, "a.txt": "later edit" }), ["A", "B", "integration"]);
  assert.equal(state.status, "active");
  assert.throws(() => completeWorkGoal(state, { ...proof.inputHashes, "a.txt": "later edit" }), /Required task work remains/);
});

for (const invalid of ["partial", "duplicate", "stale-goal", "stale-plan", "failed-review", "tool-receipt", "unfinished", "missing-proof", "omitted-input"] as const) {
  test(`whole-goal evidence rejects ${invalid} without changing existing proofs`, () => {
    const { state, attempt, proof, coverage } = integrationFixture();
    switch (invalid) {
      case "partial": coverage.criterionIds.pop(); break;
      case "duplicate": coverage.criterionIds[2] = coverage.criterionIds[1]; break;
      case "stale-goal": coverage.goalRevision--; break;
      case "stale-plan": coverage.planRevision--; break;
      case "failed-review": proof.ok = false; break;
      case "tool-receipt": proof.kind = "tool"; proof.invocationId = "check"; break;
      case "unfinished": state.tasks[0].status = "ready"; break;
      case "missing-proof": state.tasks[0].evidenceIds = []; break;
      case "omitted-input": delete proof.inputHashes["a.txt"]; break;
    }
    const before = structuredClone(state);
    assert.throws(() => recordIntegratedWorkEvidence(state, "integration", attempt, proof, coverage));
    assert.deepEqual(state, before);
  });
}

test("an assigned task cannot renew sibling proofs even with an all-criteria claim", () => {
  const { state, coverage, proof } = integrationFixture();
  const owner = state.tasks.find(t => t.id === "integration")!;
  releaseWorkTask(state, owner.id, owner.attemptId!, "Inspect B again");
  reopenVerifiedTask(state, "B", "New evidence needs review");
  const attempt = claimWorkTask(state, "B").attemptId!;
  const before = structuredClone(state);
  assert.throws(() => recordIntegratedWorkEvidence(state, "B", attempt, { ...proof, taskId: "B", criterionIds: ["B"] }, coverage), /whole-goal owner/);
  assert.deepEqual(state, before);
});

test("plans reject cycles and missing prerequisites without replacing the current plan", () => {
  const state = createWorkState("Fix parser");
  assert.throws(() => replaceWorkPlan(state, [task("A", ["B"]), task("B", ["A"])]), /dependency cycle/);
  assert.throws(() => replaceWorkPlan(state, [task("A", ["missing"])]), /missing\/self dependency/);
  assert.deepEqual(state.tasks.map(t => t.id), ["T1"]);
});

test("planning must cover requirements and reject traversal scopes", () => {
  const state = createWorkState("Fix parser");
  assert.throws(() => replaceWorkPlan(state, []), /Uncovered requirement/);
  assert.throws(() => replaceWorkPlan(state, [{ ...task("T1"), allowedPaths: ["../outside"] }]), /invalid path/);
});

test("dependency readiness and one workspace writer are enforced", () => {
  const state = createWorkState("Fix parser");
  replaceWorkPlan(state, [task("T1"), task("T2"), task("T3", ["T1"])]);
  assert.equal(state.tasks[2].status, "planned");
  assert.throws(() => claimWorkTask(state, "T3"), /not ready/);
  claimWorkTask(state, "T1");
  assert.throws(() => claimWorkTask(state, "T2"), /already owns/);
});

test("focused plan updates retain verified work and pending deliverables with the original safety gates", () => {
  const state = createWorkState("Deliver parser and integration evidence");
  replaceWorkPlan(state, [{ ...task("T1"), phaseId: "build" }, task("integration", ["T1"]), { ...task("delivery"), allowedPaths: [] }],
    [{ id: "build", title: "Implementation", dependsOn: [], exitRequirementIds: ["R1"] }]);
  const first = claimWorkTask(state, "T1").attemptId!; evidence(state, first); verifyWorkTask(state, "T1", first, { "src/a.ts": "old" });
  const verified = structuredClone(state.tasks[0]); const requirements = structuredClone(state.requirements);
  updateWorkPlan(state, [{ ...task("delivery"), allowedPaths: ["DELIVERY.md"] }, task("integration", ["T1", "delivery"])], undefined, "Scope the new delivery artifact");
  assert.deepEqual(state.tasks[0], verified); assert.deepEqual(state.requirements, requirements);
  assert.equal(state.phases?.[0].id, "build"); assert.equal(state.tasks[1].status, "planned"); assert.equal(state.tasks[2].status, "ready");
  assert.deepEqual(state.tasks[2].allowedPaths, ["DELIVERY.md"]); assert.equal(state.planHistory?.at(-1)?.tasks[2].allowedPaths.length, 0);
  const before = structuredClone(state);
  for (const apply of [
    () => updateWorkPlan(state, [task("delivery", ["integration"])]),
    () => updateWorkPlan(state, [{ ...task("T1"), title: "Silently replace verified behavior" }]),
    () => updateWorkPlan(state, [task("delivery"), task("delivery")]),
    () => updateWorkPlan(state, [], [{ id: "build", title: "Changed architecture", dependsOn: [], exitRequirementIds: ["R1"] }]),
  ]) { assert.throws(apply); assert.deepEqual(state, before); }
  claimWorkTask(state, "delivery");
  assert.throws(() => updateWorkPlan(state, [task("delivery")]), /current attempt/);
});

test("focused updates cannot silently reopen unrelated blocked or retired work", () => {
  const state = createWorkState("Keep blocked work explicit");
  replaceWorkPlan(state, [task("T1"), task("blocked"), task("cancelled"), task("superseded")]);
  state.tasks[1].status = "blocked"; state.tasks[1].blocker = "Waiting for an external dependency";
  state.tasks[2].status = "cancelled"; state.tasks[3].status = "superseded";
  const retained = structuredClone(state.tasks.slice(1));
  updateWorkPlan(state, [{ ...task("T1"), allowedPaths: ["src/parser.ts"] }]);
  assert.deepEqual(state.tasks.slice(1), retained);
  const before = structuredClone(state);
  assert.throws(() => updateWorkPlan(state, [{ ...task("T1"), requirementIds: ["unknown"] }]), /unknown/);
  assert.deepEqual(state, before);
});

test("releasing an attempt permits replanning without certifying work or accepting late results", () => {
  const state = createWorkState("Fix parser without dependencies");
  const attempt = claimWorkTask(state, "T1").attemptId!;
  evidence(state, attempt);
  assert.throws(() => releaseWorkTask(state, "T1", "stale", "Refine scope"), /stale/);
  releaseWorkTask(state, "T1", attempt, "Add the missing source scope");
  assert.equal(state.originalObjective, "Fix parser without dependencies");
  assert.equal(state.tasks[0].status, "ready");
  assert.equal(state.evidence.length, 1);
  assert.deepEqual(state.tasks[0].evidenceIds, []);
  assert.throws(() => assertWorkAttempt(state, "T1", attempt), /Stale/);
  replaceWorkPlan(state, [task("T1")]);
  const next = claimWorkTask(state, "T1").attemptId!;
  assert.notEqual(next, attempt);
  assert.throws(() => verifyWorkTask(state, "T1", next, { "src/a.ts": "old" }), /Unverified/);
  assert.match(state.checkpoints.at(-1)!.note, /Add the missing source scope/);
});

test("unverified work and stale evidence cannot certify completion", () => {
  const state = createWorkState("Fix parser");
  assert.throws(() => completeWorkGoal(state, {}), /Required task work remains/);
  const attempt = claimWorkTask(state, "T1").attemptId!;
  assert.throws(() => verifyWorkTask(state, "T1", attempt, {}), /Unverified/);
  evidence(state, attempt);
  assert.throws(() => verifyWorkTask(state, "T1", attempt, { "src/a.ts": "new" }), /stale criterion/);
  verifyWorkTask(state, "T1", attempt, { "src/a.ts": "old" });
  assert.throws(() => completeWorkGoal(state, { "src/a.ts": "new" }), /stale criterion/);
  assert.throws(() => completeWorkGoal(state, { "src/a.ts": "old" }, ["unknown-operation"]), /unresolved side effects/);
  completeWorkGoal(state, { "src/a.ts": "old" });
  assert.equal(state.status, "completed");
});

test("disproven verification reopens dependent phases and fences attempts without rewriting criteria", () => {
  const state = createWorkState("Fix ordering and preserve user data");
  replaceWorkPlan(state, [{ ...task("T1"), phaseId: "build" }, { ...task("T2"), phaseId: "test" }, task("T3", ["T2"]), task("independent")], [
    { id: "build", title: "Implementation", dependsOn: [], exitRequirementIds: ["R1"] },
    { id: "test", title: "Validation", dependsOn: ["build"], exitRequirementIds: ["R1"] },
  ]);
  const requirements = structuredClone(state.requirements); const planRevision = state.planRevision;
  const first = claimWorkTask(state, "T1").attemptId!; evidence(state, first);
  verifyWorkTask(state, "T1", first, { "src/a.ts": "old" });
  const downstream = claimWorkTask(state, "T2").attemptId!;
  assert.throws(() => reopenVerifiedTask(state, "T1", ""), /new evidence/);
  assert.equal(state.tasks[0].status, "verified");
  assert.deepEqual(reopenVerifiedTask(state, "T1", "New regression test finds duplicate-edge ordering failure"), ["T1", "T2", "T3"]);
  assert.equal(state.tasks[0].status, "ready"); assert.equal(state.tasks[1].status, "planned"); assert.equal(state.tasks[3].status, "ready");
  assert.equal(state.planRevision, planRevision); assert.deepEqual(state.requirements, requirements);
  assert.equal(state.evidence.length, 1); assert.deepEqual(state.tasks[0].evidenceIds, []);
  assert.throws(() => assertWorkAttempt(state, "T2", downstream), /Stale/);
  const repair = claimWorkTask(state, "T1").attemptId!;
  assert.notEqual(repair, first);
  assert.throws(() => verifyWorkTask(state, "T1", repair, { "src/a.ts": "old" }), /Unverified/);
  assert.throws(() => completeWorkGoal(state, { "src/a.ts": "old" }), /Required task/);
  assert.throws(() => reopenVerifiedTask(state, "T1", "still incomplete"), /Only a verified/);
  assert.match(state.checkpoints.at(-1)!.note, /duplicate-edge/);
});

test("steering fences stale attempts and preserves original intent", () => {
  const state = createWorkState("Fix parser without new dependencies");
  const attempt = claimWorkTask(state, "T1").attemptId!;
  amendWorkGoal(state, "Fix parser and support unicode", "User requested unicode support");
  assert.equal(state.originalObjective, "Fix parser without new dependencies");
  assert.equal(state.goalRevision, 2);
  assert.throws(() => assertWorkAttempt(state, "T1", attempt), /Stale task attempt/);
  assert.equal(state.amendments.length, 1);
});

test("expired leases and unrelated receipts are rejected", () => {
  const state = createWorkState("Fix parser");
  const task = claimWorkTask(state, "T1");
  task.leaseExpiresAt = new Date(0).toISOString();
  assert.throws(() => evidence(state, task.attemptId!), /lease expired/);
});

test("verified tasks and architecture history cannot be silently rewritten", () => {
  const state = createWorkState("Fix parser");
  const attempt = claimWorkTask(state, "T1").attemptId!;
  evidence(state, attempt); verifyWorkTask(state, "T1", attempt, { "src/a.ts": "old" });
  assert.throws(() => replaceWorkPlan(state, [{ ...task("T1"), title: "Different feature" }]), /rewrite verified/);
  recordDecision(state, { id: "D1", title: "Retain parser", rationale: "Preserves API", alternatives: ["Rewrite"], paths: ["src"] });
  assert.throws(() => recordDecision(state, { id: "D2", title: "Replace", rationale: "New evidence", alternatives: [], paths: [], supersedes: "missing" }), /does not exist/);
});

test("changed evidence reopens work and invalidates dependent acceptance", () => {
  const state = createWorkState("Fix parser");
  replaceWorkPlan(state, [task("T1"), task("T2", ["T1"])]);
  const first = claimWorkTask(state, "T1").attemptId!;
  evidence(state, first); verifyWorkTask(state, "T1", first, { "src/a.ts": "old" });
  const second = claimWorkTask(state, "T2").attemptId!;
  recordWorkEvidence(state, "T2", second, { id: "E2", taskId: "T2", criterionIds: ["R1"], kind: "review", ok: true, summary: "Review", inputHashes: {}, at: new Date().toISOString() });
  verifyWorkTask(state, "T2", second, {});
  assert.deepEqual(refreshStaleEvidence(state, { "src/a.ts": "changed" }), ["T1", "T2"]);
  assert.equal(state.tasks[0].status, "ready"); assert.equal(state.tasks[1].status, "planned");
  assert.equal(state.evidence.length, 2);
});

test("phase dependencies gate dispatch, retain plan history, and reject cross-phase cycles", () => {
  const state = createWorkState("Implement in phases");
  const phases = [{ id: "design", title: "Design", dependsOn: [], exitRequirementIds: ["R1"] }, { id: "build", title: "Build", dependsOn: ["design"], exitRequirementIds: ["R1"] }];
  const tasks = [{ ...task("T1"), phaseId: "design" }, { ...task("T2"), phaseId: "build" }];
  replaceWorkPlan(state, tasks, phases, "Separate architecture and implementation");
  assert.equal(state.planRevision, 2);
  assert.equal(state.planHistory?.[0].tasks[0].title, "Implement in phases");
  assert.throws(() => claimWorkTask(state, "T2"), /not ready/);
  const first = claimWorkTask(state, "T1").attemptId!;
  evidence(state, first); verifyWorkTask(state, "T1", first, { "src/a.ts": "old" });
  assert.equal(state.tasks[1].status, "ready");
  const broken = createWorkState("Prevent phase cycle");
  assert.throws(() => replaceWorkPlan(broken, [{ ...tasks[0], dependsOn: ["T2"] }, tasks[1]], phases), /dependency cycle/);
  assert.equal(broken.planRevision, 1);
  assert.equal(broken.planHistory?.length, 0);
});

test("review-pending work keeps the only writer lease", () => {
  const state = createWorkState("Review before advancing");
  replaceWorkPlan(state, [task("T1"), task("T2")]);
  const attempt = claimWorkTask(state, "T1").attemptId!;
  evidence(state, attempt);
  assert.throws(() => claimWorkTask(state, "T2"), /already owns/);
});

test("replanning cannot rewrite verified phase gates or add unmet prerequisites beneath verified work", () => {
  const state = createWorkState("Preserve reviewed architecture");
  const phases = [{ id: "design", title: "Design", dependsOn: [], exitRequirementIds: ["R1"] }, { id: "build", title: "Build", dependsOn: ["design"], exitRequirementIds: ["R1"] }];
  const tasks = [{ ...task("T1"), phaseId: "design" }, { ...task("T2"), phaseId: "build" }];
  replaceWorkPlan(state, tasks, phases);
  const first = claimWorkTask(state, "T1").attemptId!;
  evidence(state, first); verifyWorkTask(state, "T1", first, { "src/a.ts": "old" });
  const second = claimWorkTask(state, "T2").attemptId!;
  recordWorkEvidence(state, "T2", second, { id: "E2", taskId: "T2", criterionIds: ["R1"], kind: "review", ok: true, summary: "Reviewed", inputHashes: {}, at: new Date().toISOString() });
  verifyWorkTask(state, "T2", second, {});
  const before = structuredClone(state);
  assert.throws(() => replaceWorkPlan(state, tasks, [{ ...phases[0], title: "Different architecture" }, phases[1]]), /phase contract/);
  assert.deepEqual(state, before);
  assert.throws(() => replaceWorkPlan(state, [...tasks, { ...task("T3"), phaseId: "design" }], phases), /unverified prerequisite/);
  assert.deepEqual(state, before);
  // Adding a new downstream phase remains a routine valid refinement.
  replaceWorkPlan(state, [...tasks, { ...task("T3"), phaseId: "release" }], [...phases, { id: "release", title: "Release", dependsOn: ["build"], exitRequirementIds: ["R1"] }]);
  assert.equal(state.tasks[2].status, "ready");
});

test("superseded architecture decisions fence a running transitive dependent", () => {
  const state = createWorkState("Keep implementation aligned with decisions");
  const tasks = [task("T1"), { ...task("T2", ["T1"]), allowedPaths: ["tests"] }, { ...task("T3", ["T2"]), allowedPaths: ["docs"] }];
  replaceWorkPlan(state, tasks);
  recordDecision(state, { id: "D1", title: "Parser API", rationale: "Preserve callers", alternatives: [], paths: ["src"] });
  const first = claimWorkTask(state, "T1").attemptId!;
  evidence(state, first); verifyWorkTask(state, "T1", first, { "src/a.ts": "old" });
  const second = claimWorkTask(state, "T2").attemptId!;
  recordWorkEvidence(state, "T2", second, { id: "E2", taskId: "T2", criterionIds: ["R1"], kind: "review", ok: true, summary: "Reviewed", inputHashes: {}, at: new Date().toISOString() });
  verifyWorkTask(state, "T2", second, {});
  const third = claimWorkTask(state, "T3").attemptId!;
  recordDecision(state, { id: "D2", title: "Revised parser API", rationale: "New constraint", alternatives: [], paths: ["src"], supersedes: "D1" });
  assert.deepEqual(state.tasks.map(t => t.status), ["ready", "planned", "planned"]);
  assert.throws(() => assertWorkAttempt(state, "T3", third), /Stale task attempt/);
  assert.equal(state.evidence.length, 2);
  assert.equal(state.decisions.length, 2);
});

test("stale prerequisite evidence fences active work and reopens a completed goal", () => {
  const state = createWorkState("Detect external changes");
  replaceWorkPlan(state, [task("T1"), task("T2", ["T1"])]);
  const first = claimWorkTask(state, "T1").attemptId!;
  evidence(state, first); verifyWorkTask(state, "T1", first, { "src/a.ts": "old" });
  const second = claimWorkTask(state, "T2").attemptId!;
  assert.deepEqual(refreshStaleEvidence(state, { "src/a.ts": "new" }), ["T1", "T2"]);
  assert.throws(() => assertWorkAttempt(state, "T2", second), /Stale task attempt/);
  const completed = createWorkState("A completed task can become stale");
  const attempt = claimWorkTask(completed, "T1").attemptId!;
  evidence(completed, attempt); verifyWorkTask(completed, "T1", attempt, { "src/a.ts": "old" });
  completeWorkGoal(completed, { "src/a.ts": "old" });
  refreshStaleEvidence(completed, { "src/a.ts": "new" });
  assert.equal(completed.status, "active");
});

test("large-backlog context keeps the active contract and leaves every omitted criterion canonical", () => {
  const requirements = Array.from({ length: 200 }, (_, index) => ({ id: `R${index + 1}`, description: `Required behavior ${index + 1}: ${"Detailed acceptance evidence. ".repeat(10)}`, required: true }));
  const state = createWorkState("Preserve the full delivery objective", requirements);
  state.constraints = ["Keep the existing public API"];
  replaceWorkPlan(state, requirements.map((r, index) => ({ ...task(`T${index + 1}`), requirementIds: [r.id] })));
  claimWorkTask(state, "T150");
  recordDecision(state, { id: "D1", title: "Keep parser interface", rationale: "Existing callers", alternatives: [], paths: ["src"] });
  const before = structuredClone(state);
  const encoded = activeWorkContext(state, 5000);
  const view = JSON.parse(encoded);
  assert.ok(encoded.length <= 5000);
  assert.equal(view.contextPartial, true);
  assert.equal(view.originalObjective, state.originalObjective);
  assert.deepEqual(view.constraints, state.constraints);
  assert.equal(view.activeTask.id, "T150");
  assert.deepEqual(view.requirements, [requirements[149]]);
  assert.equal(view.decisions[0].id, "D1");
  assert.equal(view.totalRequirements, 200);
  assert.deepEqual(state, before);
  assert.throws(() => completeWorkGoal(state, {}), /Required task work remains/);
  assert.throws(() => activeWorkContext(state, 100), /Active goal.*exceed/);
  // A caller that owns the real window check gets the whole active contract
  // back instead of losing a long build to a soft share.
  const kept = JSON.parse(activeWorkContext(state, 100, true));
  assert.equal(kept.contextPartial, true); assert.equal(kept.originalObjective, state.originalObjective);
  assert.ok(kept.activeTask && kept.requirements.length > 0 && kept.otherRequirements.length === 0);
});
